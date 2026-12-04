import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { ZCodeFrameError } from "../v4/frame";
import type { V4ProjectionFrame } from "../v4/projection";
import type { ZCodeTransport } from "../transport/stdio";
import { findRootSessionId, type ActiveSession } from "./state";

/** Resyncs ZCode may be asked for without delivering a recovery snapshot in between. */
export const MAX_RESYNC_ATTEMPTS = 3;

const RESYNC_TIMEOUT_MS = 15_000;

const resyncResultSchema = z.object({
  ack: z.object({
    subscriptionId: z.string().min(1),
    mode: z.enum(["snapshot", "resume"]),
    logEpoch: z.string().min(1),
  }),
});

export interface FrameRecovery {
  /** Resyncs issued since the last recovery snapshot was applied. */
  attempts: number;
  /** A resync was sent and its recovery snapshot has not been applied yet. */
  resyncing: boolean;
  /** Resyncing was given up. The projection is stale, so the subscription's frames are dropped. */
  failed: boolean;
}

export function createFrameRecovery(): FrameRecovery {
  return { attempts: 0, resyncing: false, failed: false };
}

export interface FrameRecoveryContext {
  transport: ZCodeTransport;
  connectionId: string;
  sessions: ReadonlyMap<string, ActiveSession>;
  /** Whether the session is still the one subscribed to its topic. */
  isLive(session: ActiveSession): boolean;
  emit(event: ProviderEvent): void;
  warn(message: string): void;
}

/**
 * Applies one wire frame of a live session. A frame that was lost or arrived corrupt is not
 * applied; ZCode never resends a frame, so the subscription is resynchronized instead and
 * the recovery snapshot replaces whatever was missed.
 */
export function applySessionFrame(
  session: ActiveSession,
  rawFrame: unknown,
  context: FrameRecoveryContext,
): ProviderEvent[] {
  if (session.frameRecovery.failed) {
    return [];
  }

  let read: V4ProjectionFrame;
  try {
    read = session.projection.readWireFrame(rawFrame);
  } catch (error) {
    return lostFrame(session, error, context);
  }
  if (read.status === "pending") {
    return [];
  }
  // ZCode keeps sending deltas while the resync is in flight. Its snapshot will carry them,
  // so applying them now could only fail. A snapshot is complete state and applies as it is.
  const waiting = session.frameRecovery.resyncing && read.deliveryKind !== "recovery";
  if (waiting && read.frame.payload.kind === "deltas") {
    return [];
  }
  try {
    const events = session.projection.applyLogicalFrame(read);
    if (read.deliveryKind === "recovery") {
      session.frameRecovery = createFrameRecovery();
    }
    return events;
  } catch (error) {
    return lostFrame(session, error, context);
  }
}

function lostFrame(
  session: ActiveSession,
  error: unknown,
  context: FrameRecoveryContext,
): ProviderEvent[] {
  if (!(error instanceof ZCodeFrameError)) {
    throw error;
  }
  const recovery = session.frameRecovery;
  // A recovery frame that fails ends its own resync. Any other loss while a resync is in
  // flight belongs to the frames that resync is already replacing.
  if (recovery.resyncing && error.deliveryKind !== "recovery") {
    return [];
  }
  recovery.resyncing = false;
  recovery.attempts += 1;
  if (recovery.attempts > MAX_RESYNC_ATTEMPTS) {
    recovery.failed = true;
    context.warn(
      `${error.message}; giving up on resynchronizing ${session.topic} after ${MAX_RESYNC_ATTEMPTS} attempts`,
    );
    context.emit({
      type: "session.notice",
      sessionId: findRootSessionId(session, context.sessions),
      notice: {
        id: "zcode-frame-recovery",
        severity: "error",
        title: "Could not resynchronize the ZCode conversation",
        description: `${error.message}; giving up on resynchronizing ${session.topic} after ${MAX_RESYNC_ATTEMPTS} attempts. The timeline can be out of date until the session is reopened.`,
      },
    });
    return [];
  }
  context.warn(
    `${error.message}; resynchronizing ${session.topic} (attempt ${recovery.attempts} of ${MAX_RESYNC_ATTEMPTS})`,
  );
  void resync(session, context);
  return [];
}

async function resync(session: ActiveSession, context: FrameRecoveryContext): Promise<void> {
  session.frameRecovery.resyncing = true;
  try {
    // A snapshot replaces the state wholesale, which is all the plugin needs from recovery.
    await context.transport.request(
      "v4/conversation/resync",
      {
        topic: session.topic,
        connectionId: context.connectionId,
        subscriptionId: session.subscriptionId,
        base: null,
        forceSnapshot: true,
      },
      { resultSchema: resyncResultSchema, timeoutMs: RESYNC_TIMEOUT_MS },
    );
  } catch (error) {
    if (!context.isLive(session) || session.frameRecovery.failed) {
      return;
    }
    // Without an acknowledgment no recovery frame will come. Deltas that continue the applied
    // state apply again, and the next lost frame counts as the next attempt.
    session.frameRecovery.resyncing = false;
    context.warn(
      `ZCode did not acknowledge the resync of ${session.topic}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
