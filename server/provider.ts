import { randomUUID } from "node:crypto";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderCatalog,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderMode,
  type ProviderModel,
  type ProviderPersistence,
  type ProviderPrompt,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import {
  createDefaultCredentialStoreDependencies,
  defaultCredentialsFilePath,
  readCredentialStore,
} from "./auth/credential-store";
import {
  attachHostReverseRpcResponders,
  buildAccountProviderConfig,
  createDefaultFetchJson,
  createProjectTokenResolver,
  detectEntitledCodingPlanFamilies,
  readBuiltinProviderConfigFile,
  resolveAccountProviderAuth,
} from "./auth/runtime-headers";
import {
  createStdioTransport,
  spawnZCodeProcessChannel,
  type ZCodeTransport,
} from "./transport/stdio";
import {
  createV4SessionProjection,
  mapPermissionResponseToV4Answer,
  type V4SessionProjection,
} from "./v4/projection";

export const ZCODE_NATIVE_PROVIDER_ID = "zcode-native";

export const DEFAULT_ZCODE_COMMAND = [
  "/usr/lib/zcode/glm/zcode.cjs",
  "app-server",
  "--stdio",
] as const;

const DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE = "/usr/lib/zcode/config/provider/zcode-builtin.json";

const SUPPORTED_CAPABILITIES = ["prompt.message", "session.persistence"] as const;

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

const frameTopicSchema = z.object({
  topic: z.string().min(1),
});

export class UnsupportedProviderProtocolError extends Error {
  constructor(versions: readonly number[]) {
    super(`Provider protocol version 1 is required (received: ${versions.join(", ") || "none"})`);
    this.name = "UnsupportedProviderProtocolError";
  }
}

export class ProviderConnectionClosedError extends Error {
  constructor() {
    super("Provider connection is closed");
    this.name = "ProviderConnectionClosedError";
  }
}

export class MissingProviderLaunchError extends Error {
  constructor() {
    super("Paseo did not supply a launch configuration for zcode-native");
    this.name = "MissingProviderLaunchError";
  }
}

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Unknown ZCode session: ${sessionId}`);
    this.name = "SessionNotFoundError";
  }
}

export interface ZCodeNativeProviderDependencies {
  createTransport?(launch: ProviderLaunch): ZCodeTransport;
  prepareTransport?(transport: ZCodeTransport, launch: ProviderLaunch): Promise<void>;
  resolveCatalog?(launch: ProviderLaunch): ProviderCatalog;
}

interface ActiveSession {
  paseoSessionId: string;
  zcodeSessionId: string;
  workspacePath: string;
  topic: string;
  subscriptionId: string;
  projection: V4SessionProjection;
}

function withBuiltinProviderConfigEnv(launch: ProviderLaunch): ProviderLaunch {
  if (launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) {
    return launch;
  }
  return {
    ...launch,
    env: {
      ...launch.env,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE,
    },
  };
}

function defaultCreateTransport(launch: ProviderLaunch): ZCodeTransport {
  const effectiveLaunch = withBuiltinProviderConfigEnv(launch);
  return createStdioTransport(spawnZCodeProcessChannel(effectiveLaunch));
}

async function defaultPrepareTransport(
  transport: ZCodeTransport,
  launch: ProviderLaunch,
): Promise<void> {
  const effectiveLaunch = withBuiltinProviderConfigEnv(launch);
  const credentialsPath = defaultCredentialsFilePath(effectiveLaunch.env);
  const storeDeps = createDefaultCredentialStoreDependencies(effectiveLaunch.env);
  const readStore = () => readCredentialStore(credentialsPath, storeDeps);

  const tokenResolver = createProjectTokenResolver({
    readStore,
    fetchJson: createDefaultFetchJson(),
  });

  attachHostReverseRpcResponders(transport, {
    resolveAccountAuth: (providerId) => resolveAccountProviderAuth(providerId, readStore()),
    resolveProjectToken: (family, options) => tokenResolver.resolve(family, options),
  });

  const builtinPath =
    effectiveLaunch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE;
  const builtinRaw = readBuiltinProviderConfigFile(builtinPath);
  const entitledFamilies = detectEntitledCodingPlanFamilies(readStore());
  const accountConfig = buildAccountProviderConfig(builtinRaw, entitledFamilies);
  if (accountConfig) {
    try {
      await transport.request("provider/updateAccountConfig", accountConfig, { timeoutMs: 10_000 });
    } catch {
      // Account config push is best-effort; sessions still open for configured API providers.
    }
  }
}

function extractPromptText(prompt: ProviderPrompt): string {
  if (prompt.input.type === "command") {
    const args = prompt.input.arguments.trim();
    return args.length > 0 ? `/${prompt.input.name} ${args}` : `/${prompt.input.name}`;
  }

  const parts: string[] = [];
  for (const item of prompt.input.content) {
    if (item.type === "text") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

function parsePersistedZCodeSessionId(persistence: ProviderPersistence | undefined): string | null {
  if (!persistence || persistence.version !== 1) {
    return null;
  }
  const parsed = persistenceDataSchema.safeParse(persistence.data);
  return parsed.success ? parsed.data.zcodeSessionId : null;
}

const DEFAULT_ZCODE_MODES: readonly ProviderMode[] = [
  { id: "plan", label: "Plan", description: "Plan without editing files or running commands" },
  { id: "build", label: "Build", description: "Default coding mode with tool approvals" },
  { id: "edit", label: "Edit", description: "Auto-approve file edits" },
  { id: "guarded", label: "Guarded", description: "Strict approval checks" },
  {
    id: "yolo",
    label: "Yolo",
    description: "Approve tool calls automatically",
    isUnattended: true,
  },
];

function defaultResolveCatalog(launch: ProviderLaunch): ProviderCatalog {
  const effectiveLaunch = withBuiltinProviderConfigEnv(launch);
  const builtinPath =
    effectiveLaunch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE;
  const builtinRaw = readBuiltinProviderConfigFile(builtinPath);
  const credentialsPath = defaultCredentialsFilePath(effectiveLaunch.env);
  const store = readCredentialStore(
    credentialsPath,
    createDefaultCredentialStoreDependencies(effectiveLaunch.env),
  );
  const entitled = detectEntitledCodingPlanFamilies(store);
  const accountConfig = buildAccountProviderConfig(builtinRaw, entitled);

  const seenModels = new Set<string>();
  const models: ProviderModel[] = [];

  if (accountConfig) {
    const providerEntries = Object.entries(accountConfig.providers);
    const entitledEntries = providerEntries.filter(([, cfg]) => cfg.access.entitled);
    const sourceEntries = entitledEntries.length > 0 ? entitledEntries : providerEntries;
    for (const [, cfg] of sourceEntries) {
      for (const modelId of cfg.builtinModelIds ?? []) {
        if (!seenModels.has(modelId)) {
          seenModels.add(modelId);
          models.push({
            id: modelId,
            label: modelId,
            ...(models.length === 0 ? { isDefault: true } : {}),
          });
        }
      }
    }
  }

  return {
    models,
    modes: DEFAULT_ZCODE_MODES,
    ...(models[0] ? { defaultModel: models[0].id } : {}),
    defaultMode: "build",
  };
}

export function createZCodeNativeProvider(
  deps: ZCodeNativeProviderDependencies = {},
): ProviderRegistration {
  const createTransport = deps.createTransport ?? defaultCreateTransport;
  const prepareTransport = deps.prepareTransport ?? defaultPrepareTransport;
  const resolveCatalog = deps.resolveCatalog ?? defaultResolveCatalog;

  return {
    id: ZCODE_NATIVE_PROVIDER_ID,
    label: "ZCode Native",
    description: "Native ZCode provider connecting directly to ZCode app-server over stdio",
    icon: "icon.svg",
    command: DEFAULT_ZCODE_COMMAND,
    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new UnsupportedProviderProtocolError(request.versions);
      }
      const launch = request.launch;
      if (!launch) {
        throw new MissingProviderLaunchError();
      }
      const capabilities = negotiateProviderCapabilities(
        request.capabilities,
        SUPPORTED_CAPABILITIES,
      );
      const transport = createTransport(launch);
      await prepareTransport(transport, launch);
      return createConnection(transport, capabilities, () => resolveCatalog(launch));
    },
  };
}

function createConnection(
  transport: ZCodeTransport,
  capabilities: readonly string[],
  getCatalog: () => ProviderCatalog,
): ProviderConnection {
  const connectionId = `paseo-conn-${randomUUID()}`;
  const clientId = `paseo-client-${randomUUID()}`;
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, ActiveSession>();
  const sessionsByTopic = new Map<string, ActiveSession>();
  let closed = false;

  function emit(event: ProviderEvent): void {
    if (closed) {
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
    const session = sessionsByTopic.get(topicParsed.data.topic);
    if (!session) {
      return;
    }
    const events = session.projection.applyWireFrame(notification.params);
    for (const event of events) {
      emit(event);
    }
  });

  const offClose = transport.onClose((error) => {
    for (const session of Array.from(sessions.values())) {
      emit({
        type: "session.closed",
        sessionId: session.paseoSessionId,
        ...(error ? { error: { message: error.message } } : {}),
      });
    }
    sessions.clear();
    sessionsByTopic.clear();
  });

  async function handleSessionOpen(
    input: Extract<ProviderInput, { type: "session.open" }>,
  ): Promise<void> {
    try {
      let zcodeSessionId = parsePersistedZCodeSessionId(input.persistence);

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
      const subscribed = await transport.request(
        "v4/conversation/subscribe",
        {
          topic,
          connectionId,
          clientMode: "desktop-continuous",
        },
        { resultSchema: subscribeAckResultSchema, timeoutMs: 15_000 },
      );

      const session: ActiveSession = {
        paseoSessionId: input.sessionId,
        zcodeSessionId,
        workspacePath: input.config.cwd,
        topic,
        subscriptionId: subscribed.ack.subscriptionId,
        projection: createV4SessionProjection(input.sessionId),
      };
      sessions.set(input.sessionId, session);
      sessionsByTopic.set(topic, session);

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
      emit({
        type: "session.ready",
        requestId: input.requestId,
        sessionId: input.sessionId,
      });
      emit({
        type: "request.completed",
        requestId: input.requestId,
      });
    } catch (error) {
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: {
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  async function handleSessionPrompt(
    input: Extract<ProviderInput, { type: "session.prompt" }>,
  ): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (!session) {
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: {
          type: "failed",
          error: { message: `Unknown session: ${input.sessionId}` },
        },
      });
      return;
    }

    try {
      const text = extractPromptText(input.prompt);
      const state = session.projection.getState();
      await transport.request(
        "v4/command",
        {
          commandId: input.prompt.clientMessageId,
          clientId,
          sessionId: session.zcodeSessionId,
          ...(state.revision > 0 ? { baseRevision: state.revision } : {}),
          ...(state.logEpoch ? { baseLogEpoch: state.logEpoch } : {}),
          type: "sendText",
          payload: {
            text,
            ...(input.prompt.delivery === "steer" ? { requestedDelivery: "guide" } : {}),
          },
          issuedAt: Date.now(),
        },
        { timeoutMs: 15_000 },
      );

      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "turn", turnId: input.prompt.clientMessageId },
      });
    } catch (error) {
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: {
          type: "failed",
          error: { message: error instanceof Error ? error.message : String(error) },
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

  async function handleSessionPermission(
    input: Extract<ProviderInput, { type: "session.permission" }>,
  ): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (!session) {
      return;
    }

    const actions = session.projection.getPermissionActions(input.permissionId);
    const payload = mapPermissionResponseToV4Answer(input.permissionId, actions, input.response);

    try {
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
        { timeoutMs: 10_000 },
      );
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
      try {
        await transport.request(
          "v4/conversation/unsubscribe",
          {
            topic: session.topic,
            subscriptionId: session.subscriptionId,
            connectionId,
          },
          { timeoutMs: 5_000 },
        );
      } catch {
        // Best-effort unsubscribe during close.
      }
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
      case "session.open":
        void handleSessionOpen(input);
        return;
      case "session.prompt":
        void handleSessionPrompt(input);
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
      listeners.clear();
      await transport.close();
    },
  };
}
