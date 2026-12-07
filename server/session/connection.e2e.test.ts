import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderPersistence,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { attachHostReverseRpcResponders } from "../auth/runtime-headers";
import { buildAccountProviderConfig, readBuiltinProviderConfigFile } from "../auth/provider-config";
import { personalProviderConfigFilePath } from "../launch";
import { flushMicrotasks, localDesktopLaunch } from "../provider-fixtures";
import { createZCodeProvider, type ZCodeProviderDependencies } from "../provider";
import { spawnZCodeProcessChannel, type ProcessChannel } from "../transport/process-channel";
import { createStdioTransport } from "../transport/stdio";

const DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE = "/usr/lib/zcode/config/provider/zcode-builtin.json";
const SESSION_ID = "paseo-1";
const PROMPT = "Remember this across a crash";
const TEST_TIMEOUT_MS = 120_000;
const WAIT_TIMEOUT_MS = 60_000;

const unsubscribeRequestSchema = z.object({
  method: z.literal("v4/conversation/unsubscribe"),
  params: z.object({
    topic: z.string(),
    connectionId: z.string(),
    subscriptionId: z.string(),
  }),
});

interface EventWaiter {
  matches(event: ProviderEvent): boolean;
  resolve(event: ProviderEvent): void;
  timer: ReturnType<typeof setTimeout>;
}

/** The events of a connection, and the next one that matches. Register before sending. */
function createEventLog() {
  const events: ProviderEvent[] = [];
  const waiters = new Set<EventWaiter>();
  return {
    events,
    push(event: ProviderEvent): void {
      events.push(event);
      for (const waiter of Array.from(waiters)) {
        if (waiter.matches(event)) {
          clearTimeout(waiter.timer);
          waiters.delete(waiter);
          waiter.resolve(event);
        }
      }
    },
    wait(description: string, matches: (event: ProviderEvent) => boolean): Promise<ProviderEvent> {
      return new Promise((resolve, reject) => {
        const waiter: EventWaiter = {
          matches,
          resolve,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            reject(new Error(`Timed out waiting for ${description}`));
          }, WAIT_TIMEOUT_MS),
        };
        waiters.add(waiter);
      });
    },
  };
}

type EventLog = ReturnType<typeof createEventLog>;

/** The user messages Paseo keeps, one per row of the ZCode session. */
function userMessages(events: ProviderEvent[]): string[] {
  const seen = new Set<string>();
  return events.flatMap((event) => {
    if (event.type !== "timeline.item" || event.item.type !== "user_message") {
      return [];
    }
    const key = `${event.item.id}\0${event.item.text}`;
    if (seen.has(key)) {
      return [];
    }
    seen.add(key);
    return [event.item.text];
  });
}

function isUserMessage(event: ProviderEvent, text: string): boolean {
  return (
    event.type === "timeline.item" && event.item.type === "user_message" && event.item.text === text
  );
}

/** A connection to a real ZCode process, with the processes it started and what it asked of them. */
interface Harness {
  connection: ProviderConnection;
  log: EventLog;
  config: ProviderSessionConfig;
  channels: ProcessChannel[];
  unsubscribes: unknown[];
}

/** The channel, keeping the unsubscribe requests the plugin writes through it. */
function recordingUnsubscribes(channel: ProcessChannel, unsubscribes: unknown[]): ProcessChannel {
  return {
    ...channel,
    writeStdin(chunk) {
      for (const line of chunk.split("\n")) {
        if (line.length === 0) {
          continue;
        }
        const request = unsubscribeRequestSchema.safeParse(JSON.parse(line));
        if (request.success) {
          unsubscribes.push(request.data.params);
        }
      }
      channel.writeStdin(chunk);
    },
  };
}

/** Starts a ZCode process in a directory the test deletes, and a connection on it. */
async function startHarness(
  root: string,
  deps: Partial<ZCodeProviderDependencies> = {},
): Promise<Harness> {
  const dataDir = join(root, "data");
  const workDir = join(root, "work");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const channels: ProcessChannel[] = [];
  const unsubscribes: unknown[] = [];
  const log = createEventLog();
  const provider = createZCodeProvider({
    createTransport(launch) {
      const channel = spawnZCodeProcessChannel(launch, { cwd: workDir });
      channels.push(channel);
      return createStdioTransport(recordingUnsubscribes(channel, unsubscribes));
    },
    async prepareTransport(transport) {
      // Declares the plan entitled without reading a credential, which is enough for ZCode to
      // start turns. Its model request fails by itself because the responders report no login.
      const accountConfig = buildAccountProviderConfig(
        readBuiltinProviderConfigFile(DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE),
        DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE,
        new Set(["zai"]),
      );
      if (!accountConfig) {
        throw new Error("ZCode's built-in provider configuration lists no account provider");
      }
      await transport.request("provider/updateAccountConfig", accountConfig, {
        timeoutMs: 10_000,
      });
      attachHostReverseRpcResponders(transport, {
        resolveAccountAuth: async () => null,
        resolveProjectToken: async () => {
          throw new Error("Unexpected project token request in a model-less test");
        },
      });
    },
    resolveCatalog: () => ({
      models: [
        {
          id: "GLM-5.3-Flash",
          label: "GLM-5.3-Flash",
          isDefault: true,
          thinkingOptions: [{ id: "low", label: "Low" }],
          defaultThinkingOptionId: "low",
          metadata: { zcodeProviderId: "account:zai-individual-coding-plan" },
        },
      ],
      modes: [
        { id: "build", label: "Build" },
        { id: "yolo", label: "Yolo", isUnattended: true },
      ],
      thinkingOptions: [{ id: "low", label: "Low" }],
      defaultModel: "GLM-5.3-Flash",
      defaultMode: "yolo",
      defaultThinkingOption: "low",
    }),
    loadMcpConfig: () => ({ enabled: false, servers: [], warnings: [] }),
    ...deps,
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
    launch: {
      ...localDesktopLaunch(),
      env: {
        ...process.env,
        // ZCode applies an account configuration only when it names the built-in revision
        // app-server loaded, which comes from the given path only when a personal path is
        // given too. An agent's shell exports the plugin's pinned copy, so both paths are the
        // test's own, as is everything ZCode writes: its session database included.
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE,
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personalProviderConfigFilePath({
          ZCODE_DATA_BASE_DIR: dataDir,
        }),
        ZCODE_DATA_BASE_DIR: dataDir,
        ZCODE_SESSION_DB_PATH: join(dataDir, "cli-db.sqlite"),
      },
    },
  });
  connection.onEvent(log.push);
  return {
    connection,
    log,
    config: {
      cwd: workDir,
      env: {},
      mcpServers: {},
      settings: {},
      persist: true,
      model: "GLM-5.3-Flash",
      mode: "yolo",
    },
    channels,
    unsubscribes,
  };
}

async function openSession(
  connection: ProviderConnection,
  config: ProviderSessionConfig,
  log: EventLog,
  requestId: string,
  persistence?: ProviderPersistence,
): Promise<void> {
  const settled = log.wait(
    `${requestId} to settle`,
    (event) =>
      (event.type === "session.ready" || event.type === "request.failed") &&
      event.requestId === requestId,
  );
  await connection.send({
    type: "session.open",
    requestId,
    sessionId: SESSION_ID,
    config,
    ...(persistence ? { persistence } : {}),
    history: "replay",
  });
  const event = await settled;
  if (event.type === "request.failed") {
    throw new Error(`ZCode session did not open: ${event.error.message}`);
  }
}

const sessionPersistenceSchema = z.object({
  version: z.literal(1),
  data: z.object({ zcodeSessionId: z.string(), workspacePath: z.string().optional() }),
});

/** What Paseo keeps to open the session again, and the ZCode session it names. */
function openedSession(events: ProviderEvent[], requestId: string) {
  const opened = events.find(
    (event) => event.type === "session.opened" && event.requestId === requestId,
  );
  if (opened?.type !== "session.opened") {
    throw new Error(`ZCode session was not opened by ${requestId}`);
  }
  const persistence = sessionPersistenceSchema.parse(opened.persistence);
  return { persistence, zcodeSessionId: persistence.data.zcodeSessionId };
}

/** Leaves a prompt in the session and waits until its turn ended, with nothing of it running. */
async function leavePrompt(connection: ProviderConnection, log: EventLog, text: string) {
  // Registered first: the turn ends by itself when its model request fails, or by the stop below.
  const turnEnded = log.wait(
    "the turn to end",
    (event) => event.type === "session.turn" && event.state !== "started",
  );
  await connection.send({
    type: "session.prompt",
    sessionId: SESSION_ID,
    prompt: {
      clientMessageId: "m-1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text }] },
    },
  });
  await log.wait("the prompt on the timeline", (event) => isUserMessage(event, text));
  await connection.send({ type: "session.interrupt", requestId: "stop", sessionId: SESSION_ID });
  await log.wait(
    "the stop to be acknowledged",
    (event) => event.type === "request.completed" && event.requestId === "stop",
  );
  await turnEnded;
}

describe("ZCode connection E2E", () => {
  it(
    "opens on a new process the session of one that was killed, through the same connection",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "zcode-connection-"));
      // A session that fails to open has already shut ZCode down by the time this throws.
      const { connection, log, config, channels } = await startHarness(root);
      try {
        await openSession(connection, config, log, "open-1");
        const [first] = channels;
        if (!first?.pid) {
          throw new Error("The first ZCode process has no process id");
        }
        const { persistence } = openedSession(log.events, "open-1");

        await leavePrompt(connection, log, PROMPT);

        const closed = log.wait(
          "the session to be reported closed",
          (event) => event.type === "session.closed" && event.sessionId === SESSION_ID,
        );
        process.kill(first.pid, "SIGKILL");
        expect(await closed).toEqual({
          type: "session.closed",
          sessionId: SESSION_ID,
          error: { message: "ZCode process exited with signal SIGKILL" },
        });

        const reopenedFrom = log.events.length;
        await openSession(connection, config, log, "open-2", persistence);

        expect(channels).toHaveLength(2);
        expect(userMessages(log.events.slice(reopenedFrom))).toEqual([PROMPT]);
      } finally {
        await connection.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "ends a session with nothing to do once its idle time passed, and opens it again on the same process",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "zcode-connection-"));
      // Long enough for the turn of the prompt to settle, and short enough for the test.
      const { connection, log, config, channels, unsubscribes } = await startHarness(root, {
        idleSessionMs: 3_000,
      });
      try {
        await openSession(connection, config, log, "open-1");
        const { persistence, zcodeSessionId } = openedSession(log.events, "open-1");
        const ended = log.wait(
          "the session to be ended",
          (event) => event.type === "session.closed" && event.sessionId === SESSION_ID,
        );

        await leavePrompt(connection, log, PROMPT);
        expect(await ended).toEqual({ type: "session.closed", sessionId: SESSION_ID });
        // Paseo is told first, and the subscriptions end in the ticks after.
        await flushMicrotasks();

        expect(unsubscribes).toEqual([
          {
            topic: `conversation/${zcodeSessionId}`,
            connectionId: expect.any(String),
            subscriptionId: expect.any(String),
          },
        ]);
        expect(channels).toHaveLength(1);

        const reopenedFrom = log.events.length;
        await openSession(connection, config, log, "open-2", persistence);

        expect(userMessages(log.events.slice(reopenedFrom))).toEqual([PROMPT]);
        expect(channels).toHaveLength(1);
      } finally {
        await connection.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});
