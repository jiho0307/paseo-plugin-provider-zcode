import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import {
  createZCodeNativeProvider,
  DEFAULT_ZCODE_COMMAND,
  ProviderConnectionClosedError,
  UnsupportedProviderProtocolError,
  ZCODE_NATIVE_PROVIDER_ID,
} from "./provider";
import type { ZCodeNotification, ZCodeServerRequest } from "./transport/protocol";
import type { ZCodeTransport } from "./transport/stdio";

interface RecordedRpc {
  method: string;
  params: unknown;
}

function createFakeZCodeTransport() {
  const calls: RecordedRpc[] = [];
  const notificationListeners: Array<(notification: ZCodeNotification) => void> = [];
  let closed = false;

  const transport: ZCodeTransport = {
    async request(
      method: string,
      params?: unknown,
      options?: { resultSchema?: { parse: (v: unknown) => unknown } },
    ) {
      calls.push({ method, params });
      let result: unknown = {};
      if (method === "v4/command") {
        const type =
          typeof params === "object" && params !== null && "type" in params
            ? (params as { type?: unknown }).type
            : undefined;
        if (type === "createSession") {
          result = {
            status: "accepted",
            commandId: "cmd-1",
            result: { type: "createSession", sessionId: "zcode-sess-1" },
          };
        } else {
          result = { status: "accepted", commandId: "cmd-next" };
        }
      } else if (method === "v4/conversation/subscribe") {
        result = {
          ack: {
            subscriptionId: "sub-1",
            mode: "snapshot",
            logEpoch: "epoch-1",
          },
        };
      }
      return options?.resultSchema ? options.resultSchema.parse(result) : result;
    },
    notify() {},
    respond() {},
    respondError() {},
    onNotification(listener) {
      notificationListeners.push(listener);
      return () => {
        const idx = notificationListeners.indexOf(listener);
        if (idx >= 0) {
          notificationListeners.splice(idx, 1);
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
    async close() {
      closed = true;
    },
  };

  function emitNotification(notification: ZCodeNotification): void {
    for (const listener of Array.from(notificationListeners)) {
      listener(notification);
    }
  }

  return {
    transport,
    calls,
    emitNotification,
    isClosed: () => closed,
  };
}

const DEFAULT_SESSION_CONFIG: ProviderSessionConfig = {
  cwd: "/tmp/workspace",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("createZCodeNativeProvider", () => {
  it("registers zcode-native metadata and default app-server command", () => {
    const provider = createZCodeNativeProvider();

    expect(provider.id).toBe(ZCODE_NATIVE_PROVIDER_ID);
    expect(provider.label).toBe("ZCode Native");
    expect(provider.icon).toBe("icon.svg");
    expect(provider.command).toEqual(DEFAULT_ZCODE_COMMAND);
  });

  it("rejects connect when protocol version 1 is not offered", async () => {
    const provider = createZCodeNativeProvider();

    await expect(
      provider.connect({
        versions: [2],
        capabilities: ["prompt.message"],
        launch: {
          command: DEFAULT_ZCODE_COMMAND[0],
          args: DEFAULT_ZCODE_COMMAND.slice(1),
          env: {},
        },
      }),
    ).rejects.toThrow(UnsupportedProviderProtocolError);
  });

  it("opens a fresh V4 session, streams deltas, handles interrupt, and closes cleanly", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeNativeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
    });

    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
      launch: {
        command: DEFAULT_ZCODE_COMMAND[0],
        args: DEFAULT_ZCODE_COMMAND.slice(1),
        env: {},
      },
    });

    const events: ProviderEvent[] = [];
    connection.onEvent((event) => {
      events.push(event);
    });

    await connection.send({
      type: "session.open",
      requestId: "req-open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "session.opened",
        requestId: "req-open",
        sessionId: "paseo-1",
        capabilities: ["prompt.message", "session.persistence"],
        restoration: "core",
        persistence: {
          version: 1,
          data: { zcodeSessionId: "zcode-sess-1", workspacePath: "/tmp/workspace" },
        },
        cwd: "/tmp/workspace",
      },
      {
        type: "session.ready",
        requestId: "req-open",
        sessionId: "paseo-1",
      },
      {
        type: "request.completed",
        requestId: "req-open",
      },
    ]);

    events.length = 0;

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "msg-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "text", text: "Hello!" }],
        },
      },
    });
    await flushMicrotasks();

    fake.emitNotification({
      method: "v4/conversation/frame",
      params: {
        wireVersion: 3,
        kind: "complete",
        deliveryKind: "initial",
        logicalFrameId: "f-1",
        logicalFrameOrdinal: 1,
        topic: "conversation/zcode-sess-1",
        subscriptionId: "sub-1",
        frame: {
          topic: "conversation/zcode-sess-1",
          subscriptionId: "sub-1",
          fromSeq: 0,
          toSeq: 1,
          sentAt: 1_700_000_000_000,
          payload: {
            kind: "snapshot",
            snapshot: {
              protocolVersion: 1,
              sessionId: "zcode-sess-1",
              logEpoch: "epoch-1",
              seq: 1,
              revision: 1,
              control: { phase: "running" },
              pendingInteractions: [],
              rows: {
                window: [{ rowId: 1, kind: "assistantText", text: "Hi!", state: "streaming" }],
              },
            },
          },
        },
      },
    });

    expect(events).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "msg-1",
        result: { type: "turn", turnId: "msg-1" },
      },
      {
        type: "session.turn",
        sessionId: "paseo-1",
        turnId: "zcode-turn-1",
        state: "started",
      },
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: { id: "zcode-row-1", type: "assistant_message", text: "Hi!" },
      },
    ]);

    events.length = 0;
    await connection.send({
      type: "session.interrupt",
      requestId: "req-stop",
      sessionId: "paseo-1",
    });
    await flushMicrotasks();

    expect(events).toEqual([{ type: "request.completed", requestId: "req-stop" }]);
    expect(fake.calls.some((call) => call.method === "v4/command")).toBe(true);

    events.length = 0;
    await connection.send({
      type: "session.close",
      requestId: "req-close",
      sessionId: "paseo-1",
    });
    await flushMicrotasks();

    expect(events).toEqual([
      { type: "session.closed", sessionId: "paseo-1" },
      { type: "request.completed", requestId: "req-close" },
    ]);

    await connection.close();
    expect(fake.isClosed()).toBe(true);

    await expect(
      connection.send({
        type: "session.close",
        requestId: "req-after-close",
        sessionId: "paseo-1",
      }),
    ).rejects.toThrow(ProviderConnectionClosedError);
  });

  it("resumes an existing ZCode session from persistence without calling createSession", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeNativeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
    });

    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
      launch: {
        command: DEFAULT_ZCODE_COMMAND[0],
        args: DEFAULT_ZCODE_COMMAND.slice(1),
        env: {},
      },
    });

    await connection.send({
      type: "session.open",
      requestId: "req-resume",
      sessionId: "paseo-resumed",
      config: DEFAULT_SESSION_CONFIG,
      persistence: {
        version: 1,
        data: { zcodeSessionId: "zcode-existing-99", workspacePath: "/tmp/workspace" },
      },
      history: "replay",
    });
    await flushMicrotasks();

    expect(fake.calls.map((call) => call.method)).toEqual(["v4/conversation/subscribe"]);
    expect(fake.calls[0]?.params).toMatchObject({
      topic: "conversation/zcode-existing-99",
      clientMode: "desktop-continuous",
    });

    await connection.close();
  });

  it("responds to catalog requests with ZCode modes and models", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeNativeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({
        models: [{ id: "glm-5", label: "glm-5", isDefault: true }],
        modes: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
        ],
        defaultModel: "glm-5",
        defaultMode: "build",
      }),
    });

    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
      launch: {
        command: DEFAULT_ZCODE_COMMAND[0],
        args: DEFAULT_ZCODE_COMMAND.slice(1),
        env: {},
      },
    });

    const events: ProviderEvent[] = [];
    connection.onEvent((event) => {
      events.push(event);
    });

    await connection.send({ type: "catalog", requestId: "req-cat" });
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "catalog",
        requestId: "req-cat",
        catalog: {
          models: [{ id: "glm-5", label: "glm-5", isDefault: true }],
          modes: [
            { id: "build", label: "Build" },
            { id: "plan", label: "Plan" },
          ],
          defaultModel: "glm-5",
          defaultMode: "build",
        },
      },
      { type: "request.completed", requestId: "req-cat" },
    ]);

    await connection.close();
  });
});
