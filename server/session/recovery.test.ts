import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { V4FrameDeliveryKind } from "../v4/frame";
import { createV4SessionProjection } from "../v4/projection";
import type { ZCodeServerRequest } from "../transport/protocol";
import {
  ZCodeTransportClosedError,
  type ZCodeRequestOptions,
  type ZCodeTransport,
} from "../transport/stdio";
import {
  applySessionFrame,
  createFrameRecovery,
  releasePromptWait,
  resyncForPrompt,
  type FrameRecoveryContext,
} from "./recovery";
import type { ActiveSession } from "./state";

interface Route {
  topic: string;
  subscriptionId: string;
}

interface FakeTimer {
  callback: () => void;
  ms: number;
  cancelled: boolean;
}

const ROOT_ROUTE: Route = { topic: "conversation/z-sess-1", subscriptionId: "sub-1" };
const RESYNC_PARAMS = {
  topic: ROOT_ROUTE.topic,
  connectionId: "conn-1",
  subscriptionId: ROOT_ROUTE.subscriptionId,
  base: null,
  forceSnapshot: true,
};
// What a prompt is told when the resync it asked for came to nothing.
const NOT_SENT =
  "The message was not sent because the ZCode conversation could not be resynchronized: ";

// ZCode numbers the logical frames of each subscription in arrival order.
function frameCounter(route: Route) {
  let ordinal = 0;
  return (
    deliveryKind: V4FrameDeliveryKind,
    payload: unknown,
    seq: [fromSeq: number, toSeq: number] = [0, 0],
  ): unknown => {
    ordinal += 1;
    return {
      wireVersion: 3,
      kind: "complete",
      deliveryKind,
      logicalFrameId: `frame-${ordinal}`,
      logicalFrameOrdinal: ordinal,
      topic: route.topic,
      subscriptionId: route.subscriptionId,
      frame: {
        topic: route.topic,
        subscriptionId: route.subscriptionId,
        fromSeq: seq[0],
        toSeq: seq[1],
        sentAt: 1_700_000_000_000,
        payload,
      },
    };
  };
}

function snapshot(seq: number, window: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    protocolVersion: 1,
    sessionId: "z-sess-1",
    logEpoch: "epoch-1",
    seq,
    revision: seq,
    control: { phase: "completedSuccess" },
    rows: { window },
  };
}

function greeting(seq: number, text: string): Record<string, unknown> {
  return { kind: "snapshot", snapshot: snapshot(seq, [{ rowId: 1, kind: "assistantText", text }]) };
}

function deltas(...ops: Array<Record<string, unknown>>): Record<string, unknown> {
  return { kind: "deltas", deltas: ops };
}

function textAppend(append: string): Record<string, unknown> {
  return { op: "row.delta", rowId: 1, path: "text", append };
}

// Passes the wire layer but not the conversation frame schema, like a frame whose bytes changed.
const CORRUPT_PAYLOAD = { kind: "deltbs", deltas: [] };
const CORRUPT_FIELDS =
  "{\"payload\":[\"Invalid discriminator value. Expected 'snapshot' | 'deltas'\"]}";

function timelineText(sessionId: string, text: string): ProviderEvent {
  return {
    type: "timeline.item",
    sessionId,
    item: { id: "zcode-row-1", type: "assistant_message", text },
  };
}

interface RecordedRequest {
  method: string;
  params: unknown;
  settle: { resolve(value: unknown): void; reject(error: Error): void };
}

function createFakeTransport() {
  const requests: RecordedRequest[] = [];
  const transport: ZCodeTransport = {
    request(
      method: string,
      params?: unknown,
      options?: ZCodeRequestOptions<unknown> & { resultSchema?: z.ZodType<unknown> },
    ) {
      const settle = Promise.withResolvers<unknown>();
      requests.push({
        method,
        params,
        settle: {
          resolve: (value) =>
            settle.resolve(options?.resultSchema ? options.resultSchema.parse(value) : value),
          reject: settle.reject,
        },
      });
      return settle.promise;
    },
    respond() {},
    respondError() {},
    onNotification() {
      return () => {};
    },
    onServerRequest(_listener: (request: ZCodeServerRequest) => void) {
      return () => {};
    },
    onStderr() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    async close() {},
  };
  return { transport, requests };
}

function sentRequests(requests: RecordedRequest[]) {
  return requests.map(({ method, params }) => ({ method, params }));
}

const RESYNC_ACK = {
  ack: { subscriptionId: ROOT_ROUTE.subscriptionId, mode: "snapshot", logEpoch: "epoch-1" },
};

function createSession(overrides: Partial<ActiveSession> = {}): ActiveSession {
  return {
    paseoSessionId: "paseo-sess-1",
    zcodeSessionId: "z-sess-1",
    workspacePath: "/workspace",
    topic: ROOT_ROUTE.topic,
    subscriptionId: ROOT_ROUTE.subscriptionId,
    projection: createV4SessionProjection("paseo-sess-1"),
    frameRecovery: createFrameRecovery(),
    childSessionIds: new Set(),
    settledSubagentIds: new Set(),
    failedSubagentIds: new Set(),
    autoApprovedPermissions: new Set(),
    mode: "build",
    planEnabled: false,
    zcodeConfig: null,
    ...overrides,
  };
}

function createContext(...sessions: ActiveSession[]) {
  const transport = createFakeTransport();
  const live = new Map(sessions.map((session) => [session.paseoSessionId, session]));
  const events: ProviderEvent[] = [];
  const warnings: string[] = [];
  const timers: FakeTimer[] = [];
  const context: FrameRecoveryContext = {
    transport: transport.transport,
    connectionId: RESYNC_PARAMS.connectionId,
    sessions: live,
    isLive: (session) => live.get(session.paseoSessionId) === session,
    emit: (event) => {
      events.push(event);
    },
    warn: (message) => {
      warnings.push(message);
    },
    setTimer(callback, ms) {
      const timer: FakeTimer = { callback, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
  return { requests: transport.requests, live, context, events, warnings, timers };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => {
    queueMicrotask(resolve);
  });
}

// Brings a session to the point where resynchronizing was given up: three resyncs in a row
// delivered a corrupt snapshot. The projection stays at the state of the first frame.
function giveUp(
  session: ActiveSession,
  context: FrameRecoveryContext,
): ReturnType<typeof frameCounter> {
  const frame = frameCounter(ROOT_ROUTE);
  applySessionFrame(session, frame("initial", greeting(1, "Hello")), context);
  applySessionFrame(session, frame("online", deltas(textAppend("!")), [2, 3]), context);
  applySessionFrame(session, frame("recovery", CORRUPT_PAYLOAD), context);
  applySessionFrame(session, frame("recovery", CORRUPT_PAYLOAD), context);
  applySessionFrame(session, frame("recovery", CORRUPT_PAYLOAD), context);
  expect(session.frameRecovery).toEqual({ attempts: 4, resyncing: false, failed: true });
  return frame;
}

/** How a promise ended, readable without awaiting it. */
function track(promise: Promise<void>): { state: () => string; failure: () => unknown } {
  let state = "pending";
  let failure: unknown;
  void promise.then(
    () => {
      state = "resolved";
    },
    (error: unknown) => {
      state = "rejected";
      failure = error;
    },
  );
  return { state: () => state, failure: () => failure };
}

describe("applySessionFrame", () => {
  it("resyncs the subscription once and drops online deltas until the recovery snapshot is applied", async () => {
    const frame = frameCounter(ROOT_ROUTE);
    const session = createSession();
    const { requests, context, warnings } = createContext(session);
    expect(applySessionFrame(session, frame("initial", greeting(1, "Hello")), context)).toEqual([
      timelineText("paseo-sess-1", "Hello"),
    ]);

    expect(
      applySessionFrame(session, frame("online", deltas(textAppend("!")), [3, 4]), context),
    ).toEqual([]);
    expect(sentRequests(requests)).toEqual([
      { method: "v4/conversation/resync", params: RESYNC_PARAMS },
    ]);
    expect(warnings).toEqual([
      "ZCode conversation frame frame-2 (ordinal 2, online) does not follow the applied " +
        "conversation state: its deltas start at seq 3 but the applied state ends at seq 1; " +
        "resynchronizing conversation/z-sess-1 (attempt 1 of 3)",
    ]);

    // Deltas ZCode keeps sending are covered by the recovery snapshot, so they are neither
    // applied nor counted, whether they continue the applied state or skip it.
    expect(
      applySessionFrame(session, frame("online", deltas(textAppend("?")), [4, 5]), context),
    ).toEqual([]);
    expect(
      applySessionFrame(session, frame("online", deltas(textAppend("?")), [1, 2]), context),
    ).toEqual([]);
    expect(session.projection.getState().seq).toBe(1);
    expect(sentRequests(requests)).toHaveLength(1);
    expect(warnings).toHaveLength(1);

    requests[0]?.settle.resolve(RESYNC_ACK);
    await flush();
    expect(session.frameRecovery).toEqual({ attempts: 1, resyncing: true, failed: false });

    expect(applySessionFrame(session, frame("recovery", greeting(5, "Hello!")), context)).toEqual([
      timelineText("paseo-sess-1", "Hello!"),
    ]);
    expect(session.frameRecovery).toEqual({ attempts: 0, resyncing: false, failed: false });
    expect(session.projection.getState().seq).toBe(5);

    expect(
      applySessionFrame(session, frame("online", deltas(textAppend("?")), [5, 6]), context),
    ).toEqual([timelineText("paseo-sess-1", "Hello!?")]);
    expect(sentRequests(requests)).toHaveLength(1);
  });

  it("applies an online snapshot that arrives during a resync but keeps waiting for the recovery frame", async () => {
    const frame = frameCounter(ROOT_ROUTE);
    const session = createSession();
    const { requests, context } = createContext(session);
    applySessionFrame(session, frame("initial", greeting(1, "Hello")), context);
    applySessionFrame(session, frame("online", deltas(textAppend("!")), [3, 4]), context);

    expect(applySessionFrame(session, frame("online", greeting(4, "Hello!")), context)).toEqual([
      timelineText("paseo-sess-1", "Hello!"),
    ]);
    expect(session.frameRecovery).toEqual({ attempts: 1, resyncing: true, failed: false });

    requests[0]?.settle.resolve(RESYNC_ACK);
    await flush();
    applySessionFrame(session, frame("recovery", greeting(4, "Hello!")), context);
    expect(session.frameRecovery).toEqual({ attempts: 0, resyncing: false, failed: false });
  });

  it("counts a corrupt frame as a loss and a corrupt recovery frame as a failed attempt", () => {
    const frame = frameCounter(ROOT_ROUTE);
    const session = createSession();
    const { requests, context, warnings } = createContext(session);
    applySessionFrame(session, frame("initial", greeting(1, "Hello")), context);

    expect(applySessionFrame(session, frame("online", CORRUPT_PAYLOAD, [1, 2]), context)).toEqual(
      [],
    );
    expect(applySessionFrame(session, frame("recovery", CORRUPT_PAYLOAD), context)).toEqual([]);
    expect(sentRequests(requests)).toEqual([
      { method: "v4/conversation/resync", params: RESYNC_PARAMS },
      { method: "v4/conversation/resync", params: RESYNC_PARAMS },
    ]);
    expect(session.frameRecovery).toEqual({ attempts: 2, resyncing: true, failed: false });
    expect(warnings).toEqual([
      "ZCode conversation frame frame-2 (ordinal 2, online) does not match the V4 conversation " +
        `frame schema: ${CORRUPT_FIELDS}; resynchronizing conversation/z-sess-1 (attempt 1 of 3)`,
      "ZCode conversation frame frame-3 (ordinal 3, recovery) does not match the V4 " +
        `conversation frame schema: ${CORRUPT_FIELDS}; resynchronizing conversation/z-sess-1 ` +
        "(attempt 2 of 3)",
    ]);
  });

  it("gives up after three attempts without a recovery snapshot and stops applying frames", () => {
    const frame = frameCounter(ROOT_ROUTE);
    const session = createSession();
    const { requests, context, events, warnings } = createContext(session);
    applySessionFrame(session, frame("initial", greeting(1, "Hello")), context);
    applySessionFrame(session, frame("online", deltas(textAppend("!")), [2, 3]), context);
    applySessionFrame(session, frame("recovery", CORRUPT_PAYLOAD), context);
    applySessionFrame(session, frame("recovery", CORRUPT_PAYLOAD), context);
    expect(sentRequests(requests)).toEqual([
      { method: "v4/conversation/resync", params: RESYNC_PARAMS },
      { method: "v4/conversation/resync", params: RESYNC_PARAMS },
      { method: "v4/conversation/resync", params: RESYNC_PARAMS },
    ]);

    expect(applySessionFrame(session, frame("recovery", CORRUPT_PAYLOAD), context)).toEqual([]);
    expect(sentRequests(requests)).toHaveLength(3);
    expect(session.frameRecovery).toEqual({ attempts: 4, resyncing: false, failed: true });
    expect(events).toEqual([
      {
        type: "session.notice",
        sessionId: "paseo-sess-1",
        notice: {
          id: "zcode-frame-recovery",
          severity: "error",
          title: "Could not resynchronize the ZCode conversation",
          description:
            "ZCode conversation frame frame-5 (ordinal 5, recovery) does not match the V4 " +
            `conversation frame schema: ${CORRUPT_FIELDS}; giving up on resynchronizing ` +
            "conversation/z-sess-1 after 3 attempts. Timeline updates are paused: the next " +
            "message tries to resynchronize first and is not sent if that fails.",
        },
      },
    ]);
    expect(warnings).toHaveLength(4);

    // The projection is stale from here on, so nothing that follows it is applied.
    expect(
      applySessionFrame(session, frame("online", deltas(textAppend("?")), [3, 4]), context),
    ).toEqual([]);
    expect(session.projection.getState().seq).toBe(1);
  });

  it("stops waiting for a recovery snapshot when ZCode rejects the resync", async () => {
    const frame = frameCounter(ROOT_ROUTE);
    const session = createSession();
    const { requests, context, warnings } = createContext(session);
    applySessionFrame(session, frame("initial", greeting(1, "Hello")), context);
    applySessionFrame(session, frame("online", deltas(textAppend("!")), [2, 3]), context);
    requests[0]?.settle.reject(new ZCodeTransportClosedError());
    await flush();
    expect(session.frameRecovery).toEqual({ attempts: 1, resyncing: false, failed: false });
    expect(warnings).toEqual([
      "ZCode conversation frame frame-2 (ordinal 2, online) does not follow the applied " +
        "conversation state: its deltas start at seq 2 but the applied state ends at seq 1; " +
        "resynchronizing conversation/z-sess-1 (attempt 1 of 3)",
      "ZCode did not acknowledge the resync of conversation/z-sess-1: ZCode transport is closed",
    ]);

    // Deltas that continue the applied state apply again, and the next lost frame starts a new attempt.
    expect(
      applySessionFrame(session, frame("online", deltas(textAppend("!")), [1, 2]), context),
    ).toEqual([timelineText("paseo-sess-1", "Hello!")]);
    applySessionFrame(session, frame("online", deltas(textAppend("?")), [4, 5]), context);
    expect(sentRequests(requests)).toHaveLength(2);
    expect(session.frameRecovery).toEqual({ attempts: 2, resyncing: true, failed: false });
  });

  it("ignores the failure of a resync for a session that was closed meanwhile", async () => {
    const frame = frameCounter(ROOT_ROUTE);
    const session = createSession();
    const { requests, live, context, events, warnings } = createContext(session);
    applySessionFrame(session, frame("initial", greeting(1, "Hello")), context);
    applySessionFrame(session, frame("online", deltas(textAppend("!")), [2, 3]), context);

    live.delete(session.paseoSessionId);
    requests[0]?.settle.reject(new ZCodeTransportClosedError());
    await flush();
    expect(events).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(session.frameRecovery).toEqual({ attempts: 1, resyncing: true, failed: false });
  });

  it("reports a subsession that gave up on its root session", () => {
    const childRoute: Route = { topic: "conversation/z-child", subscriptionId: "sub-child" };
    const frame = frameCounter(childRoute);
    const root = createSession({ paseoSessionId: "paseo-root", zcodeSessionId: "z-root" });
    const child = createSession({
      paseoSessionId: "z-child",
      parentSessionId: "paseo-root",
      zcodeSessionId: "z-child",
      topic: childRoute.topic,
      subscriptionId: childRoute.subscriptionId,
      projection: createV4SessionProjection("z-child", true, false, true),
    });
    const { context, events } = createContext(root, child);
    applySessionFrame(child, frame("initial", greeting(1, "Hello")), context);
    applySessionFrame(child, frame("online", deltas(textAppend("!")), [2, 3]), context);
    applySessionFrame(child, frame("recovery", CORRUPT_PAYLOAD), context);
    applySessionFrame(child, frame("recovery", CORRUPT_PAYLOAD), context);
    applySessionFrame(child, frame("recovery", CORRUPT_PAYLOAD), context);

    expect(events).toEqual([
      {
        type: "session.notice",
        sessionId: "paseo-root",
        notice: {
          id: "zcode-frame-recovery",
          severity: "error",
          title: "Could not resynchronize the ZCode conversation",
          description:
            "ZCode conversation frame frame-5 (ordinal 5, recovery) does not match the V4 " +
            `conversation frame schema: ${CORRUPT_FIELDS}; giving up on resynchronizing ` +
            "conversation/z-child after 3 attempts. Timeline updates are paused: the next " +
            "message tries to resynchronize first and is not sent if that fails.",
        },
      },
    ]);
  });
});

describe("resyncForPrompt", () => {
  it("does nothing for a session that has not given up", async () => {
    const session = createSession();
    const { requests, context, timers } = createContext(session);

    await expect(resyncForPrompt(session, context)).resolves.toBeUndefined();

    expect(sentRequests(requests)).toEqual([]);
    expect(timers).toEqual([]);
  });

  it("resyncs again and lets the prompt through once the recovery snapshot applied", async () => {
    const session = createSession();
    const { requests, context, events, warnings, timers } = createContext(session);
    const frame = giveUp(session, context);
    events.length = 0;
    warnings.length = 0;

    const first = track(resyncForPrompt(session, context));
    const second = track(resyncForPrompt(session, context));
    // One resync serves every prompt that arrives while it is in flight.
    expect(sentRequests(requests)).toEqual(
      Array(4).fill({ method: "v4/conversation/resync", params: RESYNC_PARAMS }),
    );
    expect(session.frameRecovery).toMatchObject({ attempts: 3, resyncing: true, failed: false });
    expect(timers).toMatchObject([{ ms: 15_000, cancelled: false }]);
    expect(warnings).toEqual([
      "resynchronizing conversation/z-sess-1 again before sending a prompt",
    ]);
    await flush();
    expect([first.state(), second.state()]).toEqual(["pending", "pending"]);

    requests[3]?.settle.resolve(RESYNC_ACK);
    await flush();
    // The snapshot is compared with the stale rows, so what the lost frames carried is emitted.
    expect(applySessionFrame(session, frame("recovery", greeting(5, "Hello!")), context)).toEqual([
      timelineText("paseo-sess-1", "Hello!"),
    ]);
    await flush();
    expect([first.state(), second.state()]).toEqual(["resolved", "resolved"]);
    expect(session.frameRecovery).toEqual({ attempts: 0, resyncing: false, failed: false });
    expect(timers).toMatchObject([{ ms: 15_000, cancelled: true }]);
    expect(events).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it("fails the prompt when the recovery snapshot it asked for is corrupt", async () => {
    const session = createSession();
    const { requests, context, events, warnings, timers } = createContext(session);
    const frame = giveUp(session, context);
    events.length = 0;
    warnings.length = 0;

    const prompt = track(resyncForPrompt(session, context));
    requests[3]?.settle.resolve(RESYNC_ACK);
    await flush();
    expect(applySessionFrame(session, frame("recovery", CORRUPT_PAYLOAD), context)).toEqual([]);
    await flush();

    expect(prompt.state()).toBe("rejected");
    expect(prompt.failure()).toEqual(
      new Error(
        `${NOT_SENT}ZCode conversation frame frame-6 (ordinal 6, recovery) does not match the V4 ` +
          `conversation frame schema: ${CORRUPT_FIELDS}`,
      ),
    );
    expect(session.frameRecovery).toEqual({ attempts: 4, resyncing: false, failed: true });
    expect(timers).toMatchObject([{ ms: 15_000, cancelled: true }]);
    // The prompt reports the failure, so the notice from the first give-up is not raised again.
    expect(events).toEqual([]);
    expect(warnings).toEqual([
      "resynchronizing conversation/z-sess-1 again before sending a prompt",
      "ZCode conversation frame frame-6 (ordinal 6, recovery) does not match the V4 conversation " +
        `frame schema: ${CORRUPT_FIELDS}; giving up on resynchronizing conversation/z-sess-1 ` +
        "after 3 attempts",
    ]);

    // The projection is still stale, so the frames keep being dropped and nothing is resent.
    expect(
      applySessionFrame(session, frame("online", deltas(textAppend("?")), [3, 4]), context),
    ).toEqual([]);
    expect(sentRequests(requests)).toHaveLength(4);
  });

  it("fails the prompt when ZCode acknowledges the resync but delivers no recovery snapshot", async () => {
    const session = createSession();
    const { requests, context, events, warnings, timers } = createContext(session);
    const frame = giveUp(session, context);
    events.length = 0;
    warnings.length = 0;

    const prompt = track(resyncForPrompt(session, context));
    requests[3]?.settle.resolve(RESYNC_ACK);
    await flush();
    expect(prompt.state()).toBe("pending");

    timers[0]?.callback();
    await flush();

    expect(prompt.state()).toBe("rejected");
    expect(prompt.failure()).toEqual(
      new Error(`${NOT_SENT}ZCode did not deliver a recovery snapshot within 15 seconds`),
    );
    expect(session.frameRecovery).toEqual({ attempts: 3, resyncing: false, failed: true });
    expect(warnings).toEqual([
      "resynchronizing conversation/z-sess-1 again before sending a prompt",
      "ZCode did not deliver a recovery snapshot of conversation/z-sess-1 within 15 seconds",
    ]);
    // A snapshot that comes after the prompt gave up is not applied either.
    expect(applySessionFrame(session, frame("recovery", greeting(5, "Hello!")), context)).toEqual(
      [],
    );
  });

  it("lets a prompt waiting for a resync go on when its session is released, without the timer", async () => {
    const session = createSession();
    const { requests, live, context, timers } = createContext(session);
    giveUp(session, context);

    const prompt = track(resyncForPrompt(session, context));
    live.delete(session.paseoSessionId);
    releasePromptWait(session);
    await flush();
    requests[3]?.settle.reject(new ZCodeTransportClosedError());
    await flush();

    // The prompt then finds its session gone, which is what it reports.
    expect(prompt.state()).toBe("resolved");
    expect(timers).toMatchObject([{ ms: 15_000, cancelled: true }]);
  });

  it("fails the prompt when ZCode rejects the resync", async () => {
    const session = createSession();
    const { requests, context, warnings, timers } = createContext(session);
    giveUp(session, context);
    warnings.length = 0;

    const prompt = track(resyncForPrompt(session, context));
    requests[3]?.settle.reject(new ZCodeTransportClosedError());
    await flush();

    expect(prompt.state()).toBe("rejected");
    expect(prompt.failure()).toEqual(
      new Error(
        `${NOT_SENT}ZCode did not acknowledge the resync of conversation/z-sess-1: ZCode ` +
          "transport is closed",
      ),
    );
    expect(session.frameRecovery).toEqual({ attempts: 3, resyncing: false, failed: true });
    expect(timers).toMatchObject([{ ms: 15_000, cancelled: true }]);
    expect(warnings).toEqual([
      "resynchronizing conversation/z-sess-1 again before sending a prompt",
      "ZCode did not acknowledge the resync of conversation/z-sess-1: ZCode transport is closed",
    ]);
  });
});
