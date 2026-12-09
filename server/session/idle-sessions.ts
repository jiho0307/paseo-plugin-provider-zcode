import type { ActiveSession } from "./state";

export interface IdleSessionsOptions {
  idleSessionMs: number;
  /** Whether sessions are ended for their idle time at all. */
  enabled: boolean;
  /** Keep sessions without stored user input. Defaults to true. */
  requireUserInput?: boolean;
  setTimer(callback: () => void, ms: number): () => void;
  /** Whether the connection still keeps the session, which it may have let go meanwhile. */
  isLive(session: ActiveSession): boolean;
  /** Ends a session whose idle time passed while it had nothing to do. */
  end(session: ActiveSession): void;
}

export interface IdleSessions {
  /** Counts the idle time of a session from now. */
  restart(session: ActiveSession): void;
  cancel(session: ActiveSession): void;
  cancelAll(): void;
}

export function hasNothingToDo(session: ActiveSession): boolean {
  const state = session.projection.getState();
  const admission = session.promptAdmission;
  const promptPendingProjection =
    admission !== undefined &&
    admission.logEpoch === state.logEpoch &&
    state.revision <= admission.revision;
  return (
    state.phase !== null &&
    state.phase !== "running" &&
    state.phase !== "prewarming" &&
    !state.hasPendingWork &&
    !state.hasInterruptedQueue &&
    !session.promptRequestsInFlight &&
    !promptPendingProjection
  );
}

export function createIdleSessions(options: IdleSessionsOptions): IdleSessions {
  const timers = new Map<ActiveSession, () => void>();

  function restart(session: ActiveSession): void {
    timers.get(session)?.();
    // A subagent session is not ended for its idle time: Paseo does not open it again, and the next
    // frame of its parent would open a second session for the same subagent.
    if (options.enabled && !session.notPersisted && !session.parentSessionId) {
      timers.set(
        session,
        options.setTimer(() => onIdle(session), options.idleSessionMs),
      );
    }
  }

  function onIdle(session: ActiveSession): void {
    if (!options.isLive(session)) {
      timers.delete(session);
      return;
    }
    // ZCode stores a session from its first input on, and one it has not stored is gone once it
    // reclaims it.
    if ((options.requireUserInput !== false && !session.hasUserInput) || !hasNothingToDo(session)) {
      restart(session);
      return;
    }
    options.end(session);
  }

  function cancel(session: ActiveSession): void {
    timers.get(session)?.();
    timers.delete(session);
  }

  function cancelAll(): void {
    for (const cancelTimer of timers.values()) cancelTimer();
    timers.clear();
  }

  return { restart, cancel, cancelAll };
}
