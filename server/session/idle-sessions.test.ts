import type { ProviderInput } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import {
  createFakeZCodeTransport,
  DEFAULT_SESSION_CONFIG,
  flushMicrotasks,
  settingsFrame,
  snapshotFrame,
} from "../provider-fixtures";
import { SessionNotFoundError } from "./connection";
import {
  CAPABILITIES,
  connect,
  lines,
  openRequest,
  persistenceOf,
  providerWithProcesses,
} from "./connection-fixtures";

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

  it("is ended once ZCode stored it from an input that shows no message, such as /compact", async () => {
    const timers = createFakeTimers();
    const { first, connection, events } = await openSessionWithIdleTimer(timers);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "m-1",
        delivery: "auto",
        input: { type: "command", name: "compact", arguments: "" },
      },
    });
    await flushMicrotasks();
    const beforeEnd = events.length;

    timers.timers.at(-1)?.callback();
    await flushMicrotasks();

    expect(events.slice(beforeEnd)).toEqual([{ type: "session.closed", sessionId: "paseo-1" }]);
    expect(first.calls.filter(({ method }) => method === "session/close")).toEqual([]);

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
            queue: {
              items: [{ queueItemId: "queued-1", dispatch: { state: "queued" } }],
              autoDrain: false,
              pauseReason: "stopped",
            },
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
