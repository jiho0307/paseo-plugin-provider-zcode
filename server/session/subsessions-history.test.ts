import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { DEFAULT_ZCODE_MODES } from "../catalog";
import { createZCodeProvider } from "../provider";
import {
  DEFAULT_SESSION_CONFIG,
  desktopLaunch,
  keepBuiltinConfigInPlace,
} from "../provider-fixtures";
import { createSubsessionFakeTransport, flushAsync } from "./subsessions-fixtures";

describe("session.subsession support", () => {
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
