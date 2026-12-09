import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { ZCodeFrameError } from "../v4/frame";
import type { V4ProjectionFrame } from "../v4/projection";
import type { ZCodeTransport } from "../transport/stdio";
import { findRootSessionId, type ActiveSession } from "./state";

/** Resyncs ZCode may be asked for without delivering a recovery snapshot in between. */
export const MAX_RESYNC_ATTEMPTS = 3;

const RESYNC_TIMEOUT_MS = 15_000;

const NOT_SENT =
  "The message was not sent because the ZCode conversation could not be resynchronized: ";

const resyncResultSchema = z.object({
  ack: z.object({
    subscriptionId: z.string().min(1),
    mode: z.enum(["snapshot", "resume"]),
    logEpoch: z.string().min(1),
  }),
});

/** A prompt that waits for the resync it asked for before it may go to ZCode. */
interface PromptWait {
  settle: ReturnType<typeof Promise.withResolvers<void>>;
  cancelTimer(): void;
}

export interface FrameRecovery {
  /** Resyncs issued since the last recovery snapshot was applied. */
  attempts: number;
  /** A resync was sent and its recovery snapshot has not been applied yet. */
  resyncing: boolean;
  /** Resyncing was given up. The projection is stale, so the subscription's frames are dropped. */
  failed: boolean;
  /** Prompts share one wait while a resync was asked for a prompt. Its failure is theirs. */
  prompt?: PromptWait;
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
  /** Calls `callback` after `ms` unless the returned function is called first. */
  setTimer(callback: () => void, ms: number): () => void;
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
      settlePrompt(session.frameRecovery);
      session.frameRecovery = createFrameRecovery();
    }
    return events;
  } catch (error) {
    return lostFrame(session, error, context);
  }
}

/**
 * Resynchronizes a session whose frames are no longer applied, before a prompt goes to ZCode.
 * ZCode would run that prompt, but none of its work would reach the timeline, so the prompt
 * waits for the recovery snapshot. The promise rejects with the reason when ZCode delivers
 * none, and the message must then stay unsent.
 */
export function resyncForPrompt(
  session: ActiveSession,
  context: FrameRecoveryContext,
): Promise<void> {
  const recovery = session.frameRecovery;
  if (recovery.prompt) {
    return recovery.prompt.settle.promise;
  }
  if (!recovery.failed) {
    return Promise.resolve();
  }

  const settle = Promise.withResolvers<void>();
  const cancelTimer = context.setTimer(() => {
    if (!recovery.prompt) {
      return;
    }
    recovery.failed = true;
    recovery.resyncing = false;
    if (context.isLive(session)) {
      context.warn(
        `ZCode did not deliver a recovery snapshot of ${session.topic} within ${RESYNC_TIMEOUT_MS / 1000} seconds`,
      );
    }
    settlePrompt(
      recovery,
      new Error(
        `${NOT_SENT}ZCode did not deliver a recovery snapshot within ${RESYNC_TIMEOUT_MS / 1000} seconds`,
      ),
    );
  }, RESYNC_TIMEOUT_MS);
  recovery.prompt = { settle, cancelTimer };
  // The snapshot is owed to the prompt now, so the next frame that fails ends this resync.
  recovery.attempts = MAX_RESYNC_ATTEMPTS;
  recovery.failed = false;
  context.warn(`resynchronizing ${session.topic} again before sending a prompt`);
  void resync(session, context);
  return settle.promise;
}

/**
 * Lets the prompts that wait for a resync of a released session go on, as no recovery snapshot
 * reaches it anymore. They then find the session gone and report that.
 */
export function releasePromptWait(session: ActiveSession): void {
  settlePrompt(session.frameRecovery);
}

/** Ends the wait of the prompts that asked for a resync, successfully or with `error`. */
function settlePrompt(recovery: FrameRecovery, error?: Error): void {
  const prompt = recovery.prompt;
  if (!prompt) {
    return;
  }
  delete recovery.prompt;
  prompt.cancelTimer();
  if (error) {
    prompt.settle.reject(error);
  } else {
    prompt.settle.resolve();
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
    if (recovery.prompt) {
      // The prompt reports it, so the notice from the first give-up is not raised again.
      settlePrompt(recovery, new Error(`${NOT_SENT}${error.message}`));
      return [];
    }
    context.emit({
      type: "session.notice",
      sessionId: findRootSessionId(session, context.sessions),
      notice: {
        id: "zcode-frame-recovery",
        severity: "error",
        title: "Could not resynchronize the ZCode conversation",
        description: `${error.message}; giving up on resynchronizing ${session.topic} after ${MAX_RESYNC_ATTEMPTS} attempts. Timeline updates are paused: the next message tries to resynchronize first and is not sent if that fails.`,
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
    const recovery = session.frameRecovery;
    recovery.resyncing = false;
    const reason = `ZCode did not acknowledge the resync of ${session.topic}: ${error instanceof Error ? error.message : String(error)}`;
    context.warn(reason);
    if (recovery.prompt) {
      recovery.failed = true;
      settlePrompt(recovery, new Error(`${NOT_SENT}${reason}`));
    }
  }
}
