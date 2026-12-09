import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  requireProviderCapabilities,
  type ProviderCatalog,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type { ZCodeMcpConfig } from "../mcp-servers";
import type { ZCodeNotification } from "../transport/protocol";
import { ZCodeTransportClosedError, type ZCodeTransport } from "../transport/stdio";
import { mapPermissionResponseToV4Answer } from "../v4/permissions";
import { readSessionsIndex } from "../v4/sessions-index";
import { unsubscribeV4 } from "../v4/subscription";
import type { createBackgroundWork } from "./background-work";
import { configureSession, syncZCodeConfig } from "./configuration";
import { openSession } from "./open";
import { sendPrompt } from "./prompt";
import type { QueuedInputsFactory } from "./queued-inputs";
import { applySessionFrame, resyncForPrompt, type FrameRecoveryContext } from "./recovery";
import type { ActiveSession, SessionFrame } from "./state";
import { readStoredSessions, type ListedSession } from "./stored-sessions";
import {
  closeDescendants,
  isSubsessionEvent,
  syncLiveSubsessions,
  type SubsessionContext,
} from "./subsessions";

const frameTopicSchema = z.object({
  topic: z.string().min(1),
  subscriptionId: z.string().min(1),
});

const sessionCloseResultSchema = z.object({ closed: z.boolean() });

const acceptedCommandSchema = z
  .object({ status: z.string(), message: z.string().optional(), reasonCode: z.string().optional() })
  .superRefine(({ status, message, reasonCode }, context) => {
    if (status !== "accepted") {
      context.addIssue({
        code: "custom",
        message: message ?? reasonCode ?? `ZCode command returned ${status}`,
      });
    }
  });

export class ProviderConnectionClosedError extends Error {
  constructor() {
    super("Provider connection is closed");
    this.name = "ProviderConnectionClosedError";
  }
}

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Unknown ZCode session: ${sessionId}`);
    this.name = "SessionNotFoundError";
  }
}

/** How long a session with nothing to do keeps its subscription before Paseo is told it ended. */
export const IDLE_SESSION_MS = 15 * 60_000;

function startTimer(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
}

export interface ConnectionOptions {
  queuedInputs?: QueuedInputsFactory;
  backgroundWork?: ReturnType<typeof createBackgroundWork>;
  /** Ends a session with nothing to do once it was idle this long. Zero ends none. */
  idleSessionMs?: number;
  /** Schedules the idle time of a session, where a test brings its own clock. */
  setTimer?(callback: () => void, ms: number): () => void;
}

/**
 * Starts the ZCode process behind a connection, and readies it to serve requests.
 * See docs/decisions/0017-start-a-new-zcode-process-for-a-connection-whose-process-ended.md.
 */
export interface ZCodeProcessStarter {
  /** Starts a process. Its transport reports what the process writes and how it ends from then on. */
  start(): ZCodeTransport;
  /** Waits until a started process serves requests, such as once it holds its account configuration. */
  prepare(transport: ZCodeTransport): Promise<void>;
}

/**
 * Serves the sessions of Paseo over the ZCode process a connection starts, starts one again when
 * it ends, and ends a session that has nothing to do
 * (docs/decisions/0018-end-an-idle-session-for-paseo-to-open-again.md).
 */
export async function createConnection(
  starter: ZCodeProcessStarter,
  capabilities: readonly string[],
  getCatalog: () => ProviderCatalog,
  loadMcpConfig: (cwd: string) => ZCodeMcpConfig,
  options: ConnectionOptions = {},
): Promise<ProviderConnection> {
  const { queuedInputs, backgroundWork } = options;
  const idleSessionMs = options.idleSessionMs ?? IDLE_SESSION_MS;
  const setTimer = options.setTimer ?? startTimer;
  // Paseo opens a session again from its persistence, which it can only where this is negotiated.
  const endsIdleSessions = idleSessionMs > 0 && capabilities.includes("session.persistence");
  const idleTimers = new Map<ActiveSession, () => void>();
  const connectionId = `paseo-conn-${randomUUID()}`;
  const clientId = `paseo-client-${randomUUID()}`;
  const listeners = new Set<(event: ProviderEvent) => void>();
  const trackedWork = new Map<
    ActiveSession,
    ReturnType<ReturnType<typeof createBackgroundWork>["track"]>
  >();
  const sessions = new Map<string, ActiveSession>();
  const sessionsByTopic = new Map<string, ActiveSession>();
  const openingFrames = new Map<string, SessionFrame[]>();
  const openingSubsessions = new Set<string>();
  const discardedSessionIds = new Set<string>();
  let closed = false;
  // The transport of the current process, how the end of it was reported once it ended, and the
  // start that replaces it while one is in flight.
  let transport: ZCodeTransport;
  let processEnd: Error | undefined;
  let starting: Promise<void> | undefined;
  let offNotifications = () => {};
  let offClose = () => {};

  const subsessionContext: SubsessionContext = {
    // Read at each use, because a process that ended is replaced. No session outlives the
    // process it was opened on.
    get transport() {
      return transport;
    },
    connectionId,
    capabilities,
    sessions,
    sessionsByTopic,
    openingFrames,
    openingSubsessions,
    isClosed: () => closed,
    emit,
    catalog: getCatalog,
  };

  const frameRecovery: FrameRecoveryContext = {
    get transport() {
      return transport;
    },
    connectionId,
    sessions,
    isLive: (session) => !closed && sessionsByTopic.get(session.topic) === session,
    emit,
    warn: (message) => console.warn(message),
    setTimer(callback, ms) {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
  };

  async function applyPendingTitle(session: ActiveSession, title: string): Promise<void> {
    try {
      await transport.request(
        "v4/command",
        {
          commandId: randomUUID(),
          clientId,
          sessionId: session.zcodeSessionId,
          type: "renameSession",
          payload: { title },
          issuedAt: Date.now(),
        },
        { resultSchema: acceptedCommandSchema, timeoutMs: 10_000 },
      );
    } catch (error) {
      emit({
        type: "session.notice",
        sessionId: session.paseoSessionId,
        notice: {
          id: "zcode-session-title",
          severity: "warning",
          title: "Failed to set ZCode session title",
          description: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  function emit(event: ProviderEvent): void {
    if (closed) {
      return;
    }
    if (event.type === "session.turn" && event.state === "started") {
      void sessions
        .get(event.sessionId)
        ?.queuedInputs?.remove(event.turnId)
        .catch((error) => {
          console.warn("Failed to remove promoted ZCode queue marker", error);
        });
    }
    if (event.type === "timeline.item" && event.item.type === "user_message") {
      const session = sessions.get(event.sessionId);
      if (session) {
        session.hasUserInput = true;
        if (event.item.clientMessageId) {
          void session.queuedInputs?.remove(event.item.clientMessageId).catch((error) => {
            console.warn("Failed to remove promoted ZCode queue marker", error);
          });
        }
      }
      if (session?.pendingTitle !== undefined) {
        // ZCode cannot rename a draft until it has persisted the first user input.
        const title = session.pendingTitle;
        delete session.pendingTitle;
        void applyPendingTitle(session, title);
      }
    }
    if (event.type === "session.permission") {
      const mcp = sessions.get(event.sessionId)?.projection.getMcpPermissionTool(event.request);
      // ZCode reports the MCP server only on the tool row, not on the interaction. Paseo titles an
      // MCP request by its tool instead of the title, so ZCode's reason moves to the description.
      if (mcp) {
        event = {
          ...event,
          request: { ...event.request, mcp, description: event.request.title },
        };
      }
      if (autoApprove(event)) {
        return;
      }
    }
    if (
      event.type === "session.permission_resolved" &&
      sessions.get(event.sessionId)?.autoApprovedPermissions.delete(event.permissionId)
    ) {
      return;
    }
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  }

  function onFrame(notification: ZCodeNotification): void {
    if (notification.method !== "v4/conversation/frame") {
      return;
    }
    const topicParsed = frameTopicSchema.safeParse(notification.params);
    if (!topicParsed.success) {
      return;
    }
    const { topic, subscriptionId } = topicParsed.data;
    const pendingFrames = openingFrames.get(topic);
    if (pendingFrames) {
      pendingFrames.push({ subscriptionId, params: notification.params });
      return;
    }
    const session = sessionsByTopic.get(topic);
    if (!session || session.subscriptionId !== subscriptionId) {
      return;
    }
    restartIdleTimer(session);
    const previous = session.projection.getState();
    const previousWork = session.projection.getRunningBackgroundWork();
    const events = applySessionFrame(session, notification.params, frameRecovery);
    for (const event of events) {
      if (session.parentSessionId && !isSubsessionEvent(event)) {
        continue;
      }
      emit(event);
    }
    const currentWork = session.projection.getRunningBackgroundWork();
    if (currentWork !== previousWork) trackedWork.get(session)?.update(currentWork);
    if (!session.parentSessionId) {
      syncZCodeConfig(session, getCatalog, emit);
      const { hasInterruptedQueue, backgroundQueueTurnId } = session.projection.getState();
      // Stop can acknowledge before pausing the queue, and background turns skip ZCode's drain hook.
      if (
        (!previous.hasInterruptedQueue && hasInterruptedQueue) ||
        (backgroundQueueTurnId !== null && backgroundQueueTurnId !== previous.backgroundQueueTurnId)
      ) {
        void resumeQueue(session);
      }
    }
    syncLiveSubsessions(session, subsessionContext);
  }

  function sessionDepth(session: ActiveSession): number {
    let depth = 0;
    let parentId = session.parentSessionId;
    while (parentId) {
      depth += 1;
      parentId = sessions.get(parentId)?.parentSessionId;
    }
    return depth;
  }

  function clearTrackedWork() {
    for (const work of trackedWork.values()) work.close();
    trackedWork.clear();
  }

  /** Counts the idle time of a session from now. */
  function restartIdleTimer(session: ActiveSession): void {
    idleTimers.get(session)?.();
    // A subagent session is not ended for its idle time: Paseo does not open it again, and the next
    // frame of its parent would open a second session for the same subagent.
    if (endsIdleSessions && !session.notPersisted && !session.parentSessionId) {
      idleTimers.set(
        session,
        setTimer(() => endIdleSession(session), idleSessionMs),
      );
    }
  }

  function hasNothingToDo(session: ActiveSession): boolean {
    const state = session.projection.getState();
    return (
      state.phase !== null &&
      state.phase !== "running" &&
      state.phase !== "prewarming" &&
      !state.hasPendingWork &&
      !state.hasInterruptedQueue &&
      !session.promptRequestsInFlight
    );
  }

  function endIdleSession(session: ActiveSession): void {
    if (closed || sessions.get(session.paseoSessionId) !== session) {
      idleTimers.delete(session);
      return;
    }
    // ZCode stores a session from its first input on, and one it has not stored is gone once it
    // reclaims it.
    if (!session.hasUserInput || !hasNothingToDo(session)) {
      restartIdleTimer(session);
      return;
    }
    // Forget the session and close descendants before telling Paseo the parent closed, and before
    // any await, so a message sent right away reopens cleanly and child closures precede the parent.
    void releaseSession(session, () => {
      emit({ type: "session.closed", sessionId: session.paseoSessionId });
    });
  }

  /** Ends what the connection keeps of a session and of its descendants, then their subscriptions. */
  async function releaseSession(
    session: ActiveSession,
    afterDescendantsClosed?: () => void,
  ): Promise<void> {
    const currentTransport = transport;
    idleTimers.get(session)?.();
    idleTimers.delete(session);
    trackedWork.get(session)?.close();
    trackedWork.delete(session);
    sessions.delete(session.paseoSessionId);
    sessionsByTopic.delete(session.topic);
    const descendantsClosed = closeDescendants(session, subsessionContext);
    afterDescendantsClosed?.();
    await descendantsClosed;
    await unsubscribeV4(currentTransport, session.topic, connectionId, session.subscriptionId);
    if (!session.hasUserInput && !session.parentSessionId) {
      await discardUnstoredSession(currentTransport, session.zcodeSessionId);
    }
  }

  /**
   * ZCode ends an idle session only once it is stored, so one closed before its first input, as
   * Paseo does with the sessions it opens to list commands, would keep its MCP servers running
   * until the process ends. ZCode checks atomically that the session is still unstored.
   */
  async function discardUnstoredSession(
    currentTransport: ZCodeTransport,
    zcodeSessionId: string,
  ): Promise<void> {
    try {
      const { closed } = await currentTransport.request(
        "session/close",
        { sessionId: zcodeSessionId, expectedPersistence: "deferred" },
        { resultSchema: sessionCloseResultSchema, timeoutMs: 5_000 },
      );
      if (closed) discardedSessionIds.add(zcodeSessionId);
    } catch (error) {
      // Paseo has already let the session go; what is left is the process's to end.
      console.warn("Failed to close unstored ZCode session", error);
    }
  }

  function onTransportClose(error?: Error): void {
    // A transport closed without a reason was closed here, after a start that failed.
    processEnd = error ?? new ZCodeTransportClosedError();
    const ordered = Array.from(sessions.values()).sort((a, b) => sessionDepth(b) - sessionDepth(a));
    for (const session of ordered) {
      // Sent while Paseo still holds the turn open, which the closed report ends.
      for (const item of session.projection.endOpenToolCalls()) {
        emit({ type: "timeline.item", sessionId: session.paseoSessionId, item });
      }
      emit({
        type: "session.closed",
        sessionId: session.paseoSessionId,
        ...(error ? { error: { message: error.message } } : {}),
      });
    }
    clearTrackedWork();
    sessions.clear();
    sessionsByTopic.clear();
    openingFrames.clear();
    openingSubsessions.clear();
    for (const cancel of idleTimers.values()) cancel();
    idleTimers.clear();
  }

  function attach(next: ZCodeTransport): void {
    offNotifications();
    offClose();
    transport = next;
    processEnd = undefined;
    offNotifications = next.onNotification(onFrame);
    offClose = next.onClose(onTransportClose);
  }

  async function startTransport(): Promise<void> {
    if (closed) {
      throw new ProviderConnectionClosedError();
    }
    const next = starter.start();
    // Listened to before the process is prepared. Preparing can wait for a keychain, and a process
    // that ends meanwhile reports that once, to whoever listens at that moment.
    attach(next);
    try {
      await starter.prepare(next);
    } catch (error) {
      try {
        await next.close();
      } catch (closeError) {
        // The start failed first, so its failure is what the request is told, with the one of the
        // cleanup added rather than put in its place.
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}; the ZCode process could not be stopped afterwards: ${closeError instanceof Error ? closeError.message : String(closeError)}`,
          { cause: error },
        );
      }
      throw error;
    }
    if (closed) {
      throw new ProviderConnectionClosedError();
    }
    if (processEnd) {
      throw processEnd;
    }
  }

  /**
   * The transport of a running process. One that ended is replaced first, by one start for every
   * request that waits for it.
   */
  async function liveTransport(): Promise<ZCodeTransport> {
    if (!processEnd && !starting) {
      return transport;
    }
    starting ??= startTransport().finally(() => {
      starting = undefined;
    });
    await starting;
    if (closed) {
      throw new ProviderConnectionClosedError();
    }
    return transport;
  }

  /** Handles a request once a ZCode process runs, starting one when the last one ended. */
  async function whenZCodeRuns(
    input: { requestId: string },
    handle: () => Promise<void>,
  ): Promise<void> {
    try {
      await liveTransport();
    } catch (error) {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: error instanceof Error ? error.message : String(error) },
      });
      return;
    }
    await handle();
  }

  async function handleSessions(
    input: Extract<ProviderInput, { type: "sessions" }>,
  ): Promise<void> {
    try {
      const { cwd } = input;
      const live = await liveTransport();
      const entries: ListedSession[] = cwd
        ? (await readSessionsIndex(live, cwd)).map((entry) => ({ ...entry, cwd }))
        : await readStoredSessions(live);
      const query = input.query?.trim().toLowerCase();
      const sessions = entries
        .filter(
          (entry) =>
            !query ||
            [entry.title, entry.lastAssistantPreview, basename(entry.cwd)].some((value) =>
              value?.toLowerCase().includes(query),
            ),
        )
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
        .slice(0, input.limit)
        .map(({ sessionId, title, lastAssistantPreview, lastActivityAt, cwd: workspacePath }) => ({
          persistence: { version: 1, data: { zcodeSessionId: sessionId, workspacePath } },
          cwd: workspacePath,
          title,
          ...(lastAssistantPreview ? { description: lastAssistantPreview } : {}),
          updatedAt: new Date(lastActivityAt).toISOString(),
        }));
      emit({ type: "sessions", requestId: input.requestId, sessions });
      emit({ type: "request.completed", requestId: input.requestId });
    } catch (error) {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  async function resumeQueue(session: ActiveSession): Promise<void> {
    const { revision, logEpoch } = session.projection.getState();
    try {
      await transport.request(
        "v4/command",
        {
          commandId: randomUUID(),
          clientId,
          sessionId: session.zcodeSessionId,
          baseRevision: revision,
          baseLogEpoch: logEpoch,
          type: "setAutoDrain",
          payload: { autoDrain: true },
          issuedAt: Date.now(),
        },
        { resultSchema: acceptedCommandSchema, timeoutMs: 10_000 },
      );
    } catch (error) {
      emit({
        type: "session.notice",
        sessionId: session.paseoSessionId,
        notice: {
          id: "zcode-queue-resume",
          severity: "warning",
          title: "Failed to resume the ZCode queue",
          description: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  async function handleSessionInterrupt(
    input: Extract<ProviderInput, { type: "session.interrupt" }>,
  ): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (!session) {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: `Unknown session: ${input.sessionId}` },
      });
      return;
    }

    session.pendingPromptAbort?.abort(
      new DOMException("ZCode prompt was interrupted", "AbortError"),
    );
    delete session.pendingPromptAbort;
    try {
      await transport.request(
        "v4/command",
        {
          commandId: randomUUID(),
          clientId,
          sessionId: session.zcodeSessionId,
          type: "stop",
          payload: {},
          issuedAt: Date.now(),
        },
        { timeoutMs: 10_000 },
      );
      emit({ type: "request.completed", requestId: input.requestId });
    } catch (error) {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  async function resolvePermission(
    session: ActiveSession,
    permissionId: string,
    response: ProviderPermissionResponse,
  ): Promise<void> {
    const request = session.projection.getPermissionRequest(permissionId);
    const payload = mapPermissionResponseToV4Answer(permissionId, request, response);
    await transport.request(
      "v4/command",
      {
        commandId: randomUUID(),
        clientId,
        sessionId: session.zcodeSessionId,
        type: "resolveInteraction",
        payload,
        issuedAt: Date.now(),
      },
      { resultSchema: acceptedCommandSchema, timeoutMs: 10_000 },
    );
  }

  function autoApprove(event: Extract<ProviderEvent, { type: "session.permission" }>): boolean {
    const session = sessions.get(event.sessionId);
    const request = event.request;
    if (!session?.toolPolicy || !request.actions?.some(({ id }) => id === "allowOnce")) {
      return false;
    }
    const { mcp } = request;
    if (
      !mcp ||
      !session.toolPolicy.preapproved.some(
        (grant) => grant.kind === "mcp" && grant.server === mcp.server && grant.tool === mcp.tool,
      )
    ) {
      return false;
    }
    session.autoApprovedPermissions.add(request.id);
    void resolvePermission(session, request.id, {
      behavior: "allow",
      selectedActionId: "allowOnce",
    }).catch(() => {
      if (
        session.autoApprovedPermissions.delete(request.id) &&
        session.projection.getPermissionRequest(request.id) &&
        sessions.get(event.sessionId) === session &&
        !closed
      ) {
        for (const listener of Array.from(listeners)) {
          listener(event);
        }
      }
    });
    return true;
  }

  async function handleSessionPermission(
    input: Extract<ProviderInput, { type: "session.permission" }>,
  ): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (!session) {
      return;
    }
    try {
      await resolvePermission(session, input.permissionId, input.response);
    } catch (error) {
      emit({
        type: "session.notice",
        sessionId: input.sessionId,
        notice: {
          id: `perm-err-${input.permissionId}`,
          severity: "error",
          title: "Failed to resolve ZCode permission",
          description: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  async function handleSessionClose(
    input: Extract<ProviderInput, { type: "session.close" }>,
  ): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (session) {
      await releaseSession(session);
    }

    emit({ type: "session.closed", sessionId: input.sessionId });
    emit({ type: "request.completed", requestId: input.requestId });
  }

  function dispatch(input: ProviderInput): void {
    if (closed) {
      return;
    }
    // Paseo asks every minute whether a session can stop. The question is no activity, so it
    // does not count the idle time of the session again, or no idle session would ever be ended.
    if ("sessionId" in input && input.type !== "session.can_stop_runtime") {
      const session = sessions.get(input.sessionId);
      if (session) restartIdleTimer(session);
    }
    switch (input.type) {
      case "catalog":
        emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: getCatalog(),
        });
        emit({
          type: "request.completed",
          requestId: input.requestId,
        });
        return;
      case "sessions":
        void handleSessions(input);
        return;
      case "session.open":
        void whenZCodeRuns(input, () =>
          openSession(input, {
            transport,
            connectionId,
            capabilities,
            getCatalog,
            loadMcpConfig,
            sessions,
            sessionsByTopic,
            openingFrames,
            subsessionContext,
            queuedInputs,
            discardedSessionIds,
            onRegistered: restartIdleTimer,
            onReady(agentId, session) {
              if (!backgroundWork || closed || sessions.get(session.paseoSessionId) !== session)
                return;
              trackedWork.set(
                session,
                backgroundWork.track(
                  agentId,
                  session.projection.getRunningBackgroundWork(),
                  async (workId) => {
                    await transport.request(
                      "v4/command",
                      {
                        commandId: randomUUID(),
                        clientId,
                        sessionId: session.zcodeSessionId,
                        type: "cancelBackgroundWork",
                        payload: { workId },
                        issuedAt: Date.now(),
                      },
                      { resultSchema: acceptedCommandSchema, timeoutMs: 10_000 },
                    );
                  },
                ),
              );
            },
            emit,
          }),
        );
        return;
      case "session.configure":
        void configureSession(input, sessions.get(input.sessionId), {
          transport,
          clientId,
          getCatalog,
          emit,
        });
        return;
      case "session.prompt": {
        const session = sessions.get(input.sessionId);
        const pendingPromptAbort = session
          ? (session.pendingPromptAbort ??= new AbortController())
          : undefined;
        void sendPrompt(input, session, {
          transport,
          clientId,
          connectionId,
          emit,
          recoverSession: (target) => resyncForPrompt(target, frameRecovery),
          ensurePromptActive() {
            if (closed) {
              throw new ProviderConnectionClosedError();
            }
            if (sessions.get(input.sessionId) !== session) {
              throw new SessionNotFoundError(input.sessionId);
            }
            pendingPromptAbort?.signal.throwIfAborted();
          },
        });
        return;
      }
      case "session.interrupt":
        void handleSessionInterrupt(input);
        return;
      case "session.permission":
        void handleSessionPermission(input);
        return;
      case "session.close":
        void handleSessionClose(input);
        return;
      case "session.can_stop_runtime": {
        const session = sessions.get(input.sessionId);
        if (!session) {
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: `Unknown session: ${input.sessionId}` },
          });
          return;
        }
        emit({
          type: "session.can_stop_runtime",
          requestId: input.requestId,
          sessionId: input.sessionId,
          canStop: !session.projection.getState().hasPendingWork,
        });
        return;
      }
      default:
        if ("requestId" in input) {
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: `Unsupported provider input: ${input.type}` },
          });
        }
    }
  }

  await startTransport();
  return {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) {
        throw new ProviderConnectionClosedError();
      }
      requireProviderCapabilities(capabilities, input);
      if (
        input.type !== "session.open" &&
        "sessionId" in input &&
        input.type !== "session.close" &&
        !sessions.has(input.sessionId)
      ) {
        throw new SessionNotFoundError(input.sessionId);
      }
      queueMicrotask(() => {
        dispatch(input);
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      offNotifications();
      offClose();
      clearTrackedWork();
      sessions.clear();
      sessionsByTopic.clear();
      openingFrames.clear();
      openingSubsessions.clear();
      listeners.clear();
      for (const cancel of idleTimers.values()) cancel();
      idleTimers.clear();
      // `closed` is set first, so `startTransport` starts no process from here on, and a start that
      // began earlier attached its transport as it began. This is the last transport of the
      // connection. Its close fails the RPCs a start in flight waits on, and that start ends when
      // it finds `closed`. A process that did not end is reported to Paseo, and its start is not
      // waited for. That leaves nothing behind: no other transport exists, and the start ends by
      // itself.
      await transport.close();
      await starting?.catch(() => {});
    },
  };
}
