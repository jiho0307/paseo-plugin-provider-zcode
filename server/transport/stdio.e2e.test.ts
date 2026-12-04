import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { attachHostReverseRpcResponders } from "../auth/runtime-headers";
import { DEFAULT_ZCODE_COMMAND, personalProviderConfigFilePath } from "../launch";
import { spawnZCodeProcessChannel } from "./process-channel";
import { createStdioTransport } from "./stdio";

const DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE = "/usr/lib/zcode/config/provider/zcode-builtin.json";

const runtimeCapabilitiesSchema = z.object({
  sessionWorkspaceRouting: z.boolean(),
});

const workspaceConfigAckSchema = z.object({
  ack: z.object({
    subscriptionId: z.string().min(1),
    mode: z.enum(["snapshot", "resume"]),
    logEpoch: z.string().min(1),
  }),
});

const v4FrameHeaderSchema = z.object({
  wireVersion: z.number(),
  kind: z.enum(["complete", "fragment"]),
  deliveryKind: z.enum(["initial", "online", "recovery"]),
});

describe("ZCode stdio transport E2E", () => {
  it("starts app-server, completes runtime/capabilities and V4 subscribe, and shuts down cleanly", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-stdio-"));
    try {
      const dataDir = join(root, "data");
      mkdirSync(dataDir, { recursive: true });
      const channel = spawnZCodeProcessChannel(
        {
          command: DEFAULT_ZCODE_COMMAND[0],
          args: DEFAULT_ZCODE_COMMAND.slice(1),
          env: {
            ...process.env,
            // The shell of a running agent exports the plugin's pinned copy of the built-in
            // configuration and the user's personal file. app-server locks the first and reads
            // the second, and takes a built-in path as given only next to a personal path. The
            // test names the bundled file and keeps its own files in a directory it deletes.
            ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE,
            ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personalProviderConfigFilePath({
              ZCODE_DATA_BASE_DIR: dataDir,
            }),
            // ZCODE_DATA_BASE_DIR moves the v2 configuration only. Sessions go to the database
            // ZCODE_SESSION_DB_PATH names, which is ~/.zcode/cli/db/db.sqlite by default.
            ZCODE_DATA_BASE_DIR: dataDir,
            ZCODE_SESSION_DB_PATH: join(dataDir, "cli-db.sqlite"),
          },
        },
        { cwd: process.cwd() },
      );

      const transport = createStdioTransport(channel);

      try {
        const capabilities = await transport.request(
          "runtime/capabilities",
          {},
          { resultSchema: runtimeCapabilitiesSchema, timeoutMs: 10_000 },
        );
        expect(capabilities.sessionWorkspaceRouting).toBe(true);

        const framePromise = new Promise<z.infer<typeof v4FrameHeaderSchema>>((resolve) => {
          const off = transport.onNotification((notification) => {
            if (notification.method === "v4/conversation/frame") {
              const parsed = v4FrameHeaderSchema.safeParse(notification.params);
              if (parsed.success) {
                off();
                resolve(parsed.data);
              }
            }
          });
        });

        const subscribed = await transport.request(
          "v4/conversation/subscribe",
          {
            topic: "workspace-config/default",
            connectionId: "e2e-conn-1",
            clientMode: "desktop-continuous",
          },
          { resultSchema: workspaceConfigAckSchema, timeoutMs: 10_000 },
        );

        expect(subscribed.ack.mode).toBe("snapshot");

        const frame = await framePromise;
        expect(frame.wireVersion).toBe(3);
        expect(frame.kind).toBe("complete");
        expect(frame.deliveryKind).toBe("initial");

        attachHostReverseRpcResponders(transport, {
          resolveAccountAuth: () => null,
          resolveProjectToken: async () => {
            throw new Error("Unexpected token request during createSession");
          },
        });

        const created = await transport.request(
          "v4/command",
          {
            commandId: randomUUID(),
            clientId: "e2e-client-1",
            sessionId: null,
            type: "createSession",
            payload: {
              workspaceId: process.cwd(),
              cwd: process.cwd(),
            },
            issuedAt: Date.now(),
          },
          {
            resultSchema: z.object({
              status: z.string().optional(),
              result: z
                .object({ type: z.literal("createSession"), sessionId: z.string().min(1) })
                .optional(),
              ack: z
                .object({
                  status: z.string().optional(),
                  result: z
                    .object({ type: z.literal("createSession"), sessionId: z.string().min(1) })
                    .optional(),
                })
                .optional(),
            }),
            timeoutMs: 10_000,
          },
        );

        const createdSessionId = created.result?.sessionId ?? created.ack?.result?.sessionId;
        expect(typeof createdSessionId).toBe("string");
        expect((createdSessionId ?? "").length).toBeGreaterThan(0);
      } finally {
        await transport.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
