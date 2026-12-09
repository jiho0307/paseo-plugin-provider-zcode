import type {
  ProviderCatalog,
  ProviderEvent,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_ZCODE_MODES } from "../catalog";
import { createZCodeProvider } from "../provider";
import { desktopLaunch, keepBuiltinConfigInPlace } from "../provider-fixtures";
import type { ZCodeNotification, ZCodeServerRequest } from "../transport/protocol";
import type { ZCodeTransport } from "../transport/stdio";
import type { V4SubagentDescriptor } from "../v4/subagents";
import { subagentTitle } from "./subsessions";

const DEFAULT_SESSION_CONFIG: ProviderSessionConfig = {
  cwd: "/tmp/workspace",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

const topicParamsSchema = z.object({ topic: z.string() });
const rowsRangeParamsSchema = z.object({ sessionId: z.string(), beforeRowId: z.number() });

function completeFrame(
  topic: string,
  subscriptionId: string,
  deliveryKind: "initial" | "online",
  fromSeq: number,
  toSeq: number,
  payload: unknown,
): ZCodeNotification {
  return {
    method: "v4/conversation/frame",
    params: {
      wireVersion: 3,
      kind: "complete",
      deliveryKind,
      logicalFrameId: `${topic}-${toSeq}`,
      logicalFrameOrdinal: toSeq,
      topic,
      subscriptionId,
      frame: {
        topic,
        subscriptionId,
        fromSeq,
        toSeq,
        sentAt: 1_700_000_000_000,
        payload,
      },
    },
  };
}

interface TopicFixture {
  subscriptionId: string;
  initialSnapshot?: Record<string, unknown>;
  subscribeError?: Error;
  deferSubscribe?: Promise<void>;
  deferUnsubscribe?: Promise<void>;
  deferOlderHistory?: Promise<void>;
  olderPages?: Record<
    number,
    { rows: unknown[]; atRevision: number; atLogEpoch: string; hasMore: boolean }
  >;
}

function createSubsessionFakeTransport(topics: Record<string, TopicFixture>) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const notificationListeners: Array<(notification: ZCodeNotification) => void> = [];

  function emitNotification(notification: ZCodeNotification): void {
    for (const listener of Array.from(notificationListeners)) {
      listener(notification);
    }
  }

  const transport: ZCodeTransport = {
    async request(
      method: string,
      params?: unknown,
      options?: { resultSchema?: { parse: (value: unknown) => unknown } },
    ) {
      calls.push({ method, params });
      let result: unknown = {};
      if (method === "v4/command") {
        result = { status: "accepted", commandId: "cmd-next" };
      } else if (method === "session/create") {
        result = { session: { sessionId: "zcode-parent" } };
      } else if (method === "session/resume") {
        const { sessionId } = z.object({ sessionId: z.string() }).parse(params);
        result = { session: { sessionId } };
      } else if (method === "v4/conversation/subscribe") {
        const { topic } = topicParamsSchema.parse(params);
        const fixture = topics[topic];
        if (!fixture) {
          throw new Error(`Unexpected subscribe topic: ${topic}`);
        }
        if (fixture.deferSubscribe) {
          await fixture.deferSubscribe;
        }
        if (fixture.subscribeError) {
          throw fixture.subscribeError;
        }
        if (fixture.initialSnapshot) {
          emitNotification(
            completeFrame(topic, fixture.subscriptionId, "initial", 0, 1, {
              kind: "snapshot",
              snapshot: fixture.initialSnapshot,
            }),
          );
        }
        result = {
          ack: {
            subscriptionId: fixture.subscriptionId,
            mode: "snapshot",
            logEpoch: "epoch-1",
          },
        };
      } else if (method === "v4/conversation/unsubscribe") {
        const { topic } = topicParamsSchema.parse(params);
        await topics[topic]?.deferUnsubscribe;
      } else if (method === "v4/conversation/rowsRange") {
        const { sessionId, beforeRowId } = rowsRangeParamsSchema.parse(params);
        const fixture = topics[`conversation/${sessionId}`];
        if (fixture?.deferOlderHistory) {
          await fixture.deferOlderHistory;
        }
        const page = fixture?.olderPages?.[beforeRowId];
        if (!page) {
          throw new Error(`Unexpected rowsRange ${sessionId} before ${beforeRowId}`);
        }
        result = page;
      } else if (method === "workspace/readPresentation") {
        result = { slashCommands: [] };
      }
      return options?.resultSchema ? options.resultSchema.parse(result) : result;
    },
    notify() {},
    respond() {},
    respondError() {},
    onNotification(listener) {
      notificationListeners.push(listener);
      return () => {
        const index = notificationListeners.indexOf(listener);
        if (index >= 0) {
          notificationListeners.splice(index, 1);
        }
      };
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

  return { transport, calls, emitNotification };
}

async function flushAsync(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("session.subsession support", () => {
  it("negotiates session.subsession and streams live subagent timelines while filtering non-subagent events", async () => {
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
      "conversation/z-child-1": {
        subscriptionId: "sub-child-1",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "z-child-1",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          usage: {
            contextWindow: { usedTokens: 100, maxTokens: 1000 },
            cumulative: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 },
          },
          rows: {
            firstRowId: 1,
            window: [
              { rowId: 1, kind: "turnHeader", state: "running", sourceCommandId: "child-turn-1" },
              { rowId: 2, kind: "userInput", text: "Inspect repo" },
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
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: desktopLaunch(),
    });
    expect(connection.capabilities).toContain("session.subsession");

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
            op: "row.appended",
            row: {
              rowId: 1,
              kind: "toolCall",
              toolCallId: "tc-agent-1",
              toolName: "Agent",
              status: "running",
              input: { subagent_type: "Explore", description: "Inspect directory" },
            },
          },
          {
            op: "row.appended",
            row: {
              rowId: 2,
              kind: "subagent",
              parentToolCallId: "tc-agent-1",
              subagentType: "Explore",
              status: "running",
              summaryText: "Inspect directory",
              childSessionId: "z-child-1",
            },
          },
          {
            op: "state.updated",
            patch: {
              subagents: {
                revision: 1,
                childSessionIds: ["z-child-1"],
                running: [
                  {
                    childSessionId: "z-child-1",
                    toolCallId: "tc-agent-1",
                    subagentType: "Explore",
                    title: "Inspect directory",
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

    fake.emitNotification(
      completeFrame("conversation/z-child-1", "sub-child-1", "online", 1, 2, {
        kind: "deltas",
        deltas: [
          {
            op: "row.appended",
            row: { rowId: 3, kind: "assistantText", text: "Directory is empty" },
          },
          { op: "state.updated", patch: { control: { phase: "completedSuccess" } } },
        ],
      }),
    );
    await flushAsync();

    const childEvents = events.filter(
      (event) => "sessionId" in event && event.sessionId === "z-child-1",
    );
    expect(childEvents).toEqual([
      {
        type: "session.opened",
        sessionId: "z-child-1",
        parentSessionId: "paseo-parent",
        toolCallId: "tc-agent-1",
        title: "Explore",
        description: "Inspect directory",
        capabilities: ["session.subsession"],
        restoration: "parent",
        cwd: "/tmp/workspace",
      },
      {
        type: "session.turn",
        sessionId: "z-child-1",
        turnId: "child-turn-1",
        state: "started",
      },
      {
        type: "timeline.item",
        sessionId: "z-child-1",
        item: { id: "zcode-row-2", type: "user_message", text: "Inspect repo" },
      },
      {
        type: "timeline.item",
        sessionId: "z-child-1",
        item: { id: "zcode-row-3", type: "assistant_message", text: "Directory is empty" },
      },
      {
        type: "session.turn",
        sessionId: "z-child-1",
        turnId: "child-turn-1",
        state: "completed",
      },
    ]);

    // Closing the parent unsubscribes and closes the child before the parent.
    events.length = 0;
    await connection.send({
      type: "session.close",
      requestId: "close-1",
      sessionId: "paseo-parent",
    });
    await flushAsync();

    expect(events).toEqual([
      { type: "session.closed", sessionId: "z-child-1" },
      { type: "session.closed", sessionId: "paseo-parent" },
      { type: "request.completed", requestId: "close-1" },
    ]);
    expect(
      fake.calls
        .filter((call) => call.method === "v4/conversation/unsubscribe")
        .map((c) => c.params),
    ).toEqual([
      expect.objectContaining({ topic: "conversation/z-child-1", subscriptionId: "sub-child-1" }),
      expect.objectContaining({
        topic: "conversation/zcode-parent",
        subscriptionId: "sub-parent",
      }),
    ]);

    await connection.close();
  });

  it("names what a subagent runs with in its title, next to its type", async () => {
    // Paseo shows the title of a provider subagent as the second line of the row of the subagent.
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
      "conversation/z-child-1": {
        subscriptionId: "sub-child-1",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "z-child-1",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          // The first frame of a subagent names the model and the thinking level it runs with.
          config: { mode: "build", model: "GLM-5.3-Flash", thought: "low" },
          rows: { firstRowId: null, window: [] },
        },
      },
    });
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({
        models: [
          {
            id: "GLM-5.3-Flash",
            label: "GLM-5.3-Flash",
            thinkingOptions: [{ id: "low", label: "Low" }],
          },
        ],
        modes: DEFAULT_ZCODE_MODES,
      }),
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
      config: { ...DEFAULT_SESSION_CONFIG, mode: "yolo" },
      history: "replay",
    });
    await flushAsync();
    events.length = 0;

    fake.emitNotification(
      completeFrame("conversation/zcode-parent", "sub-parent", "online", 1, 2, {
        kind: "deltas",
        deltas: [
          {
            op: "row.appended",
            row: {
              rowId: 1,
              kind: "toolCall",
              toolCallId: "tc-agent-1",
              toolName: "Agent",
              status: "running",
              input: { subagent_type: "Explore", description: "Inspect directory" },
            },
          },
          {
            op: "row.appended",
            row: {
              rowId: 2,
              kind: "subagent",
              parentToolCallId: "tc-agent-1",
              subagentType: "Explore",
              status: "running",
              summaryText: "Inspect directory",
              childSessionId: "z-child-1",
            },
          },
        ],
      }),
    );
    await flushAsync();

    expect(events.filter((event) => event.type === "session.opened")).toEqual([
      {
        type: "session.opened",
        sessionId: "z-child-1",
        parentSessionId: "paseo-parent",
        toolCallId: "tc-agent-1",
        title: "Explore \u00B7 GLM-5.3-Flash \u00B7 Low",
        description: "Inspect directory",
        capabilities: ["session.subsession"],
        restoration: "parent",
        cwd: "/tmp/workspace",
      },
    ]);

    await connection.close();
  });

  it("does not subscribe to child sessions when session.subsession is not negotiated", async () => {
    const fake = createSubsessionFakeTransport({
      "conversation/zcode-parent": {
        subscriptionId: "sub-parent",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "zcode-parent",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          subagents: {
            revision: 1,
            childSessionIds: ["z-child-1"],
            running: [
              {
                childSessionId: "z-child-1",
                toolCallId: "tc-1",
                subagentType: "Explore",
                title: "Search",
                status: "running",
              },
            ],
            ended: [],
          },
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
      capabilities: ["prompt.message", "session.persistence"],
      launch: desktopLaunch(),
    });
    expect(connection.capabilities).not.toContain("session.subsession");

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

    expect(
      fake.calls.filter((call) => call.method === "v4/conversation/subscribe").map((c) => c.params),
    ).toEqual([expect.objectContaining({ topic: "conversation/zcode-parent" })]);
    expect(events.filter((e) => e.type === "session.opened").map((e) => e.sessionId)).toEqual([
      "paseo-parent",
    ]);

    await connection.close();
  });

  it("emits terminal turn status when a live child finishes before its snapshot arrives", async () => {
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
      "conversation/z-child-fast": {
        subscriptionId: "sub-child-fast",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "z-child-fast",
          logEpoch: "epoch-1",
          seq: 3,
          revision: 2,
          control: {
            phase: "error",
            lastError: { code: "tool_error", message: "Permission denied" },
          },
          rows: {
            firstRowId: 1,
            window: [{ rowId: 1, kind: "assistantText", text: "Tried to read file" }],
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
                childSessionIds: ["z-child-fast"],
                running: [],
                ended: [
                  {
                    childSessionId: "z-child-fast",
                    toolCallId: "tc-fast",
                    subagentType: "Explore",
                    title: "Quick check",
                    status: "failed",
                  },
                ],
              },
            },
          },
        ],
      }),
    );
    await flushAsync();

    const childEvents = events.filter(
      (event) => "sessionId" in event && event.sessionId === "z-child-fast",
    );
    expect(childEvents).toEqual([
      {
        type: "session.opened",
        sessionId: "z-child-fast",
        parentSessionId: "paseo-parent",
        toolCallId: "tc-fast",
        title: "Explore",
        description: "Quick check",
        capabilities: ["session.subsession"],
        restoration: "parent",
        cwd: "/tmp/workspace",
      },
      {
        type: "timeline.item",
        sessionId: "z-child-fast",
        item: { id: "zcode-row-1", type: "assistant_message", text: "Tried to read file" },
      },
      {
        type: "timeline.item",
        sessionId: "z-child-fast",
        item: { id: "zcode-error-3", type: "error", message: "Permission denied" },
      },
      {
        type: "session.turn",
        sessionId: "z-child-fast",
        turnId: "zcode-subsession-final-z-child-fast",
        state: "failed",
        error: { message: "Permission denied" },
      },
    ]);

    await connection.close();
  });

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

  it("hydrates historical children and nested grandchildren before parent session.ready on history replay and unsubscribes ended children", async () => {
    const fake = createSubsessionFakeTransport({
      "conversation/zcode-parent": {
        subscriptionId: "sub-parent",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "zcode-parent",
          logEpoch: "epoch-1",
          seq: 5,
          revision: 2,
          control: { phase: "completedSuccess" },
          subagents: {
            revision: 1,
            childSessionIds: ["z-child-1"],
            running: [],
            ended: [
              {
                childSessionId: "z-child-1",
                toolCallId: "tc-child-1",
                subagentType: "Explore",
                title: "Explore root",
                status: "success",
              },
            ],
          },
          rows: { firstRowId: 1, window: [{ rowId: 1, kind: "userInput", text: "Hi" }] },
        },
      },
      "conversation/z-child-1": {
        subscriptionId: "sub-child-1",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "z-child-1",
          logEpoch: "epoch-1",
          seq: 4,
          revision: 1,
          control: { phase: "completedSuccess" },
          subagents: {
            revision: 1,
            childSessionIds: ["z-grandchild-1"],
            running: [],
            ended: [
              {
                childSessionId: "z-grandchild-1",
                toolCallId: "tc-grand-1",
                subagentType: "Search",
                title: "Nested search",
                status: "cancelled",
              },
            ],
          },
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
      "conversation/z-grandchild-1": {
        subscriptionId: "sub-grandchild-1",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "z-grandchild-1",
          logEpoch: "epoch-1",
          seq: 2,
          revision: 1,
          control: { phase: "completedInterrupted" },
          rows: {
            firstRowId: 1,
            window: [{ rowId: 1, kind: "assistantText", text: "Grandchild output" }],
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
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: desktopLaunch(),
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.open",
      requestId: "open-replay",
      sessionId: "paseo-parent",
      config: DEFAULT_SESSION_CONFIG,
      persistence: { version: 1, data: { zcodeSessionId: "zcode-parent" } },
      history: "replay",
    });
    await flushAsync();

    const readyIndex = events.findIndex(
      (event) => event.type === "session.ready" && event.sessionId === "paseo-parent",
    );
    expect(readyIndex).toBeGreaterThan(0);

    const descendantEvents = events
      .slice(0, readyIndex)
      .filter(
        (event) =>
          "sessionId" in event &&
          (event.sessionId === "z-child-1" || event.sessionId === "z-grandchild-1"),
      );

    expect(descendantEvents).toEqual([
      {
        type: "session.opened",
        sessionId: "z-child-1",
        parentSessionId: "paseo-parent",
        toolCallId: "tc-child-1",
        title: "Explore",
        description: "Explore root",
        capabilities: ["session.subsession"],
        restoration: "parent",
        cwd: "/tmp/workspace",
      },
      {
        type: "timeline.item",
        sessionId: "z-child-1",
        item: { id: "zcode-row-1", type: "user_message", text: "Child older prompt" },
      },
      {
        type: "timeline.item",
        sessionId: "z-child-1",
        item: { id: "zcode-row-3", type: "assistant_message", text: "Child tail" },
      },
      {
        type: "session.opened",
        sessionId: "z-grandchild-1",
        parentSessionId: "z-child-1",
        toolCallId: "tc-grand-1",
        title: "Search",
        description: "Nested search",
        capabilities: ["session.subsession"],
        restoration: "parent",
        cwd: "/tmp/workspace",
      },
      {
        type: "timeline.item",
        sessionId: "z-grandchild-1",
        item: { id: "zcode-row-1", type: "assistant_message", text: "Grandchild output" },
      },
      {
        type: "session.turn",
        sessionId: "z-grandchild-1",
        turnId: "zcode-subsession-final-z-grandchild-1",
        state: "canceled",
      },
      {
        type: "session.closed",
        sessionId: "z-grandchild-1",
      },
      {
        type: "session.turn",
        sessionId: "z-child-1",
        turnId: "zcode-subsession-final-z-child-1",
        state: "completed",
      },
      {
        type: "session.closed",
        sessionId: "z-child-1",
      },
    ]);

    // Ended historical children are unsubscribed immediately after replay.
    expect(
      fake.calls
        .filter((call) => call.method === "v4/conversation/unsubscribe")
        .map((c) => c.params),
    ).toEqual([
      expect.objectContaining({
        topic: "conversation/z-grandchild-1",
        subscriptionId: "sub-grandchild-1",
      }),
      expect.objectContaining({ topic: "conversation/z-child-1", subscriptionId: "sub-child-1" }),
    ]);

    await connection.close();
  });

  it("skips ended historical children on history skip while attaching running children", async () => {
    const fake = createSubsessionFakeTransport({
      "conversation/zcode-parent": {
        subscriptionId: "sub-parent",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "zcode-parent",
          logEpoch: "epoch-1",
          seq: 2,
          revision: 1,
          control: { phase: "running" },
          subagents: {
            revision: 1,
            childSessionIds: ["z-child-old", "z-child-running"],
            running: [
              {
                childSessionId: "z-child-running",
                toolCallId: "tc-running",
                subagentType: "Explore",
                title: "Active work",
                status: "running",
              },
            ],
            ended: [
              {
                childSessionId: "z-child-old",
                toolCallId: "tc-old",
                subagentType: "Explore",
                title: "Old work",
                status: "success",
              },
            ],
          },
          rows: { firstRowId: null, window: [] },
        },
      },
      "conversation/z-child-running": {
        subscriptionId: "sub-child-running",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "z-child-running",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          rows: {
            firstRowId: 1,
            window: [{ rowId: 1, kind: "assistantText", text: "Working..." }],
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
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: desktopLaunch(),
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.open",
      requestId: "open-skip",
      sessionId: "paseo-parent",
      config: DEFAULT_SESSION_CONFIG,
      persistence: { version: 1, data: { zcodeSessionId: "zcode-parent" } },
      history: "skip",
    });
    await flushAsync();

    expect(
      fake.calls.filter((call) => call.method === "v4/conversation/subscribe").map((c) => c.params),
    ).toEqual([
      expect.objectContaining({ topic: "conversation/zcode-parent" }),
      expect.objectContaining({ topic: "conversation/z-child-running" }),
    ]);
    expect(events.filter((e) => e.type === "session.opened").map((e) => e.sessionId)).toEqual([
      "paseo-parent",
      "z-child-running",
    ]);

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

  it("keeps a parked running background subagent subscribed during history replay", async () => {
    const fake = createSubsessionFakeTransport({
      "conversation/zcode-parent": {
        subscriptionId: "sub-parent",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "zcode-parent",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          subagents: [
            {
              childSessionId: "z-child-parked",
              toolCallId: "tc-parked",
              title: "Explore",
              description: "Waiting on shell",
              status: "running",
            },
          ],
          rows: { firstRowId: null, window: [] },
        },
      },
      "conversation/z-child-parked": {
        subscriptionId: "sub-child-parked",
        initialSnapshot: {
          protocolVersion: 1,
          sessionId: "z-child-parked",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: {
            phase: "completedSuccess",
            activeWorks: [{ id: "work-1", kind: "shell" }],
          },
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
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: desktopLaunch(),
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.open",
      requestId: "open-replay",
      sessionId: "paseo-parent",
      config: DEFAULT_SESSION_CONFIG,
      persistence: { version: 1, data: { zcodeSessionId: "zcode-parent" } },
      history: "replay",
    });
    await flushAsync();

    expect(
      events.some(
        (event) => event.type === "session.closed" && event.sessionId === "z-child-parked",
      ),
    ).toBe(false);
    expect(
      fake.calls.filter(
        (call) =>
          call.method === "v4/conversation/unsubscribe" &&
          JSON.stringify(call.params).includes("z-child-parked"),
      ),
    ).toEqual([]);

    await connection.close();
  });
});

describe("the title of a subagent", () => {
  const CATALOG: ProviderCatalog = {
    models: [
      {
        id: "GLM-5.3-Flash",
        label: "GLM-5.3-Flash",
        thinkingOptions: [{ id: "low", label: "Low" }],
      },
    ],
    modes: DEFAULT_ZCODE_MODES,
  };
  const EXPLORE: V4SubagentDescriptor = {
    childSessionId: "z-child-1",
    title: "Explore",
    status: "running",
  };

  it("leaves out the model and the thinking level ZCode named none of", () => {
    // ZCode names both as empty strings until a subagent runs with one.
    expect(subagentTitle(EXPLORE, { model: "", thought: "" }, CATALOG)).toBe("Explore");
    expect(subagentTitle(EXPLORE, undefined, CATALOG)).toBe("Explore");
  });

  it("names as ZCode did what the catalogue has no label for", () => {
    const reviewer: V4SubagentDescriptor = {
      childSessionId: "z-child-2",
      title: "Reviewer",
      status: "running",
    };
    expect(subagentTitle(reviewer, { model: "glm-x", thought: "ultra" }, CATALOG)).toBe(
      "Reviewer \u00B7 glm-x \u00B7 ultra",
    );
  });
});
