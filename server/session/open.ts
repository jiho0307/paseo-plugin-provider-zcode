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
import { ZCodeRpcError, type ZCodeTransport } from "../transport/stdio";
import { historySnapshotFrameSchema, readOlderHistory } from "../v4/history";
import { createV4SessionProjection } from "../v4/projection";
import { subscribeToSnapshot, unsubscribeV4 } from "../v4/subscription";
import {
  listUntrustedWorkspaceServers,
  workspaceMcpTrustRequest,
  type UntrustedWorkspaceServer,
} from "../workspace-mcp-trust";
import {
  buildProviderConfigState,
  buildZCodeModelSelection,
  extractZCodeProviderId,
  parsePlanModeChange,
  syncZCodeConfig,
  UnavailableZCodeModelError,
} from "./configuration";
import { ZCODE_CRON_TOOL_DENYLIST, type ActiveSession, type SessionFrame } from "./state";
import { applySessionFrame, createFrameRecovery, type FrameRecoveryContext } from "./recovery";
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
  session: z.object({ sessionId: z.string().min(1) }),
});

// ZCode's answer for a session whose runtime it failed to release, which no request clears.
const recoveryRequiredSchema = z.object({ code: z.literal("recoveryRequired") });

export class ZCodeSessionRecoveryRequiredError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "ZCode cannot open this session again until its process restarts, because it failed to release the session earlier. Reload the plugin with `paseo plugin reload paseo-plugin-provider-zcode` while no other ZCode agent is working, because the reload ends their sessions too.",
      options,
    );
    this.name = "ZCodeSessionRecoveryRequiredError";
  }
}

function asRecoveryRequired(error: unknown): unknown {
  return error instanceof ZCodeRpcError && recoveryRequiredSchema.safeParse(error.data).success
    ? new ZCodeSessionRecoveryRequiredError({ cause: error })
    : error;
}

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
  connectionId: string;
  capabilities: readonly string[];
  getCatalog: () => ProviderCatalog;
  loadMcpConfig: (cwd: string) => ZCodeMcpConfig;
  sessions: Map<string, ActiveSession>;
  sessionsByTopic: Map<string, ActiveSession>;
  openingFrames: Map<string, SessionFrame[]>;
  subsessionContext: SubsessionContext;
  frameRecovery: FrameRecoveryContext;
  queuedInputs?: QueuedInputsFactory;
  /** ZCode sessions closed before their first input, which ZCode no longer has. */
  discardedSessionIds: ReadonlySet<string>;
  /** Called once the session takes its frames, before Paseo is told that it opened. */
  onRegistered(session: ActiveSession): void;
  onReady(agentId: string, session: ActiveSession): void;
  emit: (event: ProviderEvent) => void;
}

function enabledLocalMcpServers(loadMcpConfig: (cwd: string) => ZCodeMcpConfig, cwd: string) {
  const local = loadMcpConfig(cwd);
  return local.enabled ? local.servers : undefined;
}

export async function openSession(
  input: Extract<ProviderInput, { type: "session.open" }>,
  {
    transport,
    connectionId,
    capabilities,
    getCatalog,
    loadMcpConfig,
    sessions,
    sessionsByTopic,
    openingFrames,
    subsessionContext,
    frameRecovery,
    queuedInputs,
    discardedSessionIds,
    onRegistered,
    onReady,
    emit,
  }: OpenSessionContext,
): Promise<void> {
  let openingTopic: string | undefined;
  let openingPendingFrames: SessionFrame[] | undefined;
  let subscribedTopic: string | undefined;
  let openingSubscriptionId: string | undefined;
  let registeredSession: ActiveSession | undefined;
  let keepSubscription = false;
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
    const handleSessionId = parsePersistedZCodeSessionId(input.persistence);
    // Paseo reopens a session it closed from the same handle. One discarded before its first
    // input held nothing, so a new session is what it was.
    const persistedSessionId =
      handleSessionId && !discardedSessionIds.has(handleSessionId) ? handleSessionId : null;
    let zcodeSessionId = persistedSessionId;
    const replayHistory = zcodeSessionId !== null && input.history === "replay";
    const { servers: mcpServers, warnings: mcpWarnings } = mergeSessionMcpServers(
      input.config.mcpServers,
      () => loadMcpConfig(input.config.cwd),
    );

    if (!zcodeSessionId) {
      // V3 `session/create`, because V4 `createSession` has no tool exclusion and a later
      // `session/resume` cannot add one to the runtime it already started.
      const created = await transport.request(
        "session/create",
        {
          workspace: { workspacePath: input.config.cwd, workspaceKey: input.config.cwd },
          mode,
          ...(modelSelection ? { model: modelSelection } : {}),
          ...(thinkingOption ? { thoughtLevel: thinkingOption } : {}),
          // V3 `session/create` stores a new session at once unless it is told to wait. The V4
          // `createSession` it replaces made a draft, which ZCode stores from its first input on.
          // That is why a session without input is never ended for its idle time.
          persistence: "deferred",
          ...(mcpServers ? { mcpServers } : {}),
          toolDenylist: ZCODE_CRON_TOOL_DENYLIST,
        },
        { resultSchema: createSessionResultSchema, timeoutMs: 15_000 },
      );
      zcodeSessionId = created.session.sessionId;
    }

    const topic = `conversation/${zcodeSessionId}`;
    if (openingFrames.has(topic) || sessionsByTopic.has(topic)) {
      throw new Error(`ZCode conversation is already subscribed: ${topic}`);
    }
    openingTopic = topic;
    subscribedTopic = topic;
    // The subscribe ACK and initial frames can arrive in the same stdout chunk.
    const pendingFrames: SessionFrame[] = [];
    openingPendingFrames = pendingFrames;
    openingFrames.set(topic, pendingFrames);
    if (persistedSessionId) {
      // A V4 cold subscription cannot pass MCP servers or the tool exclusion, which ZCode does not
      // store, to the resumed runtime.
      await transport
        .request(
          "session/resume",
          {
            sessionId: persistedSessionId,
            ...(mcpServers ? { mcpServers } : {}),
            toolDenylist: ZCODE_CRON_TOOL_DENYLIST,
          },
          {
            resultSchema: z.object({
              session: z.object({ sessionId: z.literal(persistedSessionId) }),
            }),
            timeoutMs: 30_000,
          },
        )
        .catch((error: unknown) => {
          throw asRecoveryRequired(error);
        });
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
    const canAskTrust = capabilities.includes("permission");
    const trustCheckServers =
      mcpServers ??
      (Object.keys(input.config.mcpServers).length === 0
        ? enabledLocalMcpServers(loadMcpConfig, input.config.cwd)
        : undefined);
    let untrusted: UntrustedWorkspaceServer[] = [];
    if (trustCheckServers?.some(({ scope }) => scope === "workspace")) {
      // ZCode alone records that trust, which is why the session asks its user for it. A ZCode that
      // cannot answer must not keep the session from opening.
      untrusted = await listUntrustedWorkspaceServers(
        transport,
        input.config.cwd,
        trustCheckServers,
      ).catch((error: unknown) => {
        console.warn("Failed to read which ZCode workspace MCP servers wait for trust", error);
        return [];
      });
      for (const { name, workspaceTrust } of untrusted) {
        mcpWarnings.push(
          `Workspace MCP server "${name}" was not attached because ZCode does not trust it for this folder yet. ${
            workspaceTrust && canAskTrust
              ? "Trust it in the trust request of this session"
              : "Approve it in ZCode, then reopen the session"
          }`,
        );
      }
    }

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
      ...(persistedSessionId ? { storedInZCode: true } : {}),
      ...(requestedModelId ? { model: requestedModelId } : {}),
      mode,
      planEnabled,
      ...(thinkingOption ? { thinkingOption } : {}),
      zcodeConfig: null,
    };
    sessions.set(input.sessionId, session);
    sessionsByTopic.set(topic, session);
    registeredSession = session;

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
    for (const { item, timestamp } of olderItems) {
      emit({
        type: "timeline.item",
        sessionId: input.sessionId,
        item,
        ...(timestamp ? { timestamp } : {}),
      });
    }
    for (const frame of pendingFrames) {
      if (frame.subscriptionId === session.subscriptionId) {
        for (const event of applySessionFrame(session, frame.params, frameRecovery)) {
          emit(event);
        }
      }
    }
    syncZCodeConfig(session, getCatalog, emit);
    if (openingFrames.get(topic) === pendingFrames) {
      openingFrames.delete(topic);
    }
    openingTopic = undefined;
    openingPendingFrames = undefined;
    if (replayHistory) {
      const descriptors = mergeSubagentDescriptors([
        olderHistory?.subagents ?? [],
        session.projection.getSubagents(),
      ]);
      await hydrateSubsessions(session, descriptors, subsessionContext, { closeTerminal: true });
    } else {
      syncLiveSubsessions(session, subsessionContext);
    }
    if (sessions.get(input.sessionId) !== session) {
      throw new Error(`ZCode session closed while opening: ${input.sessionId}`);
    }
    if (capabilities.includes("prompt.command")) {
      await publishCommands(
        transport,
        session,
        emit,
        () => sessions.get(input.sessionId) === session,
      );
    }
    if (sessions.get(input.sessionId) !== session) {
      throw new Error(`ZCode session closed while opening: ${input.sessionId}`);
    }
    keepSubscription = true;
    onRegistered(session);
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
    const asked = canAskTrust
      ? untrusted.filter((server) => server.workspaceTrust !== undefined)
      : [];
    if (asked.length > 0) {
      // Last, so that the session is open and ready by the time its request can be answered.
      session.untrustedWorkspaceMcp = asked;
      emit(workspaceMcpTrustRequest(input.sessionId, asked));
    }
    if (queue && persistedSessionId) {
      // Paseo registers the reloaded agent only after the provider completes session.open.
      void reconcileQueuedInputs(transport, zcodeSessionId, queue).catch((error) => {
        console.warn("Failed to reconcile queued ZCode inputs", error);
      });
    }
  } catch (error) {
    if (registeredSession) {
      // The subscription is released below; a session kept registered could never receive a frame.
      if (sessions.get(registeredSession.paseoSessionId) === registeredSession) {
        sessions.delete(registeredSession.paseoSessionId);
      }
      if (sessionsByTopic.get(registeredSession.topic) === registeredSession) {
        sessionsByTopic.delete(registeredSession.topic);
      }
    }
    emit({
      type: "request.failed",
      requestId: input.requestId,
      error: {
        message: error instanceof Error ? error.message : String(error),
      },
    });
  } finally {
    if (openingTopic && openingFrames.get(openingTopic) === openingPendingFrames) {
      openingFrames.delete(openingTopic);
    }
    if (!keepSubscription && subscribedTopic && openingSubscriptionId) {
      await unsubscribeV4(transport, subscribedTopic, connectionId, openingSubscriptionId);
    }
  }
}
