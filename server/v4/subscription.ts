import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";
import { createV4FrameReader } from "./frame";

const subscribeResultSchema = z.object({
  ack: z.object({ subscriptionId: z.string().min(1) }),
});

const frameRouteSchema = z.object({
  topic: z.string(),
  subscriptionId: z.string(),
  deliveryKind: z.literal("initial"),
});

class InitialSnapshotTimeoutError extends Error {
  constructor() {
    super("ZCode did not send the initial V4 snapshot");
    this.name = "InitialSnapshotTimeoutError";
  }
}

export async function subscribeToSnapshot<T>(
  transport: ZCodeTransport,
  topic: string,
  connectionId: string,
  schema: z.ZodType<T>,
): Promise<{ subscriptionId: string; snapshot: T }> {
  const readFrame = createV4FrameReader();
  const snapshot = Promise.withResolvers<T>();
  const earlyFrames: Array<{ subscriptionId: string; params: unknown }> = [];
  let subscriptionId: string | undefined;

  function acceptFrame(params: unknown): void {
    let frame: unknown;
    try {
      const read = readFrame(params);
      if (read.status === "pending") {
        return;
      }
      frame = read.frame;
    } catch (error) {
      // Also called from a stdout listener, where a throw would take the process down.
      snapshot.reject(error);
      return;
    }
    const parsed = schema.safeParse(frame);
    if (!parsed.success) {
      snapshot.reject(parsed.error);
    } else {
      snapshot.resolve(parsed.data);
    }
  }

  const off = transport.onNotification(({ method, params }) => {
    if (method !== "v4/conversation/frame") {
      return;
    }
    const route = frameRouteSchema.safeParse(params);
    if (!route.success || route.data.topic !== topic) {
      return;
    }
    if (!subscriptionId) {
      // The ACK and initial frames may be decoded in the same stdout chunk.
      earlyFrames.push({ subscriptionId: route.data.subscriptionId, params });
    } else if (route.data.subscriptionId === subscriptionId) {
      acceptFrame(params);
    }
  });

  try {
    const { ack } = await transport.request(
      "v4/conversation/subscribe",
      { topic, connectionId, clientMode: "desktop-continuous" },
      { resultSchema: subscribeResultSchema, timeoutMs: 15_000 },
    );
    subscriptionId = ack.subscriptionId;
    const timeout = setTimeout(() => snapshot.reject(new InitialSnapshotTimeoutError()), 5_000);
    try {
      for (const frame of earlyFrames) {
        if (frame.subscriptionId === subscriptionId) {
          acceptFrame(frame.params);
        }
      }
      return { subscriptionId, snapshot: await snapshot.promise };
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    if (subscriptionId) {
      await unsubscribeV4(transport, topic, connectionId, subscriptionId);
    }
    throw error;
  } finally {
    off();
  }
}

export async function unsubscribeV4(
  transport: ZCodeTransport,
  topic: string,
  connectionId: string,
  subscriptionId: string,
): Promise<void> {
  await transport
    .request(
      "v4/conversation/unsubscribe",
      { topic, connectionId, subscriptionId },
      { timeoutMs: 5_000 },
    )
    .catch(() => {});
}
