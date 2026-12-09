import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { DEFAULT_ZCODE_MODES } from "../catalog";
import { createZCodeProvider } from "../provider";
import {
  DEFAULT_SESSION_CONFIG,
  desktopLaunch,
  keepBuiltinConfigInPlace,
} from "../provider-fixtures";
import { completeFrame, createSubsessionFakeTransport, flushAsync } from "./subsessions-fixtures";

describe("session.subsession support", () => {
  it("tells Paseo a subagent session closed before its subscription ends, so the news never reaches one opened again meanwhile", async () => {
    const unsubscribed = Promise.withResolvers<void>();
    const fake = createSubsessionFakeTransport({
      "conversation/zcode-parent": {
        subscriptionId: "sub-parent",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "zcode-parent",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "draft" },
          rows: { firstRowId: null, window: [] },
        },
      },
      "conversation/z-child": {
        subscriptionId: "sub-child",
        deferUnsubscribe: unsubscribed.promise,
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "z-child",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          rows: { firstRowId: null, window: [] },
        },
      },
    });
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
      launch: desktopLaunch(),
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-parent",
      config: DEFAULT_SESSION_CONFIG,
      history: "skip",
    });
    await flushAsync();
    fake.emitNotification(
      completeFrame("conversation/zcode-parent", "sub-parent", "online", 1, 2, {
        kind: "deltas",
        deltas: [
          {
            op: "state.updated",
            patch: {
              subagents: {
                revision: 1,
                childSessionIds: ["z-child"],
                running: [
                  {
                    childSessionId: "z-child",
                    toolCallId: "tc-child",
                    subagentType: "Explore",
                    title: "Look around",
                    status: "running",
                  },
                ],
                ended: [],
              },
            },
          },
        ],
      }),
    );
    await flushAsync();
    events.length = 0;

    const closing = connection.send({
      type: "session.close",
      requestId: "close-1",
      sessionId: "paseo-parent",
    });
    await flushAsync();

    // ZCode has not answered the end of the subscription of the subagent yet.
    expect(events).toEqual([{ type: "session.closed", sessionId: "z-child" }]);

    unsubscribed.resolve();
    await closing;
    await flushAsync();
    expect(events).toEqual([
      { type: "session.closed", sessionId: "z-child" },
      { type: "session.closed", sessionId: "paseo-parent" },
      { type: "request.completed", requestId: "close-1" },
    ]);

    await connection.close();
  });

  it("does not end a subagent session for its idle time, which Paseo would not open again", async () => {
    const fake = createSubsessionFakeTransport({
      "conversation/zcode-parent": {
        subscriptionId: "sub-parent",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "zcode-parent",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "draft" },
          rows: { firstRowId: null, window: [] },
        },
      },
      "conversation/z-child": {
        subscriptionId: "sub-child",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "z-child",
          logEpoch: "epoch-1",
          seq: 2,
          revision: 2,
          control: { phase: "completedSuccess" },
          rows: {
            firstRowId: 1,
            window: [{ rowId: 1, kind: "userInput", text: "Look around", origin: "mailbox" }],
          },
        },
      },
    });
    const timers: Array<{ ms: number; cancelled: boolean }> = [];
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
      idleSessionMs: 900_000,
      setTimer: (_callback, ms) => {
        const timer = { ms, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: desktopLaunch(),
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-parent",
      config: DEFAULT_SESSION_CONFIG,
      history: "skip",
    });
    await flushAsync();
    const parentTimers = timers.length;

    fake.emitNotification(
      completeFrame("conversation/zcode-parent", "sub-parent", "online", 1, 2, {
        kind: "deltas",
        deltas: [
          {
            op: "state.updated",
            patch: {
              subagents: {
                revision: 1,
                childSessionIds: ["z-child"],
                running: [],
                ended: [
                  {
                    childSessionId: "z-child",
                    toolCallId: "tc-child",
                    subagentType: "Explore",
                    title: "Look around",
                    status: "completed",
                  },
                ],
              },
            },
          },
        ],
      }),
    );
    await flushAsync();
    // ZCode goes on sending frames of the subagent after it opened.
    fake.emitNotification(
      completeFrame("conversation/z-child", "sub-child", "online", 2, 3, {
        kind: "deltas",
        deltas: [{ op: "state.updated", patch: { revision: 3 } }],
      }),
    );
    await flushAsync();

    expect(
      events.filter((event) => event.type === "session.opened").map((event) => event.sessionId),
    ).toEqual(["paseo-parent", "z-child"]);
    // The parent frame armed the parent alone: the subagent session counts no idle time.
    expect(timers.slice(parentTimers).map(({ ms, cancelled }) => [ms, cancelled])).toEqual([
      [900_000, false],
    ]);
    expect(timers.slice(0, parentTimers).every(({ cancelled }) => cancelled)).toBe(true);

    await connection.close();
  });

  it("cancels in-flight child subscriptions when the parent closes and warns without crashing on child errors", async () => {
    const deferredChild = Promise.withResolvers<void>();
    const fake = createSubsessionFakeTransport({
      "conversation/zcode-parent": {
        subscriptionId: "sub-parent",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "zcode-parent",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "draft" },
          rows: { firstRowId: null, window: [] },
        },
      },
      "conversation/z-child-fail": {
        subscriptionId: "sub-child-fail",
        subscribeError: new Error("Child transcript missing"),
      },
      "conversation/z-child-slow": {
        subscriptionId: "sub-child-slow",
        deferSubscribe: deferredChild.promise,
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "z-child-slow",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          rows: { firstRowId: null, window: [] },
        },
      },
    });

    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
      launch: desktopLaunch(),
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-parent",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushAsync();
    events.length = 0;

    fake.emitNotification(
      completeFrame("conversation/zcode-parent", "sub-parent", "online", 1, 2, {
        kind: "deltas",
        deltas: [
          {
            op: "state.updated",
            patch: {
              subagents: {
                revision: 1,
                childSessionIds: ["z-child-fail", "z-child-slow"],
                running: [
                  {
                    childSessionId: "z-child-fail",
                    toolCallId: "tc-fail",
                    subagentType: "Explore",
                    title: "Broken child",
                    status: "running",
                  },
                  {
                    childSessionId: "z-child-slow",
                    toolCallId: "tc-slow",
                    subagentType: "Explore",
                    title: "Slow child",
                    status: "running",
                  },
                ],
                ended: [],
              },
            },
          },
        ],
      }),
    );
    await flushAsync();

    expect(events.filter((event) => event.type === "session.notice")).toEqual([
      {
        type: "session.notice",
        sessionId: "paseo-parent",
        notice: {
          id: "zcode-subsession-z-child-fail",
          severity: "warning",
          title: "Could not load ZCode subagent session",
          description: "Child transcript missing",
        },
      },
    ]);

    // Close the parent while z-child-slow is still awaiting subscribe, then resolve the subscribe.
    events.length = 0;
    await connection.send({
      type: "session.close",
      requestId: "close-1",
      sessionId: "paseo-parent",
    });
    await flushAsync();
    deferredChild.resolve();
    await flushAsync();

    expect(events.filter((e) => e.type === "session.opened")).toEqual([]);
    expect(
      fake.calls
        .filter((call) => call.method === "v4/conversation/unsubscribe")
        .map((c) => c.params),
    ).toContainEqual(
      expect.objectContaining({
        topic: "conversation/z-child-slow",
        subscriptionId: "sub-child-slow",
      }),
    );

    await connection.close();
  });

  it("unregisters a subagent session when a frame buffered during its open is corrupt", async () => {
    const olderHistory = Promise.withResolvers<void>();
    const fake = createSubsessionFakeTransport({
      "conversation/zcode-parent": {
        subscriptionId: "sub-parent",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "zcode-parent",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "draft" },
          rows: { firstRowId: null, window: [] },
        },
      },
      "conversation/z-child-corrupt": {
        subscriptionId: "sub-child-corrupt",
        deferOlderHistory: olderHistory.promise,
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "z-child-corrupt",
          logEpoch: "epoch-1",
          seq: 4,
          revision: 1,
          control: { phase: "completedSuccess" },
          rows: {
            firstRowId: 1,
            window: [{ rowId: 3, kind: "assistantText", text: "Child tail" }],
          },
        },
        olderPages: {
          3: {
            rows: [{ rowId: 1, kind: "userInput", text: "Child older prompt" }],
            atRevision: 1,
            atLogEpoch: "epoch-1",
            hasMore: false,
          },
        },
      },
    });

    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.subsession"],
      launch: desktopLaunch(),
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-parent",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushAsync();
    events.length = 0;

    fake.emitNotification(
      completeFrame("conversation/zcode-parent", "sub-parent", "online", 1, 2, {
        kind: "deltas",
        deltas: [
          {
            op: "state.updated",
            patch: {
              subagents: {
                revision: 1,
                childSessionIds: ["z-child-corrupt"],
                running: [
                  {
                    childSessionId: "z-child-corrupt",
                    toolCallId: "tc-corrupt",
                    subagentType: "Explore",
                    title: "Corrupt child",
                    status: "running",
                  },
                ],
                ended: [],
              },
            },
          },
        ],
      }),
    );
    await flushAsync();

    // The child subscribed and is loading its older history; ZCode's next frame is corrupt.
    fake.emitNotification(
      completeFrame("conversation/z-child-corrupt", "sub-child-corrupt", "online", 4, 5, {
        kind: "deltbs",
        deltas: [],
      }),
    );
    olderHistory.resolve();
    await flushAsync();

    expect(events).toEqual([
      {
        type: "session.opened",
        sessionId: "z-child-corrupt",
        parentSessionId: "paseo-parent",
        toolCallId: "tc-corrupt",
        title: "Explore",
        description: "Corrupt child",
        capabilities: ["session.subsession"],
        restoration: "parent",
        cwd: "/tmp/workspace",
      },
      {
        type: "timeline.item",
        sessionId: "z-child-corrupt",
        item: { id: "zcode-row-1", type: "user_message", text: "Child older prompt" },
      },
      {
        type: "timeline.item",
        sessionId: "z-child-corrupt",
        item: { id: "zcode-row-3", type: "assistant_message", text: "Child tail" },
      },
      {
        type: "session.notice",
        sessionId: "paseo-parent",
        notice: {
          id: "zcode-subsession-z-child-corrupt",
          severity: "warning",
          title: "Could not load ZCode subagent session",
          description:
            "ZCode conversation frame conversation/z-child-corrupt-5 (ordinal 5, online) does " +
            "not match the V4 conversation frame schema: " +
            "{\"payload\":[\"Invalid discriminator value. Expected 'snapshot' | 'deltas'\"]}",
        },
      },
    ]);
    const childUnsubscribes = () =>
      fake.calls.filter(
        (call) =>
          call.method === "v4/conversation/unsubscribe" &&
          JSON.stringify(call.params).includes("z-child-corrupt"),
      ).length;
    expect(childUnsubscribes()).toBe(1);

    // Paseo closing the failed child finds nothing left to release.
    events.length = 0;
    await connection.send({
      type: "session.close",
      requestId: "close-child",
      sessionId: "z-child-corrupt",
    });
    await flushAsync();
    expect(events.map((event) => event.type)).toEqual(["session.closed", "request.completed"]);
    expect(childUnsubscribes()).toBe(1);

    await connection.close();
  });

  it("ends the session of a live subagent once ZCode reports it ended, so ZCode can drop its publisher", async () => {
    const { fake, connection, events } = await openParentWithRunningChild();

    fake.emitNotification(childCompleted());
    await flushAsync();
    expect(events).toEqual([
      { type: "session.turn", sessionId: "z-child", turnId: "child-turn-1", state: "completed" },
    ]);
    expect(unsubscribes(fake.calls)).toEqual([]);

    events.length = 0;
    fake.emitNotification(parentReportsChildEnded());
    await flushAsync();
    expect(events).toEqual([{ type: "session.closed", sessionId: "z-child" }]);
    expect(unsubscribes(fake.calls)).toEqual([
      {
        topic: "conversation/z-child",
        connectionId: expect.any(String),
        subscriptionId: "sub-child",
      },
    ]);

    await connection.close();
  });

  it("ends the session of a live subagent whose last frame arrives after its parent reported it ended", async () => {
    const { fake, connection, events } = await openParentWithRunningChild();

    fake.emitNotification(parentReportsChildEnded());
    await flushAsync();
    expect(events).toEqual([]);

    fake.emitNotification(childCompleted());
    await flushAsync();
    expect(events).toEqual([
      { type: "session.turn", sessionId: "z-child", turnId: "child-turn-1", state: "completed" },
      { type: "session.closed", sessionId: "z-child" },
    ]);
    expect(unsubscribes(fake.calls)).toEqual([
      {
        topic: "conversation/z-child",
        connectionId: expect.any(String),
        subscriptionId: "sub-child",
      },
    ]);

    await connection.close();
  });
});

const runningChild = {
  childSessionId: "z-child",
  toolCallId: "tc-child",
  subagentType: "Explore",
  title: "Look around",
};

async function openParentWithRunningChild() {
  const fake = createSubsessionFakeTransport({
    "conversation/zcode-parent": {
      subscriptionId: "sub-parent",
      initialSnapshot: {
        protocolVersion: 1,
        sessionId: "zcode-parent",
        logEpoch: "epoch-1",
        seq: 1,
        revision: 1,
        control: { phase: "draft" },
        rows: { firstRowId: null, window: [] },
      },
    },
    "conversation/z-child": {
      subscriptionId: "sub-child",
      initialSnapshot: {
        protocolVersion: 1,
        sessionId: "z-child",
        logEpoch: "epoch-1",
        seq: 1,
        revision: 1,
        control: { phase: "running" },
        rows: {
          firstRowId: 1,
          window: [
            { rowId: 1, kind: "turnHeader", state: "running", sourceCommandId: "child-turn-1" },
          ],
        },
      },
    },
  });
  const provider = createZCodeProvider({
    createTransport: () => fake.transport,
    prepareTransport: async () => {},
    pinBuiltinConfig: keepBuiltinConfigInPlace,
    resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.subsession"],
    launch: desktopLaunch(),
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "paseo-parent",
    config: DEFAULT_SESSION_CONFIG,
    history: "skip",
  });
  await flushAsync();
  fake.emitNotification(
    completeFrame("conversation/zcode-parent", "sub-parent", "online", 1, 2, {
      kind: "deltas",
      deltas: [
        {
          op: "state.updated",
          patch: {
            subagents: {
              revision: 1,
              childSessionIds: ["z-child"],
              running: [{ ...runningChild, status: "running" }],
              ended: [],
            },
          },
        },
      ],
    }),
  );
  await flushAsync();
  events.length = 0;
  return { fake, connection, events };
}

function childCompleted() {
  return completeFrame("conversation/z-child", "sub-child", "online", 1, 2, {
    kind: "deltas",
    deltas: [{ op: "state.updated", patch: { control: { phase: "completedSuccess" } } }],
  });
}

function parentReportsChildEnded() {
  return completeFrame("conversation/zcode-parent", "sub-parent", "online", 2, 3, {
    kind: "deltas",
    deltas: [
      {
        op: "state.updated",
        patch: {
          subagents: {
            revision: 2,
            childSessionIds: ["z-child"],
            running: [],
            ended: [{ ...runningChild, status: "completed" }],
          },
        },
      },
    ],
  });
}

function unsubscribes(calls: ReadonlyArray<{ method: string; params: unknown }>): unknown[] {
  return calls
    .filter((call) => call.method === "v4/conversation/unsubscribe")
    .map((call) => call.params);
}
