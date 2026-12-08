import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { attachHostReverseRpcResponders } from "../auth/runtime-headers";
import { buildAccountProviderConfig, readBuiltinProviderConfigFile } from "../auth/provider-config";
import { personalProviderConfigFilePath } from "../launch";
import { localDesktopLaunch } from "../provider-fixtures";
import { createZCodeProvider } from "../provider";
import { spawnZCodeProcessChannel, type ProcessChannel } from "./process-channel";
import { createStdioTransport } from "./stdio";

const DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE = "/usr/lib/zcode/config/provider/zcode-builtin.json";
// Long enough for one row to overflow ZCode's 1 MiB subscriber buffer, which makes ZCode send
// its snapshots as three fragments instead of one frame.
const BIG_PROMPT_LENGTH = 1_300_000;
const SESSION_ID = "paseo-1";
const TEST_TIMEOUT_MS = 180_000;
const WAIT_TIMEOUT_MS = 60_000;
// A frame line cut short: still one line, no longer JSON.
const BROKEN_FRAME_LINE = '{"method":"v4/conversation/frame","params":{"wireVersion":3';

type Fault =
  | { action: "drop" }
  | { action: "corruptPayloadKind" }
  | { action: "dropFragment"; deliveryKind: "recovery"; fragmentIndex: number }
  | { action: "flipFragmentBit"; deliveryKind: "recovery"; fragmentIndex: number }
  | { action: "breakLine" };

interface FrameMeta {
  kind: string;
  deliveryKind: string;
  logicalFrameId: string;
  logicalFrameOrdinal: number;
  fragmentIndex?: number;
  fragmentCount?: number;
  fromSeq?: number;
  toSeq?: number;
  payloadKind?: string;
}

interface ReceivedFrame {
  /** Position on the wire, shared with the other records of the channel. */
  at: number;
  tampering: "none" | "dropped" | "corrupted";
  meta: FrameMeta;
}

interface SentRequest {
  at: number;
  id: number;
  method: string;
  params: unknown;
}

interface ReceivedResponse {
  at: number;
  id: number;
  result: unknown;
}

const wireFrameSchema = z
  .object({
    kind: z.string(),
    deliveryKind: z.string(),
    logicalFrameId: z.string(),
    logicalFrameOrdinal: z.number(),
    fragmentIndex: z.number().optional(),
    fragmentCount: z.number().optional(),
    frame: z
      .object({
        fromSeq: z.number(),
        toSeq: z.number(),
        payload: z.object({ kind: z.string() }).optional(),
      })
      .optional(),
  })
  .passthrough();

const messageSchema = z.object({
  id: z.number().optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
});

const requestSchema = z.object({
  id: z.number(),
  method: z.string(),
  params: z.unknown().optional(),
});

const payloadNotificationSchema = z
  .object({
    params: z
      .object({
        frame: z.object({ payload: z.object({ kind: z.string() }).passthrough() }).passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

const fragmentNotificationSchema = z
  .object({ params: z.object({ dataBase64: z.string() }).passthrough() })
  .passthrough();

const subscribeParamsSchema = z.object({
  topic: z.string(),
  connectionId: z.string(),
});

const subscribeAckSchema = z.object({ ack: z.object({ subscriptionId: z.string() }) });

function matches(fault: Fault, frame: z.output<typeof wireFrameSchema>): boolean {
  if (
    fault.action === "drop" ||
    fault.action === "corruptPayloadKind" ||
    fault.action === "breakLine"
  ) {
    return (
      frame.kind === "complete" &&
      frame.deliveryKind === "online" &&
      frame.frame?.payload?.kind === "deltas"
    );
  }
  return (
    frame.kind === "fragment" &&
    frame.deliveryKind === fault.deliveryKind &&
    frame.fragmentIndex === fault.fragmentIndex
  );
}

// One bit that turns a lower-case letter into another lower-case letter: the JSON stays valid,
// so only the fragment's checksum can tell that its bytes changed.
function flipOneBit(dataBase64: string): string {
  const bytes = Buffer.from(dataBase64, "base64");
  const start = Math.floor(bytes.length / 2);
  for (let offset = 0; offset < bytes.length; offset += 1) {
    const index = (start + offset) % bytes.length;
    const before = bytes[index];
    const after = before ^ 0x02;
    if (before >= 0x61 && before <= 0x7a && after >= 0x61 && after <= 0x7a) {
      bytes[index] = after;
      return bytes.toString("base64");
    }
  }
  throw new Error("The fragment carries no letter whose bit could be flipped safely");
}

function applyFault(
  fault: Fault,
  message: unknown,
): { line: string | null; tampering: "dropped" | "corrupted" } {
  if (fault.action === "drop") {
    return { line: null, tampering: "dropped" };
  }
  if (fault.action === "breakLine") {
    return {
      line: BROKEN_FRAME_LINE,
      tampering: "corrupted",
    };
  }
  if (fault.action === "corruptPayloadKind") {
    const parsed = payloadNotificationSchema.parse(message);
    parsed.params.frame.payload.kind = "deltbs";
    return { line: JSON.stringify(parsed), tampering: "corrupted" };
  }
  const parsed = fragmentNotificationSchema.parse(message);
  if (fault.action === "dropFragment") {
    return { line: null, tampering: "dropped" };
  }
  parsed.params.dataBase64 = flipOneBit(parsed.params.dataBase64);
  return { line: JSON.stringify(parsed), tampering: "corrupted" };
}

function frameMeta(frame: z.output<typeof wireFrameSchema>): FrameMeta {
  return {
    kind: frame.kind,
    deliveryKind: frame.deliveryKind,
    logicalFrameId: frame.logicalFrameId,
    logicalFrameOrdinal: frame.logicalFrameOrdinal,
    ...(frame.fragmentIndex === undefined
      ? {}
      : { fragmentIndex: frame.fragmentIndex, fragmentCount: frame.fragmentCount }),
    ...(frame.frame === undefined
      ? {}
      : {
          fromSeq: frame.frame.fromSeq,
          toSeq: frame.frame.toSeq,
          payloadKind: frame.frame.payload?.kind,
        }),
  };
}

/**
 * Sits between ZCode's stdout and the plugin's transport. It applies the armed faults, one per
 * matching frame and in order, and records what crossed the wire in both directions.
 */
function createFaultChannel(real: ProcessChannel) {
  const listeners = new Set<(chunk: Buffer) => void>();
  const waiters = new Set<() => void>();
  const frames: ReceivedFrame[] = [];
  const sent: SentRequest[] = [];
  const responses: ReceivedResponse[] = [];
  const warnings: string[] = [];
  let clock = 0;
  let plan: Fault[] = [];
  let pending = "";
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;

  function deliver(line: string): void {
    for (const listener of listeners) {
      listener(Buffer.from(`${line}\n`, "utf8"));
    }
  }

  function notify(): void {
    for (const waiter of Array.from(waiters)) {
      waiter();
    }
  }

  function handleStdoutLine(line: string): void {
    if (line.length === 0) {
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // The transport decides what an unparsable line means; pass it on unchanged.
      deliver(line);
      return;
    }
    const parsed = messageSchema.safeParse(message);
    if (parsed.success && parsed.data.method === "v4/conversation/frame") {
      const envelope = wireFrameSchema.safeParse(parsed.data.params);
      if (envelope.success) {
        const fault = plan[0];
        let out: string | null = line;
        let tampering: ReceivedFrame["tampering"] = "none";
        if (fault && matches(fault, envelope.data)) {
          plan = plan.slice(1);
          const applied = applyFault(fault, message);
          out = applied.line;
          tampering = applied.tampering;
        }
        frames.push({ at: clock++, tampering, meta: frameMeta(envelope.data) });
        if (out !== null) {
          deliver(out);
        }
        return;
      }
    }
    if (parsed.success && parsed.data.id !== undefined && parsed.data.result !== undefined) {
      responses.push({ at: clock++, id: parsed.data.id, result: parsed.data.result });
    }
    deliver(line);
  }

  real.onStdout((chunk) => {
    pending += chunk.toString("utf8");
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      handleStdoutLine(line);
      notify();
      newline = pending.indexOf("\n");
    }
  });

  real.onExit((code, signal) => {
    exit = { code, signal };
    notify();
  });

  const channel: ProcessChannel = {
    pid: real.pid,
    writeStdin(chunk) {
      for (const line of chunk.split("\n")) {
        if (line.length === 0) {
          continue;
        }
        const request = requestSchema.safeParse(JSON.parse(line));
        if (request.success) {
          sent.push({
            at: clock++,
            id: request.data.id,
            method: request.data.method,
            params: request.data.params,
          });
        }
      }
      real.writeStdin(chunk);
    },
    endStdin: () => real.endStdin(),
    onStdout(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onStdoutEnd: (listener) => real.onStdoutEnd(listener),
    onStderr: (listener) => real.onStderr(listener),
    onExit: (listener) => real.onExit(listener),
    onError: (listener) => real.onError(listener),
    terminate: () => real.terminate(),
  };

  return {
    channel,
    frames,
    sent,
    responses,
    warnings,
    exit: () => exit,
    arm(faults: Fault[]) {
      plan = faults;
    },
    waitUntil(description: string, condition: () => boolean): Promise<void> {
      if (condition()) {
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        // The condition may have become true between the check above and this executor.
        if (condition()) {
          resolve();
          return;
        }
        function check(): void {
          if (condition()) {
            clearTimeout(timer);
            waiters.delete(check);
            resolve();
          }
        }
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`Timed out waiting for ${description}`));
        }, WAIT_TIMEOUT_MS);
        waiters.add(check);
      });
    },
  };
}

interface EventWaiter {
  matches(event: ProviderEvent): boolean;
  resolve(event: ProviderEvent): void;
  timer: ReturnType<typeof setTimeout>;
}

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
      const existing = events.find(matches);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise((resolve, reject) => {
        const waiter: EventWaiter = {
          matches,
          resolve: (event) => {
            if (matches(event)) {
              resolve(event);
            }
          },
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

function bigPrompt(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let state = 123456789;
  const characters: string[] = [];
  for (let index = 0; index < BIG_PROMPT_LENGTH; index += 1) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    characters.push(alphabet[state % alphabet.length]);
  }
  return characters.join("");
}

function isUserMessage(event: ProviderEvent, text: string): boolean {
  return (
    event.type === "timeline.item" && event.item.type === "user_message" && event.item.text === text
  );
}

/**
 * The user messages Paseo keeps. ZCode upserts input rows again with their content unchanged,
 * and Paseo drops a repeated user message that has the same id and text.
 */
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

function notices(events: ProviderEvent[]): string[] {
  return events.flatMap((event) => (event.type === "session.notice" ? [event.notice.id] : []));
}

/** Fragment indexes ZCode delivered, per snapshot that it sent in fragments. */
function fragmentBundles(frames: ReceivedFrame[], deliveryKind: string): number[][] {
  const bundles = new Map<string, number[]>();
  for (const frame of frames) {
    if (frame.tampering !== "dropped" && frame.meta.kind === "fragment") {
      if (frame.meta.deliveryKind === deliveryKind) {
        const indexes = bundles.get(frame.meta.logicalFrameId) ?? [];
        indexes.push(frame.meta.fragmentIndex ?? -1);
        bundles.set(frame.meta.logicalFrameId, indexes);
      }
    }
  }
  return Array.from(bundles.values());
}

function tamperedFrames(frames: ReceivedFrame[]): ReceivedFrame[] {
  return frames.filter((frame) => frame.tampering !== "none");
}

type Faults = ReturnType<typeof createFaultChannel>;
type EventLog = ReturnType<typeof createEventLog>;

function isOpenFailure(
  event: ProviderEvent,
): event is Extract<ProviderEvent, { type: "request.failed" }> {
  return event.type === "request.failed" && event.requestId === "open";
}

async function startSession(root: string): Promise<{
  connection: ProviderConnection;
  log: EventLog;
  faults: Faults;
}> {
  const dataDir = join(root, "data");
  const workDir = join(root, "work");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const log = createEventLog();
  let faults: Faults | undefined;
  const provider = createZCodeProvider({
    createTransport(launch) {
      const created = createFaultChannel(spawnZCodeProcessChannel(launch, { cwd: workDir }));
      faults = created;
      return createStdioTransport(created.channel, {
        warn: (message) => created.warnings.push(message),
      });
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
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message"],
    launch: {
      ...localDesktopLaunch(),
      env: {
        ...process.env,
        // ZCode applies an account configuration only when it names the built-in revision app-server
        // loaded. That revision comes from the given path only when a personal path is given too.
        // An agent's shell exports the plugin's pinned copy, so both paths are the test's own: the
        // file the account configuration above is built from, and one beside the session data.
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE,
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personalProviderConfigFilePath({
          ZCODE_DATA_BASE_DIR: dataDir,
        }),
        // Keeps what ZCode writes during the test, and nothing of the user's, in a directory the
        // test deletes. ZCODE_DATA_BASE_DIR moves the v2 configuration only. Sessions go to the
        // database ZCODE_SESSION_DB_PATH names, which is ~/.zcode/cli/db/db.sqlite by default.
        ZCODE_DATA_BASE_DIR: dataDir,
        ZCODE_SESSION_DB_PATH: join(dataDir, "cli-db.sqlite"),
      },
    },
  });
  connection.onEvent(log.push);
  try {
    const config: ProviderSessionConfig = {
      cwd: workDir,
      env: {},
      mcpServers: {},
      settings: {},
      persist: false,
      model: "GLM-5.3-Flash",
      mode: "yolo",
    };
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: SESSION_ID,
      config,
      history: "replay",
    });
    const opened = await log.wait(
      "the session to open",
      (event) =>
        (event.type === "session.ready" || event.type === "request.failed") &&
        event.requestId === "open",
    );
    const failure = log.events.find(isOpenFailure);
    if (failure) {
      throw new Error(`ZCode session did not open: ${failure.error.message}`);
    }
    if (opened.type !== "session.ready") {
      throw new Error(`ZCode session did not open: ${opened.type}`);
    }
    if (!faults) {
      throw new Error("ZCode was not started");
    }
    return { connection, log, faults };
  } catch (error) {
    await connection.close();
    throw error;
  }
}

function sendPrompt(
  connection: ProviderConnection,
  clientMessageId: string,
  text: string,
): Promise<void> {
  return connection.send({
    type: "session.prompt",
    sessionId: SESSION_ID,
    prompt: {
      clientMessageId,
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text }] },
    },
  });
}

/** Leaves ZCode idle whether or not the previous turn is still marked as running. */
async function stopTurn(connection: ProviderConnection, log: EventLog, requestId: string) {
  await connection.send({ type: "session.interrupt", requestId, sessionId: SESSION_ID });
  await log.wait(
    `${requestId} to be acknowledged`,
    (event) => event.type === "request.completed" && event.requestId === requestId,
  );
}

function resyncRequests(faults: Faults): SentRequest[] {
  return faults.sent.filter((request) => request.method === "v4/conversation/resync");
}

/** What a resync of the conversation must carry, taken from how the plugin subscribed to it. */
function expectedResyncParams(faults: Faults): unknown {
  const subscribe = faults.sent.find(
    (request) => request.method === "v4/conversation/subscribe" && typeof request.id === "number",
  );
  if (!subscribe) {
    throw new Error("The plugin did not subscribe to the conversation");
  }
  const params = subscribeParamsSchema.parse(subscribe.params);
  const ack = subscribeAckSchema.parse(
    faults.responses.find((response) => response.id === subscribe.id)?.result,
  );
  return {
    topic: params.topic,
    connectionId: params.connectionId,
    subscriptionId: ack.ack.subscriptionId,
    base: null,
    forceSnapshot: true,
  };
}

function waitForPrompt(log: EventLog, text: string): Promise<ProviderEvent> {
  return log.wait(`${JSON.stringify(text.slice(0, 40))} on the timeline`, (event) =>
    isUserMessage(event, text),
  );
}

async function withSession(
  run: (session: {
    connection: ProviderConnection;
    log: EventLog;
    faults: Faults;
  }) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "zcode-frame-fault-"));
  try {
    // A session that fails to open has already shut ZCode down by the time this throws.
    const session = await startSession(root);
    try {
      await run(session);
    } finally {
      await session.connection.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function recoverySnapshotSeen(faults: Faults): boolean {
  return faults.frames.some(
    (frame) => frame.meta.kind === "complete" && frame.meta.deliveryKind === "recovery",
  );
}

describe("ZCode frame fault recovery E2E", () => {
  it(
    "assembles a snapshot ZCode sends in fragments and keeps applying the frames after it",
    async () => {
      await withSession(async ({ connection, log, faults }) => {
        const big = bigPrompt();
        await sendPrompt(connection, "m-big", big);
        await waitForPrompt(log, big);
        await stopTurn(connection, log, "stop-1");

        await sendPrompt(connection, "m-next", "after the big prompt");
        await waitForPrompt(log, "after the big prompt");

        expect(fragmentBundles(faults.frames, "online")[0]).toEqual([0, 1, 2]);
        expect(resyncRequests(faults)).toEqual([]);
        expect(userMessages(log.events)).toEqual([big, "after the big prompt"]);
        expect(notices(log.events)).toEqual([]);
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "resyncs after a dropped deltas frame instead of applying the frames that follow it",
    async () => {
      await withSession(async ({ connection, log, faults }) => {
        await sendPrompt(connection, "m-1", "first prompt");
        await waitForPrompt(log, "first prompt");
        await stopTurn(connection, log, "stop-1");

        faults.arm([{ action: "drop" }]);
        await sendPrompt(connection, "m-2", "second prompt");
        await faults.waitUntil("the recovery snapshot", () => recoverySnapshotSeen(faults));
        await stopTurn(connection, log, "stop-2");
        await sendPrompt(connection, "m-3", "third prompt");
        await waitForPrompt(log, "third prompt");

        expect(resyncRequests(faults).map((request) => request.params)).toEqual([
          expectedResyncParams(faults),
        ]);
        const [dropped] = tamperedFrames(faults.frames);
        const [resync] = resyncRequests(faults);
        const recovery = faults.frames.find((frame) => frame.meta.deliveryKind === "recovery");
        if (!dropped || !resync || !recovery) {
          throw new Error("Expected a dropped frame, a resync and a recovery frame");
        }
        // The frame was dropped, then the plugin resynced, then ZCode replaced the state.
        expect(dropped.at).toBeLessThan(resync.at);
        expect(resync.at).toBeLessThan(recovery.at);
        expect(tamperedFrames(faults.frames)).toEqual([
          {
            at: dropped.at,
            tampering: "dropped",
            meta: {
              kind: "complete",
              deliveryKind: "online",
              logicalFrameId: dropped.meta.logicalFrameId,
              logicalFrameOrdinal: dropped.meta.logicalFrameOrdinal,
              fromSeq: dropped.meta.fromSeq,
              toSeq: dropped.meta.toSeq,
              payloadKind: "deltas",
            },
          },
        ]);
        expect(userMessages(log.events)).toEqual(["first prompt", "second prompt", "third prompt"]);
        expect(notices(log.events)).toEqual([]);
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "resyncs after a frame whose payload was changed in transit",
    async () => {
      await withSession(async ({ connection, log, faults }) => {
        await sendPrompt(connection, "m-1", "first prompt");
        await waitForPrompt(log, "first prompt");
        await stopTurn(connection, log, "stop-1");

        faults.arm([{ action: "corruptPayloadKind" }]);
        await sendPrompt(connection, "m-2", "second prompt");
        await faults.waitUntil("the recovery snapshot", () => recoverySnapshotSeen(faults));
        await stopTurn(connection, log, "stop-2");
        await sendPrompt(connection, "m-3", "third prompt");
        await waitForPrompt(log, "third prompt");

        expect(resyncRequests(faults).map((request) => request.params)).toEqual([
          expectedResyncParams(faults),
        ]);
        expect(tamperedFrames(faults.frames).map((frame) => frame.tampering)).toEqual([
          "corrupted",
        ]);
        expect(userMessages(log.events)).toEqual(["first prompt", "second prompt", "third prompt"]);
        expect(notices(log.events)).toEqual([]);
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "resyncs again when a later frame replaces a recovery snapshot that lost a fragment",
    async () => {
      await withSession(async ({ connection, log, faults }) => {
        const big = bigPrompt();
        await sendPrompt(connection, "m-big", big);
        await waitForPrompt(log, big);
        await stopTurn(connection, log, "stop-1");

        faults.arm([
          { action: "drop" },
          { action: "dropFragment", deliveryKind: "recovery", fragmentIndex: 1 },
        ]);
        await sendPrompt(connection, "m-2", "second prompt");
        await faults.waitUntil("the recovery snapshot to lose a fragment", () =>
          faults.frames.some(
            (frame) => frame.tampering === "dropped" && frame.meta.kind === "fragment",
          ),
        );
        await stopTurn(connection, log, "stop-2");
        await sendPrompt(connection, "m-3", "third prompt");
        await waitForPrompt(log, "third prompt");

        expect(resyncRequests(faults).map((request) => request.params)).toEqual([
          expectedResyncParams(faults),
          expectedResyncParams(faults),
        ]);
        expect(fragmentBundles(faults.frames, "recovery")).toEqual([
          [0, 2],
          [0, 1, 2],
        ]);
        expect(tamperedFrames(faults.frames).map((frame) => frame.tampering)).toEqual([
          "dropped",
          "dropped",
        ]);
        expect(userMessages(log.events)).toEqual([big, "second prompt", "third prompt"]);
        expect(notices(log.events)).toEqual([]);
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "rejects a fragment whose bytes changed and resyncs instead of applying it",
    async () => {
      await withSession(async ({ connection, log, faults }) => {
        const big = bigPrompt();
        await sendPrompt(connection, "m-big", big);
        await waitForPrompt(log, big);
        await stopTurn(connection, log, "stop-1");

        faults.arm([
          { action: "drop" },
          { action: "flipFragmentBit", deliveryKind: "recovery", fragmentIndex: 1 },
        ]);
        await sendPrompt(connection, "m-2", "second prompt");
        await faults.waitUntil("a second recovery snapshot", () => {
          const bundles = fragmentBundles(faults.frames, "recovery");
          return bundles.length === 2 && bundles[1]?.join() === "0,1,2";
        });
        await stopTurn(connection, log, "stop-2");
        await sendPrompt(connection, "m-3", "third prompt");
        await waitForPrompt(log, "third prompt");

        expect(resyncRequests(faults).map((request) => request.params)).toEqual([
          expectedResyncParams(faults),
          expectedResyncParams(faults),
        ]);
        expect(fragmentBundles(faults.frames, "recovery")).toEqual([
          [0, 1, 2],
          [0, 1, 2],
        ]);
        expect(tamperedFrames(faults.frames).map((frame) => frame.tampering)).toEqual([
          "dropped",
          "corrupted",
        ]);
        // The changed snapshot was rejected, so the big prompt reached the timeline once, unchanged.
        expect(userMessages(log.events)).toEqual([big, "second prompt", "third prompt"]);
        expect(notices(log.events)).toEqual([]);
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "drops a frame line that arrives broken and resyncs as after a lost frame",
    async () => {
      await withSession(async ({ connection, log, faults }) => {
        await sendPrompt(connection, "m-1", "first prompt");
        await waitForPrompt(log, "first prompt");
        await stopTurn(connection, log, "stop-1");

        faults.arm([{ action: "breakLine" }]);
        await sendPrompt(connection, "m-2", "second prompt");
        await faults.waitUntil("the recovery snapshot", () => recoverySnapshotSeen(faults));
        await stopTurn(connection, log, "stop-2");
        await sendPrompt(connection, "m-3", "third prompt");
        await waitForPrompt(log, "third prompt");

        // The broken line cost one frame and nothing else. ZCode is still running, the session
        // stayed open, and the conversation caught up.
        expect(resyncRequests(faults).map((request) => request.params)).toEqual([
          expectedResyncParams(faults),
        ]);
        expect(tamperedFrames(faults.frames).map((frame) => frame.tampering)).toEqual([
          "corrupted",
        ]);
        expect(userMessages(log.events)).toEqual(["first prompt", "second prompt", "third prompt"]);
        expect(notices(log.events)).toEqual([]);
        expect(log.events.filter((event) => event.type === "session.closed")).toEqual([]);
        expect(faults.warnings).toEqual([
          `Ignoring a line from ZCode that is not JSON (${BROKEN_FRAME_LINE.length} characters)`,
        ]);
        expect(faults.exit()).toBeNull();
      });
    },
    TEST_TIMEOUT_MS,
  );
});
