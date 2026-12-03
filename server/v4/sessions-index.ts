import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";
import { subscribeToSnapshot, unsubscribeV4 } from "./subscription";

const sessionsIndexFrameSchema = z.object({
  payload: z.object({
    kind: z.literal("snapshot"),
    snapshot: z.object({
      protocolVersion: z.literal(1),
      workspaceId: z.string(),
      sessions: z.array(
        z.object({
          sessionId: z.string().min(1),
          title: z.string(),
          lastAssistantPreview: z.string().optional(),
          lastActivityAt: z.number().min(-8.64e15).max(8.64e15),
        }),
      ),
    }),
  }),
});

type SessionsIndexSnapshot = z.infer<typeof sessionsIndexFrameSchema>["payload"]["snapshot"];

export async function readSessionsIndex(
  transport: ZCodeTransport,
  cwd: string,
): Promise<SessionsIndexSnapshot["sessions"]> {
  const topic = `sessions-index/${cwd}`;
  const connectionId = randomUUID();
  const { subscriptionId, snapshot } = await subscribeToSnapshot(
    transport,
    topic,
    connectionId,
    sessionsIndexFrameSchema.refine(({ payload }) => payload.snapshot.workspaceId === cwd),
  );
  await unsubscribeV4(transport, topic, connectionId, subscriptionId);
  return snapshot.payload.snapshot.sessions;
}
