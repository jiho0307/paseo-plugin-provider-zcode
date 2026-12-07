import { createHash } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";

const QUERY_BATCH_SIZE = 64;
const commandQuerySchema = z.object({
  results: z.array(
    z.object({
      key: z.object({ sessionId: z.string(), commandId: z.string() }),
      turn: z.object({ turnId: z.string() }).optional(),
      result: z.union([
        z.literal("unknown"),
        z.object({
          commandId: z.string(),
          status: z.string(),
          reasonCode: z.string().optional(),
          result: z.object({ type: z.string(), delivery: z.string().optional() }).optional(),
        }),
      ]),
    }),
  ),
});

export interface QueuedInputs {
  list(): Promise<string[]>;
  record(commandId: string): Promise<void>;
  remove(commandId: string): Promise<void>;
  warn(commandId: string): Promise<void>;
}

export type QueuedInputsFactory = (agentId: string, sessionId: string) => QueuedInputs;

export function createQueuedInputs(
  agentId: string,
  sessionId: string,
  warn: QueuedInputs["warn"],
): QueuedInputs {
  const paseoHome = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  const key = createHash("sha256")
    .update(JSON.stringify([agentId, sessionId]))
    .digest("hex");
  const directory = join(
    paseoHome,
    "plugin-settings",
    "paseo-plugin-provider-zcode",
    "queued-inputs",
    key,
  );
  const tracked = new Set<string>();
  function marker(commandId: string): string {
    return join(directory, Buffer.from(commandId).toString("base64url"));
  }
  return {
    async list() {
      for (const file of await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      })) {
        tracked.add(Buffer.from(file, "base64url").toString());
      }
      return [...tracked];
    },
    async record(commandId) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(marker(commandId), "", { mode: 0o600 });
      tracked.add(commandId);
    },
    async remove(commandId) {
      if (!tracked.has(commandId)) return;
      await rm(marker(commandId), { force: true });
      tracked.delete(commandId);
    },
    warn,
  };
}

export async function reconcileQueuedInputs(
  transport: ZCodeTransport,
  sessionId: string,
  queuedInputs: QueuedInputs,
): Promise<void> {
  const ids = await queuedInputs.list();
  for (let index = 0; index < ids.length; index += QUERY_BATCH_SIZE) {
    const batch = ids.slice(index, index + QUERY_BATCH_SIZE);
    const { results } = await transport.request(
      "v4/commands/query",
      { commands: batch.map((commandId) => ({ sessionId, commandId })) },
      { resultSchema: commandQuerySchema, timeoutMs: 10_000 },
    );
    for (const { key, result, turn } of results) {
      const { commandId } = key;
      if (key.sessionId !== sessionId || !batch.includes(commandId)) continue;
      if (turn) {
        await queuedInputs.remove(commandId);
      } else if (
        result !== "unknown" &&
        result.commandId === commandId &&
        result.status === "accepted" &&
        result.result?.type !== "inputAccepted"
      ) {
        // A steer that drained inline into a running turn persists a transcript/timeline acceptance
        // without a separate turnHeader.
        await queuedInputs.remove(commandId);
      } else if (
        result !== "unknown" &&
        result.commandId === commandId &&
        result.status === "failed"
      ) {
        // ZCode answers a discarded steer with its own kind, `guide`, and loses it the same way.
        if (
          result.reasonCode === "fault.command.inputDiscardedOnRestart" &&
          result.result?.type === "inputDisposition" &&
          (result.result.delivery === "queue" || result.result.delivery === "guide")
        ) {
          await queuedInputs.warn(commandId);
          await queuedInputs.remove(commandId);
        } else if (result.reasonCode === "fault.command.inputCancelled") {
          await queuedInputs.remove(commandId);
        }
      }
    }
  }
}
