import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";

// ZCode reports the revision it decided at on a stale ack, so a retry or two converges.
const MAX_CAS_ATTEMPTS = 4;

export const commandAckSchema = z.object({
  status: z.enum(["accepted", "rejected", "stale", "duplicate", "noop", "failed"]),
  reasonCode: z.string().optional(),
  message: z.string().optional(),
  revisionAtDecision: z.number(),
  result: z.object({ type: z.string(), delivery: z.string().optional() }).optional(),
});

type CommandAck = z.infer<typeof commandAckSchema>;

export class ZCodeCommandRejectedError extends Error {
  constructor(ack: CommandAck) {
    super(ack.message ?? ack.reasonCode ?? `ZCode command returned ${ack.status}`);
    this.name = "ZCodeCommandRejectedError";
  }
}

/** ZCode answers a switch to the value already in effect with noop, which is no failure. */
export function requireCommandSucceeded(ack: CommandAck): void {
  if (ack.status !== "accepted" && ack.status !== "noop") {
    throw new ZCodeCommandRejectedError(ack);
  }
}

/**
 * Sends a command that ZCode checks against the conversation revision until it is no longer
 * stale. The projection can lag behind ZCode, so a stale ack is resent at the revision ZCode
 * reports.
 */
export async function retryStale<TAck extends { status: string; revisionAtDecision?: number }>(
  send: (baseRevision: number) => Promise<TAck>,
  baseRevision: number,
): Promise<TAck> {
  let ack = await send(baseRevision);
  for (
    let attempt = 1;
    attempt < MAX_CAS_ATTEMPTS && ack.status === "stale" && ack.revisionAtDecision !== undefined;
    attempt += 1
  ) {
    ack = await send(ack.revisionAtDecision);
  }
  return ack;
}

export async function sendCasCommand(
  transport: ZCodeTransport,
  command: { clientId: string; sessionId: string; type: string; payload: unknown },
  baseRevision: number,
): Promise<void> {
  const ack = await retryStale(
    (revision) =>
      transport.request(
        "v4/command",
        { ...command, commandId: randomUUID(), baseRevision: revision, issuedAt: Date.now() },
        { resultSchema: commandAckSchema, timeoutMs: 10_000 },
      ),
    baseRevision,
  );
  requireCommandSucceeded(ack);
}
