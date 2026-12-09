import type { ProviderCatalog, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { DEFAULT_ZCODE_MODES } from "../catalog";
import { createZCodeProvider } from "../provider";
import {
  DEFAULT_SESSION_CONFIG,
  desktopLaunch,
  keepBuiltinConfigInPlace,
} from "../provider-fixtures";
import { completeFrame, createSubsessionFakeTransport, flushAsync } from "./subsessions-fixtures";
import type { V4SubagentDescriptor } from "../v4/subagents";
import { subagentTitle } from "./subsessions";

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

  it("emits terminal turn status, then ends the session, when a live child finishes before its snapshot arrives", async () => {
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
      { type: "session.closed", sessionId: "z-child-fast" },
    ]);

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
