import { z } from "zod";
import type { ZCodeNotification, ZCodeServerRequest } from "../transport/protocol";
import type { ZCodeTransport } from "../transport/stdio";

const topicParamsSchema = z.object({ topic: z.string() });
const rowsRangeParamsSchema = z.object({ sessionId: z.string(), beforeRowId: z.number() });

export function completeFrame(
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

export function createSubsessionFakeTransport(topics: Record<string, TopicFixture>) {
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
      } else if (method === "v4/conversation/resync") {
        const { topic } = topicParamsSchema.parse(params);
        result = {
          ack: {
            subscriptionId: topics[topic]?.subscriptionId,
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

export async function flushAsync(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
