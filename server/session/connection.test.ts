import type {
  ProviderEvent,
  ProviderInput,
  ProviderPersistence,
} from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import type { ZCodeNotification } from "../transport/protocol";
import { ZCodeTransportClosedError } from "../transport/stdio";
import {
  createFakeZCodeTransport,
  DEFAULT_SESSION_CONFIG,
  desktopLaunch,
  flushMicrotasks,
  keepBuiltinConfigInPlace,
  settingsFrame,
  snapshotFrame,
} from "../provider-fixtures";
import { createZCodeProvider, type ZCodeProviderDependencies } from "../provider";
import { SessionNotFoundError } from "./connection";

type Process = ReturnType<typeof createFakeZCodeTransport>;

const ENDED = new ZCodeTransportClosedError("ZCode process exited with signal SIGKILL");

const FIRST_SESSION_OPENED = [
  "session.opened paseo-1",
  "session.config paseo-1",
  "session.commands paseo-1",
  "session.ready paseo-1",
  "completed open-1",
];

/** A provider whose connection takes one fake ZCode process from `processes` per start, in order. */
function providerWithProcesses(
  processes: Process[],
  deps: Pick<ZCodeProviderDependencies, "prepareTransport" | "idleSessionMs" | "setTimer"> = {},
) {
  const waiting = [...processes];
  const started: Process[] = [];
  const provider = createZCodeProvider({
    createTransport: () => {
      const next = waiting.shift();
      if (!next) {
        throw new Error("The connection started a ZCode process the test did not provide");
      }
      started.push(next);
      return next.transport;
    },
    prepareTransport: async () => {},
    ...deps,
    pinBuiltinConfig: keepBuiltinConfigInPlace,
    resolveCatalog: () => ({ models: [], modes: [] }),
  });
  return { provider, started };
}

const CAPABILITIES = [
  "permission",
  "session.persistence",
  "session.list",
  "prompt.message",
  "prompt.command",
];

async function connect(
  provider: ReturnType<typeof createZCodeProvider>,
  capabilities: readonly string[] = CAPABILITIES,
) {
  const connection = await provider.connect({
    versions: [1],
    capabilities,
    launch: desktopLaunch(),
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  return { connection, events };
}

function openRequest(
  requestId: string,
  sessionId: string,
  persistence?: ProviderPersistence,
): Extract<ProviderInput, { type: "session.open" }> {
  return {
    type: "session.open",
    requestId,
    sessionId,
    config: DEFAULT_SESSION_CONFIG,
    ...(persistence ? { persistence } : {}),
    history: "skip",
  };
}

/** What Paseo keeps of an opened session, to open it again. */
function persistenceOf(events: ProviderEvent[]): ProviderPersistence | undefined {
  const opened = events.find((event) => event.type === "session.opened");
  return opened?.type === "session.opened" ? opened.persistence : undefined;
}

function sessionsIndexFrame(cwd: string, title: string): ZCodeNotification {
  const topic = `sessions-index/${cwd}`;
  return {
    method: "v4/conversation/frame",
    params: {
      wireVersion: 3,
      kind: "complete",
      deliveryKind: "initial",
      logicalFrameId: "initial",
      logicalFrameOrdinal: 1,
      topic,
      subscriptionId: "sub-1",
      frame: {
        topic,
        subscriptionId: "sub-1",
        payload: {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            workspaceId: cwd,
            sessions: [{ sessionId: "zcode-sess-1", title, lastActivityAt: 1_700_000_000_000 }],
          },
        },
      },
    },
  };
}

/** What Paseo is told, one line per event, with what tells the tests of a restart apart. */
function lines(events: ProviderEvent[]): string[] {
  return events.map((event) => {
    switch (event.type) {
      case "session.opened":
      case "session.config":
      case "session.commands":
      case "session.ready":
        return `${event.type} ${event.sessionId}`;
      case "session.closed":
        return `${event.type} ${event.sessionId}${event.error ? `: ${event.error.message}` : ""}`;
      case "request.completed":
        return `completed ${event.requestId}`;
      case "request.failed":
        return `failed ${event.requestId}: ${event.error.message}`;
      case "sessions":
        return `sessions ${event.requestId}: ${event.sessions.map((session) => session.title).join(", ")}`;
      default:
        return event.type;
    }
  });
}

describe("a connection whose ZCode process ended", () => {
  it("reports its sessions closed with the reason", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const { provider, started } = providerWithProcesses([first]);
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();

    first.emitClose(ENDED);

    expect(lines(events)).toEqual([
      ...FIRST_SESSION_OPENED,
      "session.closed paseo-1: ZCode process exited with signal SIGKILL",
    ]);
    expect(started).toEqual([first]);
    await connection.close();
  });

  it("reports the tool calls that were running as canceled before it reports the session closed", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const { provider } = providerWithProcesses([first]);
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    first.emitNotification(
      settingsFrame(
        2,
        { op: "row.appended", row: { rowId: 1, kind: "turnHeader", state: "running" } },
        { op: "state.updated", patch: { control: { phase: "running" }, revision: 2 } },
      ),
    );
    first.emitNotification(
      settingsFrame(3, {
        op: "row.appended",
        row: {
          rowId: 2,
          kind: "toolCall",
          toolCallId: "tc-1",
          toolName: "Bash",
          status: "running",
        },
      }),
    );
    const beforeEnd = events.length;

    first.emitClose(ENDED);

    // Paseo merges an item into the card of the turn it is shown in, and the closed report
    // ends that turn there.
    expect(events.slice(beforeEnd)).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: {
          id: "zcode-row-2",
          type: "tool_call",
          callId: "tc-1",
          name: "Bash",
          status: "canceled",
          error: null,
          detail: { type: "shell", command: "" },
          metadata: { zcodeStatus: "cancelled" },
        },
      },
      { type: "session.closed", sessionId: "paseo-1", error: { message: ENDED.message } },
    ]);
    await connection.close();
  });

  it("starts a new ZCode process to open a session after the last one ended", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const second = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const { provider, started } = providerWithProcesses([first, second]);
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    first.emitClose(ENDED);

    await connection.send(openRequest("open-2", "paseo-2", persistenceOf(events)));
    await flushMicrotasks();

    expect(lines(events)).toEqual([
      ...FIRST_SESSION_OPENED,
      "session.closed paseo-1: ZCode process exited with signal SIGKILL",
      "session.opened paseo-2",
      "session.config paseo-2",
      "session.commands paseo-2",
      "session.ready paseo-2",
      "completed open-2",
    ]);
    const methods = (process: Process) => process.calls.map(({ method }) => method);
    expect(methods(first)).toEqual([
      "session/create",
      "v4/conversation/subscribe",
      "workspace/readPresentation",
      "skills/referenceCatalog",
    ]);
    expect(methods(second)).toEqual([
      "session/resume",
      "v4/conversation/subscribe",
      "workspace/readPresentation",
      "skills/referenceCatalog",
    ]);
    expect(started).toEqual([first, second]);

    await connection.close();
    expect(second.isClosed()).toBe(true);
  });

  it("answers a request that needs no ZCode process without starting one", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const { provider, started } = providerWithProcesses([first]);
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    first.emitClose(ENDED);
    const closed = events.length;

    await connection.send({ type: "catalog", requestId: "catalog-1" });
    await connection.send({ type: "sessions", requestId: "list-1" });
    await flushMicrotasks();

    expect(events.slice(closed)).toEqual([
      { type: "catalog", requestId: "catalog-1", catalog: { models: [], modes: [] } },
      { type: "request.completed", requestId: "catalog-1" },
      { type: "sessions", requestId: "list-1", sessions: [] },
      { type: "request.completed", requestId: "list-1" },
    ]);
    expect(first.calls).toHaveLength(4);
    expect(started).toEqual([first]);

    await connection.close();
  });

  it("fails the requests that waited for a ZCode process that could not start, and starts again for the next request", async () => {
    const processes = [
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
    ];
    let preparations = 0;
    const { provider, started } = providerWithProcesses(processes, {
      prepareTransport: async () => {
        preparations += 1;
        if (preparations === 2) {
          throw new Error("ZCode did not accept the account configuration");
        }
      },
    });
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    processes[0]?.emitClose(ENDED);

    await connection.send(openRequest("open-2", "paseo-2"));
    await flushMicrotasks();
    await connection.send(openRequest("open-3", "paseo-3"));
    await flushMicrotasks();

    expect(lines(events).slice(-6)).toEqual([
      "failed open-2: ZCode did not accept the account configuration",
      "session.opened paseo-3",
      "session.config paseo-3",
      "session.commands paseo-3",
      "session.ready paseo-3",
      "completed open-3",
    ]);
    expect(processes.map((process) => process.isClosed())).toEqual([false, true, false]);
    expect(started).toEqual(processes);

    await connection.close();
  });

  it("reports a process that could not be stopped after its start failed with that failure", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const second = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const unstoppable = {
      ...second,
      transport: {
        ...second.transport,
        // As the real transport does: the close is reported, then stopping the process fails.
        async close() {
          await second.transport.close();
          throw new Error("taskkill failed");
        },
      },
    };
    let preparations = 0;
    const { provider } = providerWithProcesses([first, unstoppable], {
      prepareTransport: async () => {
        preparations += 1;
        if (preparations === 2) {
          throw new Error("ZCode did not accept the account configuration");
        }
      },
    });
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    first.emitClose(ENDED);

    await connection.send(openRequest("open-2", "paseo-2"));
    await flushMicrotasks();

    expect(lines(events).slice(-1)).toEqual([
      "failed open-2: ZCode did not accept the account configuration; the ZCode process could not be stopped afterwards: taskkill failed",
    ]);
    await expect(connection.close()).rejects.toThrow("taskkill failed");
  });

  it("starts one ZCode process for the requests that arrive while one is starting", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const second = createFakeZCodeTransport(
      sessionsIndexFrame(DEFAULT_SESSION_CONFIG.cwd, "Fix listing"),
    );
    const prepared = Promise.withResolvers<void>();
    let preparations = 0;
    const { provider, started } = providerWithProcesses([first, second], {
      prepareTransport: async () => {
        preparations += 1;
        if (preparations === 2) {
          await prepared.promise;
        }
      },
    });
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    first.emitClose(ENDED);

    await connection.send({
      type: "sessions",
      requestId: "list-1",
      cwd: DEFAULT_SESSION_CONFIG.cwd,
    });
    await connection.send({
      type: "sessions",
      requestId: "list-2",
      cwd: DEFAULT_SESSION_CONFIG.cwd,
    });
    await flushMicrotasks();
    expect(started).toEqual([first, second]);
    expect(second.calls).toEqual([]);

    prepared.resolve();
    await flushMicrotasks();

    expect(lines(events).slice(-4)).toEqual([
      "sessions list-1: Fix listing",
      "completed list-1",
      "sessions list-2: Fix listing",
      "completed list-2",
    ]);
    // Both listings subscribe before either has its snapshot and unsubscribes.
    expect(second.calls.map(({ method }) => method)).toEqual([
      "v4/conversation/subscribe",
      "v4/conversation/subscribe",
      "v4/conversation/unsubscribe",
      "v4/conversation/unsubscribe",
    ]);
    expect(preparations).toBe(2);

    await connection.close();
  });

  it("fails the requests that waited for a ZCode process that ended while it was starting, and starts again for the next request", async () => {
    const processes = [
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
    ];
    const prepared = Promise.withResolvers<void>();
    let preparations = 0;
    const { provider, started } = providerWithProcesses(processes, {
      prepareTransport: async () => {
        preparations += 1;
        if (preparations === 2) {
          await prepared.promise;
        }
      },
    });
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    processes[0]?.emitClose(ENDED);
    await connection.send(openRequest("open-2", "paseo-2"));
    await flushMicrotasks();

    processes[1]?.emitClose(new ZCodeTransportClosedError("ZCode process exited with code 1"));
    prepared.resolve();
    await flushMicrotasks();
    expect(lines(events).slice(-1)).toEqual(["failed open-2: ZCode process exited with code 1"]);

    await connection.send(openRequest("open-3", "paseo-3"));
    await flushMicrotasks();

    expect(lines(events).slice(-5)).toEqual([
      "session.opened paseo-3",
      "session.config paseo-3",
      "session.commands paseo-3",
      "session.ready paseo-3",
      "completed open-3",
    ]);
    expect(started).toEqual(processes);

    await connection.close();
  });

  it("closes a ZCode process that was still starting when the connection closed", async () => {
    const processes = [
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
    ];
    const prepared = Promise.withResolvers<void>();
    let preparations = 0;
    const { provider } = providerWithProcesses(processes, {
      prepareTransport: async () => {
        preparations += 1;
        if (preparations === 2) {
          await prepared.promise;
        }
      },
    });
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    processes[0]?.emitClose(ENDED);
    await connection.send(openRequest("open-2", "paseo-2"));
    await flushMicrotasks();

    const closing = connection.close();
    prepared.resolve();
    await closing;

    expect(processes.map((process) => process.isClosed())).toEqual([false, true]);
    expect(lines(events).slice(-1)).toEqual([
      "session.closed paseo-1: ZCode process exited with signal SIGKILL",
    ]);
  });
});

const IDLE_MS = 900_000;

/** The timers a connection arms, which a test runs where a clock would. */
function createFakeTimers() {
  const timers: Array<{ callback: () => void; ms: number; cancelled: boolean }> = [];
  return {
    timers,
    setTimer(callback: () => void, ms: number) {
      const timer = { callback, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
}

function userInput(seq: number) {
  return settingsFrame(seq, {
    op: "row.appended",
    row: { kind: "userInput", rowId: 1, text: "Hello", origin: "realUser" },
  });
}

const PROMPT: Extract<ProviderInput, { type: "session.prompt" }> = {
  type: "session.prompt",
  sessionId: "paseo-1",
  prompt: {
    clientMessageId: "m-2",
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text: "Again" }] },
  },
};

const OPEN_CAPABILITIES = CAPABILITIES.filter((capability) => capability !== "session.persistence");

/** An open session whose connection ends a session after `IDLE_MS`, with the timers it armed. */
async function openSessionWithIdleTimer(
  timers: ReturnType<typeof createFakeTimers>,
  {
    capabilities = CAPABILITIES,
    persist = true,
  }: { capabilities?: readonly string[]; persist?: boolean } = {},
) {
  const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
  const { provider, started } = providerWithProcesses([first], {
    idleSessionMs: IDLE_MS,
    setTimer: timers.setTimer,
  });
  const { connection, events } = await connect(provider, capabilities);
  await connection.send({
    ...openRequest("open-1", "paseo-1"),
    config: { ...DEFAULT_SESSION_CONFIG, persist },
  });
  await flushMicrotasks();
  return { first, started, connection, events };
}

describe("a session with nothing to do", () => {
  it("is ended without an error once its idle time passed, and opened again on the same process", async () => {
    const timers = createFakeTimers();
    const { first, started, connection, events } = await openSessionWithIdleTimer(timers);
    first.emitNotification(userInput(2));
    const beforeEnd = events.length;

    timers.timers.at(-1)?.callback();
    await flushMicrotasks();

    expect(events.slice(beforeEnd)).toEqual([{ type: "session.closed", sessionId: "paseo-1" }]);
    expect(first.calls.at(-1)).toEqual({
      method: "v4/conversation/unsubscribe",
      params: {
        topic: "conversation/zcode-sess-1",
        connectionId: expect.any(String),
        subscriptionId: "sub-1",
      },
    });
    await expect(connection.send(PROMPT)).rejects.toThrow(SessionNotFoundError);

    await connection.send(openRequest("open-2", "paseo-1", persistenceOf(events)));
    await flushMicrotasks();

    expect(lines(events).slice(-5)).toEqual([
      "session.opened paseo-1",
      "session.config paseo-1",
      "session.commands paseo-1",
      "session.ready paseo-1",
      "completed open-2",
    ]);
    expect(started).toEqual([first]);
    // The session opened again counts from its own open.
    expect(timers.timers.map(({ ms, cancelled }) => [ms, cancelled])).toEqual([
      [IDLE_MS, true],
      [IDLE_MS, true],
      [IDLE_MS, false],
    ]);

    await connection.close();
  });

  it("is kept as long as ZCode has stored none of its input", async () => {
    const timers = createFakeTimers();
    const { first, connection, events } = await openSessionWithIdleTimer(timers);

    timers.timers.at(-1)?.callback();
    await flushMicrotasks();

    expect(lines(events).slice(-1)).toEqual(["completed open-1"]);
    expect(first.calls).toHaveLength(4);
    expect(timers.timers.map(({ ms, cancelled }) => [ms, cancelled])).toEqual([
      [IDLE_MS, true],
      [IDLE_MS, false],
    ]);

    await connection.close();
  });

  it.each([
    {
      busy: "a turn running",
      frame: () =>
        settingsFrame(
          3,
          { op: "row.appended", row: { rowId: 1, kind: "turnHeader", state: "running" } },
          { op: "state.updated", patch: { control: { phase: "running" }, revision: 2 } },
        ),
    },
    {
      busy: "an interrupted queue",
      frame: () =>
        settingsFrame(3, {
          op: "state.updated",
          patch: {
            control: { phase: "completedInterrupted" },
            queue: { items: [{ inputId: "queued-1" }], autoDrain: false, pauseReason: "stopped" },
            revision: 2,
          },
        }),
    },
  ])("is kept while it has $busy", async ({ frame }) => {
    const timers = createFakeTimers();
    const { first, connection, events } = await openSessionWithIdleTimer(timers);
    first.emitNotification(userInput(2));
    first.emitNotification(frame());

    timers.timers.at(-1)?.callback();
    await flushMicrotasks();

    expect(lines(events)).not.toContain("session.closed paseo-1");
    // Armed at the open, at the message, at the frame that made it busy, and again at the fire.
    expect(timers.timers.map(({ ms, cancelled }) => [ms, cancelled])).toEqual([
      [IDLE_MS, true],
      [IDLE_MS, true],
      [IDLE_MS, true],
      [IDLE_MS, false],
    ]);

    await connection.close();
  });

  it("is kept while one of its prompts is being sent", async () => {
    const timers = createFakeTimers();
    const { first, connection, events } = await openSessionWithIdleTimer(timers);
    first.emitNotification(userInput(2));
    const acknowledged = Promise.withResolvers<void>();
    first.setBeforePromptAck(() => acknowledged.promise);
    await connection.send(PROMPT);
    await flushMicrotasks();

    timers.timers.at(-1)?.callback();
    await flushMicrotasks();
    expect(lines(events)).not.toContain("session.closed paseo-1");

    acknowledged.resolve();
    await flushMicrotasks();
    await connection.close();
  });

  it("counts its idle time again from every frame and from every message Paseo sends", async () => {
    const timers = createFakeTimers();
    const { first, connection, events } = await openSessionWithIdleTimer(timers);
    expect(timers.timers.map(({ ms }) => ms)).toEqual([IDLE_MS]);

    first.emitNotification(userInput(2));
    await connection.send(PROMPT);
    await flushMicrotasks();

    expect(timers.timers.map(({ ms, cancelled }) => [ms, cancelled])).toEqual([
      [IDLE_MS, true],
      [IDLE_MS, true],
      [IDLE_MS, false],
    ]);
    await connection.close();
    expect(timers.timers.every(({ cancelled }) => cancelled)).toBe(true);
    expect(lines(events)).not.toContain("session.closed paseo-1");
  });

  it("is not kept by the question Paseo asks every minute about whether it can stop", async () => {
    const timers = createFakeTimers();
    const { first, connection, events } = await openSessionWithIdleTimer(timers, {
      capabilities: [...CAPABILITIES, "session.can_stop_runtime"],
    });
    first.emitNotification(userInput(2));

    await connection.send({
      type: "session.can_stop_runtime",
      requestId: "can-stop-1",
      sessionId: "paseo-1",
    });
    await flushMicrotasks();

    expect(events).toContainEqual({
      type: "session.can_stop_runtime",
      requestId: "can-stop-1",
      sessionId: "paseo-1",
      canStop: true,
    });
    // Armed at the open and at the message alone: a question about the session is no activity.
    expect(timers.timers.map(({ ms, cancelled }) => [ms, cancelled])).toEqual([
      [IDLE_MS, true],
      [IDLE_MS, false],
    ]);

    timers.timers.at(-1)?.callback();
    await flushMicrotasks();

    expect(lines(events)).toContain("session.closed paseo-1");
    await connection.close();
  });

  it("is not ended when Paseo asked that its session not be persisted", async () => {
    const timers = createFakeTimers();
    const { first, connection, events } = await openSessionWithIdleTimer(timers, {
      persist: false,
    });
    first.emitNotification(userInput(2));

    expect(timers.timers).toEqual([]);
    expect(lines(events)).not.toContain("session.closed paseo-1");

    await connection.close();
  });

  it("is not ended on a connection where Paseo cannot open a session again", async () => {
    const timers = createFakeTimers();
    const { first, connection } = await openSessionWithIdleTimer(timers, {
      capabilities: OPEN_CAPABILITIES,
    });
    first.emitNotification(userInput(2));

    expect(timers.timers).toEqual([]);

    await connection.close();
  });

  it("ends a persisted session reopened with history skip after it stays idle", async () => {
    const timers = createFakeTimers();
    const first = createFakeZCodeTransport(
      snapshotFrame(1, "completedSuccess", "completedSuccess"),
    );
    const { provider } = providerWithProcesses([first], {
      idleSessionMs: IDLE_MS,
      setTimer: timers.setTimer,
    });
    const { connection, events } = await connect(provider, [
      ...OPEN_CAPABILITIES,
      "session.persistence",
    ]);
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      persistence: { version: 1, data: { zcodeSessionId: "zcode-sess-1" } },
      history: "skip",
    });
    await flushMicrotasks();

    expect(timers.timers).toHaveLength(1);
    timers.timers[0]?.callback();
    await flushMicrotasks();

    expect(lines(events)).toContain("session.closed paseo-1");
    await connection.close();
  });
});
