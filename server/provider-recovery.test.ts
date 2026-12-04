import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { DEFAULT_ZCODE_MODES } from "./catalog";
import { DEFAULT_ZCODE_COMMAND } from "./launch";
import { createZCodeProvider } from "./provider";
import {
  createFakeZCodeTransport,
  DEFAULT_SESSION_CONFIG,
  flushMicrotasks,
  keepBuiltinConfigInPlace,
} from "./provider-fixtures";
import type { ZCodeNotification } from "./transport/protocol";

function conversationFrame(
  topic: string,
  deliveryKind: "initial" | "online" | "recovery",
  ordinal: number,
  fromSeq: number,
  toSeq: number,
  payload: Record<string, unknown>,
): ZCodeNotification {
  return {
    method: "v4/conversation/frame",
    params: {
      wireVersion: 3,
      kind: "complete",
      deliveryKind,
      logicalFrameId: `f-${ordinal}`,
      logicalFrameOrdinal: ordinal,
      topic,
      subscriptionId: "sub-1",
      frame: {
        topic,
        subscriptionId: "sub-1",
        fromSeq,
        toSeq,
        sentAt: 1_700_000_000_000,
        payload,
      },
    },
  };
}

function conversationSnapshot(
  seq: number,
  window: Array<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    sessionId: "zcode-sess-1",
    logEpoch: "epoch-1",
    seq,
    revision: seq,
    control: { phase: "completedSuccess" },
    rows: { window },
  };
}

describe("ZCode provider recovery", () => {
  it("fails the open when a frame buffered while opening is corrupt, and leaves the conversation free to open again", async () => {
    const topic = "conversation/zcode-sess-1";
    const frameNotification = (payload: Record<string, unknown>): ZCodeNotification => ({
      method: "v4/conversation/frame",
      params: {
        wireVersion: 3,
        kind: "complete",
        deliveryKind: "initial",
        logicalFrameId: "frame-1",
        logicalFrameOrdinal: 1,
        topic,
        subscriptionId: "sub-1",
        frame: {
          topic,
          subscriptionId: "sub-1",
          fromSeq: 0,
          toSeq: 1,
          sentAt: 1_700_000_000_000,
          payload,
        },
      },
    });
    const fake = createFakeZCodeTransport(frameNotification({ kind: "deltbs", deltas: [] }));
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();

    expect(events.map((event) => event.type)).toEqual([
      "session.opened",
      "session.config",
      "request.failed",
    ]);
    expect(events[2]).toEqual({
      type: "request.failed",
      requestId: "open-1",
      error: {
        message:
          "ZCode conversation frame frame-1 (ordinal 1, initial) does not match the V4 " +
          "conversation frame schema: " +
          "{\"payload\":[\"Invalid discriminator value. Expected 'snapshot' | 'deltas'\"]}",
      },
    });
    expect(fake.calls.map(({ method }) => method)).toEqual([
      "v4/command",
      "v4/conversation/subscribe",
      "v4/conversation/unsubscribe",
    ]);

    fake.setInitialFrame(
      frameNotification({
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "zcode-sess-1",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "draft" },
          rows: { window: [] },
        },
      }),
    );
    events.length = 0;
    await connection.send({
      type: "session.open",
      requestId: "open-2",
      sessionId: "paseo-2",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();

    expect(events.map((event) => event.type)).toEqual([
      "session.opened",
      "session.config",
      "session.ready",
      "request.completed",
    ]);
    await connection.close();
  });

  it("resynchronizes after a lost frame and continues without replaying rows Paseo already has", async () => {
    const topic = "conversation/zcode-sess-1";
    const user = { rowId: 1, kind: "userInput", text: "Hello", origin: "realUser" };
    const notice = {
      rowId: 2,
      kind: "timelineMarker",
      marker: { type: "modelChange", toProvider: "zai", toModel: "GLM-5.3-Flash" },
    };
    const fake = createFakeZCodeTransport(
      conversationFrame(topic, "initial", 1, 0, 1, {
        kind: "snapshot",
        snapshot: conversationSnapshot(1, [user]),
      }),
    );
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();
    events.length = 0;

    fake.emitNotification(
      conversationFrame(topic, "online", 2, 1, 2, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: notice }],
      }),
    );
    expect(events).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: {
          id: "zcode-row-2",
          type: "notification",
          level: "info",
          message: "Using zai/GLM-5.3-Flash",
        },
      },
    ]);
    events.length = 0;

    // Frame 3 never arrives, so the next frame does not continue the applied state.
    fake.setRecoveryFrame(
      conversationFrame(topic, "recovery", 5, 0, 5, {
        kind: "snapshot",
        snapshot: conversationSnapshot(5, [
          user,
          notice,
          { rowId: 3, kind: "assistantText", text: "Done" },
        ]),
      }),
    );
    fake.emitNotification(
      conversationFrame(topic, "online", 4, 4, 5, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: { rowId: 3, kind: "assistantText", text: "Done" } }],
      }),
    );
    expect(events).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: { id: "zcode-row-3", type: "assistant_message", text: "Done" },
      },
    ]);
    expect(fake.calls.at(-1)).toEqual({
      method: "v4/conversation/resync",
      params: {
        topic,
        connectionId: expect.stringMatching(/^paseo-conn-[0-9a-f-]{36}$/),
        subscriptionId: "sub-1",
        base: null,
        forceSnapshot: true,
      },
    });
    events.length = 0;

    fake.emitNotification(
      conversationFrame(topic, "online", 6, 5, 6, {
        kind: "deltas",
        deltas: [{ op: "row.delta", rowId: 3, path: "text", append: "!" }],
      }),
    );
    expect(events).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: { id: "zcode-row-3", type: "assistant_message", text: "Done!" },
      },
    ]);
    await connection.close();
  });

  it("sends the next prompt only after a session that gave up resynchronizing catches up", async () => {
    const topic = "conversation/zcode-sess-1";
    const user = { rowId: 1, kind: "userInput", text: "Hello", origin: "realUser" };
    const notice = {
      rowId: 2,
      kind: "timelineMarker",
      marker: { type: "modelChange", toProvider: "zai", toModel: "GLM-5.3-Flash" },
    };
    const answer = { rowId: 3, kind: "assistantText", text: "Missed answer" };
    // Passes the wire layer but not the conversation frame schema, like a frame whose bytes changed.
    const corrupt = { kind: "deltbs", deltas: [] };
    const fake = createFakeZCodeTransport(
      conversationFrame(topic, "initial", 1, 0, 1, {
        kind: "snapshot",
        snapshot: conversationSnapshot(1, [user]),
      }),
    );
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();
    fake.emitNotification(
      conversationFrame(topic, "online", 2, 1, 2, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: notice }],
      }),
    );
    events.length = 0;

    // Every resync answers with a corrupt snapshot, until the plugin gives up on them.
    fake.emitNotification(
      conversationFrame(topic, "online", 4, 4, 5, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: answer }],
      }),
    );
    fake.emitNotification(conversationFrame(topic, "recovery", 5, 0, 0, corrupt));
    fake.emitNotification(conversationFrame(topic, "recovery", 6, 0, 0, corrupt));
    fake.emitNotification(conversationFrame(topic, "recovery", 7, 0, 0, corrupt));
    expect(fake.calls.filter((call) => call.method === "v4/conversation/resync")).toHaveLength(3);
    expect(events.map((event) => event.type)).toEqual(["session.notice"]);
    events.length = 0;

    const callsBeforePrompt = fake.calls.length;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "m-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Continue" }] },
      },
    });
    await flushMicrotasks();
    // ZCode would run the prompt, but none of it would reach the timeline until it catches up.
    expect(fake.calls.slice(callsBeforePrompt).map((call) => call.method)).toEqual([
      "v4/conversation/resync",
    ]);
    expect(events).toEqual([]);

    fake.emitNotification(
      conversationFrame(topic, "recovery", 8, 0, 5, {
        kind: "snapshot",
        snapshot: conversationSnapshot(5, [user, notice, answer]),
      }),
    );
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: { id: "zcode-row-3", type: "assistant_message", text: "Missed answer" },
      },
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "m-2",
        result: { type: "turn", turnId: "m-2" },
      },
    ]);
    expect(fake.calls.slice(callsBeforePrompt)).toEqual([
      {
        method: "v4/conversation/resync",
        params: {
          topic,
          connectionId: expect.stringMatching(/^paseo-conn-[0-9a-f-]{36}$/),
          subscriptionId: "sub-1",
          base: null,
          forceSnapshot: true,
        },
      },
      {
        method: "v4/command",
        params: expect.objectContaining({
          type: "sendText",
          payload: expect.objectContaining({ text: "Continue" }),
        }),
      },
    ]);
    await connection.close();
  });

  it("keeps a prompt from ZCode when the resync it asked for fails", async () => {
    const topic = "conversation/zcode-sess-1";
    const user = { rowId: 1, kind: "userInput", text: "Hello", origin: "realUser" };
    const notice = {
      rowId: 2,
      kind: "timelineMarker",
      marker: { type: "modelChange", toProvider: "zai", toModel: "GLM-5.3-Flash" },
    };
    const answer = { rowId: 3, kind: "assistantText", text: "Missed answer" };
    const corrupt = { kind: "deltbs", deltas: [] };
    const fake = createFakeZCodeTransport(
      conversationFrame(topic, "initial", 1, 0, 1, {
        kind: "snapshot",
        snapshot: conversationSnapshot(1, [user]),
      }),
    );
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();
    fake.emitNotification(
      conversationFrame(topic, "online", 2, 1, 2, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: notice }],
      }),
    );
    fake.emitNotification(
      conversationFrame(topic, "online", 4, 4, 5, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: answer }],
      }),
    );
    fake.emitNotification(conversationFrame(topic, "recovery", 5, 0, 0, corrupt));
    fake.emitNotification(conversationFrame(topic, "recovery", 6, 0, 0, corrupt));
    fake.emitNotification(conversationFrame(topic, "recovery", 7, 0, 0, corrupt));
    events.length = 0;

    const callsBeforePrompt = fake.calls.length;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "m-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Continue" }] },
      },
    });
    await flushMicrotasks();
    expect(fake.calls.slice(callsBeforePrompt).map((call) => call.method)).toEqual([
      "v4/conversation/resync",
    ]);

    fake.emitNotification(conversationFrame(topic, "recovery", 8, 0, 0, corrupt));
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "m-2",
        result: {
          type: "failed",
          error: {
            message:
              "The message was not sent because the ZCode conversation could not be " +
              "resynchronized: ZCode conversation frame f-8 (ordinal 8, recovery) does not match " +
              'the V4 conversation frame schema: {"payload":["Invalid discriminator value. ' +
              "Expected 'snapshot' | 'deltas'\"]}",
          },
        },
      },
    ]);
    expect(fake.calls.slice(callsBeforePrompt).map((call) => call.method)).toEqual([
      "v4/conversation/resync",
    ]);
    await connection.close();
  });
});
