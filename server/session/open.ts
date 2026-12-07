import { randomUUID } from "node:crypto";
import { publishCommands } from "./commands";
import type {
  ProviderCatalog,
  ProviderEvent,
  ProviderInput,
  ProviderPersistence,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { VALID_ZCODE_MODES } from "../catalog";
import { mergeSessionMcpServers, type ZCodeMcpConfig } from "../mcp-servers";
import type { ZCodeTransport } from "../transport/stdio";
import { historySnapshotFrameSchema, readOlderHistory } from "../v4/history";
import { createV4SessionProjection } from "../v4/projection";
import { subscribeToSnapshot, unsubscribeV4 } from "../v4/subscription";
import {
  buildProviderConfigState,
  buildZCodeModelSelection,
  extractZCodeProviderId,
  parsePlanModeChange,
  syncZCodeConfig,
  UnavailableZCodeModelError,
} from "./configuration";
import type { ActiveSession, SessionFrame } from "./state";
import { createFrameRecovery } from "./recovery";
import { reconcileQueuedInputs, type QueuedInputsFactory } from "./queued-inputs";
import {
  hydrateSubsessions,
  mergeSubagentDescriptors,
  syncLiveSubsessions,
  type SubsessionContext,
} from "./subsessions";

const persistenceDataSchema = z.object({
  zcodeSessionId: z.string().min(1),
  workspacePath: z.string().min(1).optional(),
});

const createSessionResultSchema = z.object({
  status: z.string().optional(),
  result: z
    .object({
      type: z.literal("createSession"),
      sessionId: z.string().min(1),
    })
    .optional(),
  ack: z
    .object({
      status: z.string().optional(),
      result: z
        .object({
          type: z.literal("createSession"),
          sessionId: z.string().min(1),
        })
        .optional(),
    })
    .optional(),
});

const subscribeAckResultSchema = z.object({
  ack: z.object({
    subscriptionId: z.string().min(1),
    mode: z.enum(["snapshot", "resume"]),
    logEpoch: z.string().min(1),
  }),
});

function parsePersistedZCodeSessionId(persistence: ProviderPersistence | undefined): string | null {
  if (!persistence || persistence.version !== 1) {
    return null;
  }
  const parsed = persistenceDataSchema.safeParse(persistence.data);
  return parsed.success ? parsed.data.zcodeSessionId : null;
}

interface OpenSessionContext {
  transport: ZCodeTransport;
  clientId: string;
  connectionId: string;
  capabilities: readonly string[];
  getCatalog: () => ProviderCatalog;
  loadMcpConfig: (cwd: string) => ZCodeMcpConfig;
  sessions: Map<string, ActiveSession>;
  sessionsByTopic: Map<string, ActiveSession>;
  openingFrames: Map<string, SessionFrame[]>;
  subsessionContext: SubsessionContext;
  queuedInputs?: QueuedInputsFactory;
  /** Called once the session takes its frames, before Paseo is told that it opened. */
  onRegistered(session: ActiveSession): void;
  onReady(agentId: string, session: ActiveSession): void;
  emit: (event: ProviderEvent) => void;
}

export async function openSession(
  input: Extract<ProviderInput, { type: "session.open" }>,
  {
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
    onRegistered,
    onReady,
    emit,
  }: OpenSessionContext,
): Promise<void> {
  let openingTopic: string | undefined;
  let openingSubscriptionId: string | undefined;
  let registeredSession: ActiveSession | undefined;
  try {
    const catalog = getCatalog();
    const requestedModelId = input.config.model ?? catalog.defaultModel;
    const matchedModel = catalog.models.find((entry) => entry.id === requestedModelId);
    if (requestedModelId && !matchedModel) {
      throw new UnavailableZCodeModelError(requestedModelId);
    }
    const providerId = extractZCodeProviderId(matchedModel);
    const modelThinkingOptions = matchedModel?.thinkingOptions ?? catalog.thinkingOptions ?? [];
    const requestedThinking = input.config.thinkingOption;
    const thinkingOption =
      requestedThinking &&
      (modelThinkingOptions.length === 0 ||
        modelThinkingOptions.some((opt) => opt.id === requestedThinking))
        ? requestedThinking
        : (matchedModel?.defaultThinkingOptionId ?? catalog.defaultThinkingOption);
    const mode =
      input.config.mode && VALID_ZCODE_MODES.has(input.config.mode)
        ? input.config.mode
        : (catalog.defaultMode ?? "build");
    const planEnabled = parsePlanModeChange(input.config.providerOptions) ?? false;

    const modelSelection = buildZCodeModelSelection(providerId, requestedModelId, thinkingOption);
    const createConfig = {
      ...(modelSelection ? { modelSelection } : {}),
      ...(providerId ? { provider: providerId } : {}),
      ...(requestedModelId ? { model: requestedModelId } : {}),
      ...(thinkingOption ? { thought: thinkingOption } : {}),
      ...(mode ? { mode } : {}),
      planEnabled,
    };

    const persistedSessionId = parsePersistedZCodeSessionId(input.persistence);
    let zcodeSessionId = persistedSessionId;
    const replayHistory = zcodeSessionId !== null && input.history === "replay";
    const { servers: mcpServers, warnings: mcpWarnings } = mergeSessionMcpServers(
      input.config.mcpServers,
      () => loadMcpConfig(input.config.cwd),
    );

    if (!zcodeSessionId) {
      const created = await transport.request(
        "v4/command",
        {
          commandId: randomUUID(),
          clientId,
          sessionId: null,
          type: "createSession",
          payload: {
            workspaceId: input.config.cwd,
            cwd: input.config.cwd,
            ...(mcpServers ? { mcpServers } : {}),
            ...(Object.keys(createConfig).length > 0 ? { config: createConfig } : {}),
          },
          issuedAt: Date.now(),
        },
        { resultSchema: createSessionResultSchema, timeoutMs: 15_000 },
      );

      zcodeSessionId = created.result?.sessionId ?? created.ack?.result?.sessionId ?? null;
      if (!zcodeSessionId) {
        throw new Error("ZCode createSession did not return a sessionId");
      }
    }

    const topic = `conversation/${zcodeSessionId}`;
    if (openingFrames.has(topic) || sessionsByTopic.has(topic)) {
      throw new Error(`ZCode conversation is already subscribed: ${topic}`);
    }
    openingTopic = topic;
    // The subscribe ACK and initial frames can arrive in the same stdout chunk.
    const pendingFrames: SessionFrame[] = [];
    openingFrames.set(topic, pendingFrames);
    if (persistedSessionId && mcpServers) {
      // V4 cold subscription cannot pass MCP configuration to the resumed runtime.
      await transport.request(
        "session/resume",
        { sessionId: persistedSessionId, mcpServers },
        {
          resultSchema: z.object({
            session: z.object({ sessionId: z.literal(persistedSessionId) }),
          }),
          timeoutMs: 30_000,
        },
      );
    }
    const history = replayHistory
      ? await subscribeToSnapshot(transport, topic, connectionId, historySnapshotFrameSchema)
      : null;
    const subscriptionId =
      history?.subscriptionId ??
      (
        await transport.request(
          "v4/conversation/subscribe",
          { topic, connectionId, clientMode: "desktop-continuous" },
          { resultSchema: subscribeAckResultSchema, timeoutMs: 15_000 },
        )
      ).ack.subscriptionId;
    openingSubscriptionId = subscriptionId;
    const olderHistory = history
      ? await readOlderHistory(transport, zcodeSessionId, history.snapshot)
      : null;
    const olderItems = olderHistory?.items ?? [];

    const agentId = input.config.env.PASEO_AGENT_ID;
    const queue =
      input.config.persist && agentId ? queuedInputs?.(agentId, zcodeSessionId) : undefined;
    const session: ActiveSession = {
      paseoSessionId: input.sessionId,
      zcodeSessionId,
      workspacePath: input.config.cwd,
      queuedInputs: queue,
      topic,
      subscriptionId,
      projection: createV4SessionProjection(
        input.sessionId,
        input.history === "replay",
        capabilities.includes("session.metrics"),
        false,
        olderHistory?.rowProjection,
      ),
      frameRecovery: createFrameRecovery(),
      childSessionIds: new Set(),
      settledSubagentIds: new Set(),
      failedSubagentIds: new Set(),
      ...(!persistedSessionId && input.config.title?.trim()
        ? { pendingTitle: input.config.title }
        : {}),
      ...(input.config.toolPolicy ? { toolPolicy: input.config.toolPolicy } : {}),
      autoApprovedPermissions: new Set(),
      ...(providerId ? { providerId } : {}),
      ...(!input.config.persist ? { notPersisted: true } : {}),
      // A persisted session already exists on disk in ZCode, so idle reclamation applies even when
      // reopened without replaying its history.
      ...(persistedSessionId ? { hasUserInput: true } : {}),
      ...(requestedModelId ? { model: requestedModelId } : {}),
      mode,
      planEnabled,
      ...(thinkingOption ? { thinkingOption } : {}),
      zcodeConfig: null,
    };
    sessions.set(input.sessionId, session);
    sessionsByTopic.set(topic, session);
    registeredSession = session;
    onRegistered(session);

    const persistence: ProviderPersistence = {
      version: 1,
      data: {
        zcodeSessionId,
        workspacePath: input.config.cwd,
      },
    };

    emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: input.sessionId,
      capabilities,
      restoration: "core",
      persistence,
      cwd: input.config.cwd,
    });
    if (mcpWarnings.length > 0) {
      emit({
        type: "session.notice",
        sessionId: input.sessionId,
        notice: {
          id: "zcode-mcp-config",
          severity: "warning",
          title: "Some ZCode MCP servers were not attached",
          description: mcpWarnings.join("\n"),
        },
      });
    }
    emit({
      type: "session.config",
      sessionId: input.sessionId,
      config: buildProviderConfigState(catalog, session),
    });
    for (const item of olderItems) {
      emit({ type: "timeline.item", sessionId: input.sessionId, item });
    }
    for (const frame of pendingFrames) {
      if (frame.subscriptionId === session.subscriptionId) {
        for (const event of session.projection.applyWireFrame(frame.params)) {
          emit(event);
        }
      }
    }
    syncZCodeConfig(session, getCatalog, emit);
    openingFrames.delete(topic);
    openingTopic = undefined;
    if (replayHistory) {
      const descriptors = mergeSubagentDescriptors([
        olderHistory?.subagents ?? [],
        session.projection.getSubagents(),
      ]);
      await hydrateSubsessions(session, descriptors, subsessionContext, { closeTerminal: true });
    } else {
      syncLiveSubsessions(session, subsessionContext);
    }
    if (capabilities.includes("prompt.command")) {
      await publishCommands(transport, session, emit);
    }
    if (agentId) onReady(agentId, session);
    emit({
      type: "session.ready",
      requestId: input.requestId,
      sessionId: input.sessionId,
    });
    emit({
      type: "request.completed",
      requestId: input.requestId,
    });
    if (queue && persistedSessionId) {
      // Paseo registers the reloaded agent only after the provider completes session.open.
      void reconcileQueuedInputs(transport, zcodeSessionId, queue).catch((error) => {
        console.warn("Failed to reconcile queued ZCode inputs", error);
      });
    }
  } catch (error) {
    if (registeredSession) {
      // The subscription is released below; a session kept registered could never receive a frame.
      sessions.delete(registeredSession.paseoSessionId);
      sessionsByTopic.delete(registeredSession.topic);
    }
    emit({
      type: "request.failed",
      requestId: input.requestId,
      error: {
        message: error instanceof Error ? error.message : String(error),
      },
    });
  } finally {
    if (openingTopic) {
      openingFrames.delete(openingTopic);
      if (openingSubscriptionId) {
        await unsubscribeV4(transport, openingTopic, connectionId, openingSubscriptionId);
      }
    }
  }
}
