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
import type { ZCodeTransport } from "../transport/stdio";
import { mapPermissionResponseToV4Answer } from "../v4/permissions";
import { readSessionsIndex } from "../v4/sessions-index";
import { unsubscribeV4 } from "../v4/subscription";
import { configureSession, syncZCodeConfig } from "./configuration";
import { openSession } from "./open";
import { sendPrompt, type ImageStaging } from "./prompt";
import type { QueuedInputsFactory } from "./queued-inputs";
import type { ActiveSession, SessionFrame } from "./state";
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

const acceptedCommandSchema = z
  .object({ status: z.string(), message: z.string().optional() })
  .superRefine(({ status, message }, context) => {
    if (status !== "accepted") {
      context.addIssue({ code: "custom", message: message ?? `ZCode command returned ${status}` });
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

export function createConnection(
  transport: ZCodeTransport,
  capabilities: readonly string[],
  getCatalog: () => ProviderCatalog,
  loadMcpConfig: (cwd: string) => ZCodeMcpConfig,
  imageStaging: ImageStaging,
  queuedInputs?: QueuedInputsFactory,
): ProviderConnection {
  const connectionId = `paseo-conn-${randomUUID()}`;
  const clientId = `paseo-client-${randomUUID()}`;
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, ActiveSession>();
  const sessionsByTopic = new Map<string, ActiveSession>();
  const openingFrames = new Map<string, SessionFrame[]>();
  const openingSubsessions = new Set<string>();
  // ZCode reads a staged image once, when the turn builds its first model request, and keeps the
  // bytes in its own session store; a queued prompt may run long after sendText is acknowledged.
  // ZCode discards queued inputs when a session resumes, so files are useless once the process ends.
  const stagedImagesByTurn = new Map<string, string[]>();
  let closed = false;

  const subsessionContext: SubsessionContext = {
    transport,
    connectionId,
    capabilities,
    sessions,
    sessionsByTopic,
    openingFrames,
    openingSubsessions,
    isClosed: () => closed,
    emit,
  };

  async function stageImage(turnId: string, data: string, mimeType: string): Promise<string> {
    const path = await imageStaging.stage(data, mimeType);
    // Register each file so a failure staging a later image still releases earlier ones.
    stagedImagesByTurn.set(turnId, [...(stagedImagesByTurn.get(turnId) ?? []), path]);
    return path;
  }

  function releaseStagedImages(turnId: string): void {
    const paths = stagedImagesByTurn.get(turnId);
    if (!paths) {
      return;
    }
    stagedImagesByTurn.delete(turnId);
    for (const path of paths) {
      void imageStaging.remove(path).catch(() => {});
    }
  }

  function releaseAllStagedImages(): void {
    for (const turnId of Array.from(stagedImagesByTurn.keys())) {
      releaseStagedImages(turnId);
    }
  }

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
    if (event.type === "session.turn" && event.state !== "started") {
      releaseStagedImages(event.turnId);
    } else if (event.type === "session.prompt_result" && event.result.type === "failed") {
      releaseStagedImages(event.clientMessageId);
    }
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
      if (session?.pendingTitle !== undefined) {
        // ZCode cannot rename a draft until it has persisted the first user input.
        const title = session.pendingTitle;
        delete session.pendingTitle;
        void applyPendingTitle(session, title);
      }
    }
    if (event.type === "session.permission" && autoApprove(event)) {
      return;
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

  const offNotifications = transport.onNotification((notification) => {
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
    const wasInterruptedQueue = session.projection.getState().hasInterruptedQueue;
    const events = session.projection.applyWireFrame(notification.params);
    for (const event of events) {
      if (session.parentSessionId && !isSubsessionEvent(event)) {
        continue;
      }
      emit(event);
    }
    if (!session.parentSessionId) {
      syncZCodeConfig(session, getCatalog, emit);
      if (!wasInterruptedQueue && session.projection.getState().hasInterruptedQueue) {
        void resumeInterruptedQueue(session);
      }
    }
    syncLiveSubsessions(session, subsessionContext);
  });

  function sessionDepth(session: ActiveSession): number {
    let depth = 0;
    let parentId = session.parentSessionId;
    while (parentId) {
      depth += 1;
      parentId = sessions.get(parentId)?.parentSessionId;
    }
    return depth;
  }

  const offClose = transport.onClose((error) => {
    const ordered = Array.from(sessions.values()).sort((a, b) => sessionDepth(b) - sessionDepth(a));
    for (const session of ordered) {
      emit({
        type: "session.closed",
        sessionId: session.paseoSessionId,
        ...(error ? { error: { message: error.message } } : {}),
      });
    }
    sessions.clear();
    sessionsByTopic.clear();
    openingFrames.clear();
    openingSubsessions.clear();
    releaseAllStagedImages();
  });

  async function handleSessions(
    input: Extract<ProviderInput, { type: "sessions" }>,
  ): Promise<void> {
    try {
      const cwd = input.cwd;
      const entries = cwd ? await readSessionsIndex(transport, cwd) : [];
      const query = input.query?.trim().toLowerCase();
      const sessions = cwd
        ? entries
            .filter(
              ({ title, lastAssistantPreview }) =>
                !query ||
                [title, lastAssistantPreview, basename(cwd)].some((value) =>
                  value?.toLowerCase().includes(query),
                ),
            )
            .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
            .slice(0, input.limit)
            .map(({ sessionId, title, lastAssistantPreview, lastActivityAt }) => ({
              persistence: { version: 1, data: { zcodeSessionId: sessionId, workspacePath: cwd } },
              cwd,
              title,
              ...(lastAssistantPreview ? { description: lastAssistantPreview } : {}),
              updatedAt: new Date(lastActivityAt).toISOString(),
            }))
        : [];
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

  async function resumeInterruptedQueue(session: ActiveSession): Promise<void> {
    const { revision, logEpoch } = session.projection.getState();
    try {
      // The stop acknowledgment can precede the cancellation that disables auto-drain.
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
    const tool = session.projection.getMcpPermissionTool(request);
    if (
      !tool ||
      !session.toolPolicy.preapproved.some(
        (grant) =>
          grant.kind === "mcp" && grant.server === tool.serverName && grant.tool === tool.toolName,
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
      sessions.delete(input.sessionId);
      sessionsByTopic.delete(session.topic);
      await closeDescendants(session, subsessionContext);
      await unsubscribeV4(transport, session.topic, connectionId, session.subscriptionId);
    }

    emit({ type: "session.closed", sessionId: input.sessionId });
    emit({ type: "request.completed", requestId: input.requestId });
  }

  function dispatch(input: ProviderInput): void {
    if (closed) {
      return;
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
        void openSession(input, {
          transport,
          clientId,
          connectionId,
          capabilities,
          getCatalog,
          loadMcpConfig,
          sessions,
          sessionsByTopic,
          openingFrames,
          subsessionContext,
          queuedInputs,
          emit,
        });
        return;
      case "session.configure":
        void configureSession(input, sessions.get(input.sessionId), {
          transport,
          clientId,
          getCatalog,
          emit,
        });
        return;
      case "session.prompt":
        void sendPrompt(input, sessions.get(input.sessionId), {
          transport,
          clientId,
          emit,
          stageImage,
        });
        return;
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
      sessions.clear();
      sessionsByTopic.clear();
      openingFrames.clear();
      openingSubsessions.clear();
      listeners.clear();
      await transport.close();
      releaseAllStagedImages();
    },
  };
}
