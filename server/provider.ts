import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderCatalog,
  type ProviderConfigState,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderMode,
  type ProviderModel,
  type ProviderOptionControl,
  type ProviderPersistence,
  type ProviderPrompt,
  type ProviderRegistration,
  type ProviderThinkingOption,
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
  readPersonalProviderConfigFile,
  resolveAccountProviderAuth,
  resolveBuiltinModelCatalog,
} from "./auth/runtime-headers";
import { renderPromptAttachmentAsText } from "./prompt-attachments";
import {
  createStdioTransport,
  spawnZCodeProcessChannel,
  type ZCodeTransport,
} from "./transport/stdio";
import {
  createV4SessionProjection,
  mapPermissionResponseToV4Answer,
  type V4SessionConfig,
  type V4SessionProjection,
} from "./v4/projection";
import {
  loadLocalZCodeMcpConfig,
  mergeSessionMcpServers,
  type ZCodeMcpConfig,
} from "./mcp-servers";

import { readSessionsIndex } from "./v4/sessions-index";
import { historySnapshotFrameSchema, readOlderHistory } from "./v4/history";
import { subscribeToSnapshot, unsubscribeV4 } from "./v4/subscription";

export const ZCODE_NATIVE_PROVIDER_ID = "zcode";

export const DEFAULT_ZCODE_COMMAND = [
  "/usr/lib/zcode/glm/zcode.cjs",
  "app-server",
  "--stdio",
] as const;

const DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE = "/usr/lib/zcode/config/provider/zcode-builtin.json";

const SUPPORTED_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.steer",
  "session.persistence",
  "session.list",
  "session.configure",
  "permission",
] as const;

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

const promptAckSchema = z.object({
  status: z.enum(["accepted", "rejected", "stale", "duplicate", "noop", "failed"]),
  reasonCode: z.string().optional(),
  message: z.string().optional(),
  result: z.object({ type: z.string(), delivery: z.string().optional() }).optional(),
});

const workspacePresentationSchema = z.object({
  slashCommands: z.array(
    z.object({
      name: z.string().min(1),
      description: z.string(),
      inputHint: z.string().optional(),
    }),
  ),
});

const frameTopicSchema = z.object({
  topic: z.string().min(1),
  subscriptionId: z.string().min(1),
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
    super(`Paseo did not supply a launch configuration for ${ZCODE_NATIVE_PROVIDER_ID}`);
    this.name = "MissingProviderLaunchError";
  }
}

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Unknown ZCode session: ${sessionId}`);
    this.name = "SessionNotFoundError";
  }
}

class UnavailableZCodeModelError extends Error {
  constructor(model: string) {
    super(`ZCode model is unavailable for the configured account: ${model}`);
    this.name = "UnavailableZCodeModelError";
  }
}

export interface ZCodeNativeProviderDependencies {
  accessBuiltinConfig?(path: string, mode: number): Promise<void>;
  runVersionCommand?: typeof execCommand;
  createTransport?(launch: ProviderLaunch): ZCodeTransport;
  prepareTransport?(transport: ZCodeTransport, launch: ProviderLaunch): Promise<void>;
  resolveCatalog?(launch: ProviderLaunch): ProviderCatalog;
  loadMcpConfig?(cwd: string, launch: ProviderLaunch): ZCodeMcpConfig;
  imageStaging?: ImageStaging;
}

/** Local files that carry inline prompt images to ZCode, which accepts attachments only by path. */
export interface ImageStaging {
  /** Writes a base64 image to disk and returns its absolute path. */
  stage(data: string, mimeType: string): Promise<string>;
  remove(path: string): Promise<void>;
}

interface ActiveSession {
  paseoSessionId: string;
  zcodeSessionId: string;
  workspacePath: string;
  topic: string;
  subscriptionId: string;
  projection: V4SessionProjection;
  providerId?: string;
  model?: string;
  mode: string;
  planEnabled: boolean;
  thinkingOption?: string;
  /** The last ZCode session config seen in frames, to detect changes made inside ZCode. */
  zcodeConfig: V4SessionConfig | null;
}

export function personalProviderConfigFilePath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return (
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() ||
    join(env.ZCODE_DATA_BASE_DIR?.trim() || homedir(), ".zcode", "v2", "provider_config.json")
  );
}

function withBuiltinProviderConfigEnv(launch: ProviderLaunch): ProviderLaunch {
  return {
    ...launch,
    env: {
      ...launch.env,
      // ZCode uses the supplied builtin path for its revision only when both paths are explicit.
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtinProviderConfigPath(launch),
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personalProviderConfigFilePath(launch.env),
    },
  };
}

function builtinProviderConfigPath(launch: ProviderLaunch): string {
  return (
    launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim() || DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE
  );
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

  const builtinPath = builtinProviderConfigPath(launch);
  const builtinRaw = readBuiltinProviderConfigFile(builtinPath);
  const entitledFamilies = detectEntitledCodingPlanFamilies(readStore());
  const accountConfig = buildAccountProviderConfig(builtinRaw, builtinPath, entitledFamilies);
  if (accountConfig) {
    try {
      await transport.request("provider/updateAccountConfig", accountConfig, { timeoutMs: 10_000 });
    } catch {
      // Account config push is best-effort; sessions still open for configured API providers.
    }
  }
}

interface ZCodeAttachmentRef {
  ref: string;
  fileName: string;
  mime: string;
  bytes: number;
}

const defaultImageStaging: ImageStaging = {
  async stage(data, mimeType) {
    const dir = join(tmpdir(), "paseo-zcode-attachments");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${randomUUID()}.${mimeType.split("/")[1]?.split(/[+;]/)[0] ?? "bin"}`);
    await writeFile(path, Buffer.from(data, "base64"), { flag: "wx", mode: 0o600 });
    return path;
  },
  async remove(path) {
    await rm(path, { force: true });
  },
};

async function buildPromptInput(
  prompt: ProviderPrompt,
  stageImage: (data: string, mimeType: string) => Promise<string>,
): Promise<{ text: string; attachments: ZCodeAttachmentRef[] }> {
  if (prompt.input.type === "command") {
    const args = prompt.input.arguments.trim();
    return {
      text: args.length > 0 ? `/${prompt.input.name} ${args}` : `/${prompt.input.name}`,
      attachments: [],
    };
  }

  const parts: string[] = [];
  const attachments: ZCodeAttachmentRef[] = [];
  for (const item of prompt.input.content) {
    if (item.type === "image") {
      const path = await stageImage(item.data, item.mimeType);
      attachments.push({
        ref: path,
        fileName: basename(path),
        mime: item.mimeType,
        bytes: Buffer.byteLength(item.data, "base64"),
      });
    } else if (item.type === "uploaded_file") {
      attachments.push({
        ref: item.path,
        fileName: item.fileName,
        mime: item.mimeType,
        bytes: item.size,
      });
    } else {
      parts.push(renderPromptAttachmentAsText(item));
    }
  }
  return { text: parts.join("\n\n"), attachments };
}

function parsePersistedZCodeSessionId(persistence: ProviderPersistence | undefined): string | null {
  if (!persistence || persistence.version !== 1) {
    return null;
  }
  const parsed = persistenceDataSchema.safeParse(persistence.data);
  return parsed.success ? parsed.data.zcodeSessionId : null;
}

// Mirrors the permission modes and labels the ZCode desktop app exposes; it hides "edit".
export const DEFAULT_ZCODE_MODES: readonly ProviderMode[] = [
  {
    id: "build",
    label: "Ask before changes",
    description: "Ask before file changes.",
    icon: "Shield",
    colorTier: "safe",
  },
  {
    id: "guarded",
    label: "Autonomous mode",
    description: "Ask when there's risk",
    icon: "ShieldCheck",
    colorTier: "moderate",
  },
  {
    id: "yolo",
    label: "Full access",
    description: "Run with fewer confirmations.",
    icon: "ShieldOff",
    colorTier: "dangerous",
    isUnattended: true,
  },
];

const VALID_ZCODE_MODES = new Set(DEFAULT_ZCODE_MODES.map(({ id }) => id));

// ZCode keeps plan mode as a flag next to the permission mode, so Paseo shows it as a toggle.
const PLAN_MODE_OPTION_KEY = "plan_mode";

const PLAN_MODE_CONTROL: ProviderOptionControl = {
  type: "toggle",
  key: PLAN_MODE_OPTION_KEY,
  label: "Plan mode",
  description: "Plan before editing.",
  icon: "lightbulb",
  defaultValue: false,
};

function formatThinkingLabel(level: string): string {
  if (level.length === 0) {
    return level;
  }
  return level.charAt(0).toUpperCase() + level.slice(1);
}

function buildThinkingOptions(
  levels: readonly string[],
  defaultLevel: string | undefined,
): ProviderThinkingOption[] {
  return levels.map((id) => ({
    id,
    label: formatThinkingLabel(id),
    ...(id === defaultLevel ? { isDefault: true } : {}),
  }));
}

function extractZCodeProviderId(model: ProviderModel | undefined): string | undefined {
  const value = model?.metadata?.zcodeProviderId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function buildZCodeModelSelection(
  providerId: string | undefined,
  modelId: string | undefined,
  thinkingOption: string | undefined,
):
  | {
      providerId: string;
      modelId: string;
      options?: { reasoningLevel: string };
    }
  | undefined {
  if (!providerId || !modelId) {
    return undefined;
  }
  return {
    providerId,
    modelId,
    ...(thinkingOption ? { options: { reasoningLevel: thinkingOption } } : {}),
  };
}

function resolveThinkingOptionsForModel(
  catalog: ProviderCatalog,
  modelId: string | undefined,
): readonly ProviderThinkingOption[] {
  const matched = catalog.models.find((entry) => entry.id === modelId);
  if (matched?.thinkingOptions) {
    return matched.thinkingOptions;
  }
  return catalog.thinkingOptions ?? [];
}

function buildProviderConfigState(
  catalog: ProviderCatalog,
  session: ActiveSession,
): ProviderConfigState {
  const thinkingOptions = resolveThinkingOptionsForModel(catalog, session.model);
  return {
    ...(session.model ? { model: session.model } : {}),
    mode: session.mode,
    ...(session.thinkingOption ? { thinkingOption: session.thinkingOption } : {}),
    models: catalog.models,
    modes: catalog.modes,
    thinkingOptions,
    controls: [PLAN_MODE_CONTROL],
    providerOptions: { [PLAN_MODE_OPTION_KEY]: session.planEnabled },
  };
}

class UnsupportedProviderOptionError extends Error {
  constructor(key: string) {
    super(`Unsupported ZCode option: ${key}`);
    this.name = "UnsupportedProviderOptionError";
  }
}

function parsePlanModeChange(
  providerOptions: Readonly<Record<string, unknown>> | undefined,
): boolean | undefined {
  let planEnabled: boolean | undefined;
  for (const [key, value] of Object.entries(providerOptions ?? {})) {
    if (key !== PLAN_MODE_OPTION_KEY || (value !== null && typeof value !== "boolean")) {
      throw new UnsupportedProviderOptionError(key);
    }
    planEnabled = value ?? false;
  }
  return planEnabled;
}

export function defaultResolveCatalog(launch: ProviderLaunch): ProviderCatalog {
  const effectiveLaunch = withBuiltinProviderConfigEnv(launch);
  const builtinPath = builtinProviderConfigPath(launch);
  const builtinRaw = readBuiltinProviderConfigFile(builtinPath);
  const credentialsPath = defaultCredentialsFilePath(effectiveLaunch.env);
  const store = readCredentialStore(
    credentialsPath,
    createDefaultCredentialStoreDependencies(effectiveLaunch.env),
  );
  const entitled = detectEntitledCodingPlanFamilies(store);
  const builtinModels = resolveBuiltinModelCatalog(
    builtinRaw,
    entitled,
    readPersonalProviderConfigFile(personalProviderConfigFilePath(launch.env)),
  );

  const models: ProviderModel[] = builtinModels.map((entry, index) => {
    const thinkingOptions = buildThinkingOptions(
      entry.reasoningLevels,
      entry.defaultReasoningLevel,
    );
    return {
      id: entry.modelId,
      label: entry.modelId,
      ...(index === 0 ? { isDefault: true } : {}),
      ...(entry.contextWindowMaxTokens !== undefined
        ? { contextWindowMaxTokens: entry.contextWindowMaxTokens }
        : {}),
      ...(thinkingOptions.length > 0 ? { thinkingOptions } : {}),
      ...(entry.defaultReasoningLevel
        ? { defaultThinkingOptionId: entry.defaultReasoningLevel }
        : {}),
      metadata: {
        zcodeProviderId: entry.providerId,
      },
    };
  });

  const firstModel = models[0];
  return {
    models,
    modes: DEFAULT_ZCODE_MODES,
    ...(firstModel?.thinkingOptions ? { thinkingOptions: firstModel.thinkingOptions } : {}),
    ...(firstModel ? { defaultModel: firstModel.id } : {}),
    defaultMode: "build",
    ...(firstModel?.defaultThinkingOptionId
      ? { defaultThinkingOption: firstModel.defaultThinkingOptionId }
      : {}),
  };
}

export function createZCodeNativeProvider(
  deps: ZCodeNativeProviderDependencies = {},
): ProviderRegistration {
  const accessBuiltinConfig = deps.accessBuiltinConfig ?? access;
  const runVersionCommand = deps.runVersionCommand ?? execCommand;
  const createTransport = deps.createTransport ?? defaultCreateTransport;
  const prepareTransport = deps.prepareTransport ?? defaultPrepareTransport;
  const resolveCatalog = deps.resolveCatalog ?? defaultResolveCatalog;
  const imageStaging = deps.imageStaging ?? defaultImageStaging;
  const loadMcpConfig =
    deps.loadMcpConfig ??
    ((cwd: string, launch: ProviderLaunch) => loadLocalZCodeMcpConfig(cwd, launch.env));

  return {
    id: ZCODE_NATIVE_PROVIDER_ID,
    label: "ZCode",
    description: "Native ZCode provider connecting directly to ZCode app-server over stdio",
    icon: "icon.svg",
    docsUrl: "https://github.com/jiho0307/paseo-plugin-provider-zcode#requirements",
    command: DEFAULT_ZCODE_COMMAND,
    async status({ launch }) {
      if (!launch) {
        return { available: false, diagnostic: "No ZCode launch command is configured" };
      }
      const path = builtinProviderConfigPath(launch);
      try {
        await accessBuiltinConfig(path, constants.R_OK);
      } catch {
        return {
          available: false,
          diagnostic: `Cannot read ZCode built-in provider configuration: ${path}`,
        };
      }
      return { available: true };
    },
    installation: {
      async inspect({ launch, signal }) {
        if (!launch?.resolved) {
          return { status: "not_installed" };
        }
        const appServerIndex = launch.args.indexOf("app-server");
        const args = appServerIndex < 0 ? launch.args : launch.args.slice(0, appServerIndex);
        const { stdout } = await runVersionCommand(launch.command, [...args, "--version"], {
          env: withBuiltinProviderConfigEnv(launch).env,
          signal,
          timeout: 10_000,
        });
        return { status: "installed", version: stdout.trim() || undefined };
      },
    },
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
      return createConnection(
        transport,
        capabilities,
        () => resolveCatalog(launch),
        (cwd) => loadMcpConfig(cwd, launch),
        imageStaging,
      );
    },
  };
}

function createConnection(
  transport: ZCodeTransport,
  capabilities: readonly string[],
  getCatalog: () => ProviderCatalog,
  loadMcpConfig: (cwd: string) => ZCodeMcpConfig,
  imageStaging: ImageStaging,
): ProviderConnection {
  const connectionId = `paseo-conn-${randomUUID()}`;
  const clientId = `paseo-client-${randomUUID()}`;
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, ActiveSession>();
  const sessionsByTopic = new Map<string, ActiveSession>();
  const openingFrames = new Map<string, Array<{ subscriptionId: string; params: unknown }>>();
  // ZCode reads a staged image once, when the turn builds its first model request, and keeps the
  // bytes in its own session store; a queued prompt may run long after sendText is acknowledged.
  // ZCode discards queued inputs when a session resumes, so files are useless once the process ends.
  const stagedImagesByTurn = new Map<string, string[]>();
  let closed = false;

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

  function emit(event: ProviderEvent): void {
    if (event.type === "session.turn" && event.state !== "started") {
      releaseStagedImages(event.turnId);
    } else if (event.type === "session.prompt_result" && event.result.type === "failed") {
      releaseStagedImages(event.clientMessageId);
    }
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
    const events = session.projection.applyWireFrame(notification.params);
    for (const event of events) {
      emit(event);
    }
    syncZCodeConfig(session);
  });

  function syncZCodeConfig(session: ActiveSession): void {
    const previous = session.zcodeConfig;
    const next = session.projection.getState().config;
    session.zcodeConfig = next;
    if (!previous || !next) {
      return;
    }

    let changed = false;
    if (next.mode !== previous.mode && VALID_ZCODE_MODES.has(next.mode)) {
      changed ||= session.mode !== next.mode;
      session.mode = next.mode;
    }
    // Only tool transitions count: ZCode keeps the last submitted plan flag in its config, which
    // lags behind a toggle the user flipped in Paseo but has not sent yet.
    if (next.planTransitionId !== null && next.planTransitionId !== previous.planTransitionId) {
      changed ||= session.planEnabled !== next.planEnabled;
      session.planEnabled = next.planEnabled;
    }
    if (changed) {
      emit({
        type: "session.config",
        sessionId: session.paseoSessionId,
        config: buildProviderConfigState(getCatalog(), session),
      });
    }
  }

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

  async function handleSessionOpen(
    input: Extract<ProviderInput, { type: "session.open" }>,
  ): Promise<void> {
    let openingTopic: string | undefined;
    let openingSubscriptionId: string | undefined;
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

      let zcodeSessionId = parsePersistedZCodeSessionId(input.persistence);
      const replayHistory = zcodeSessionId !== null && input.history === "replay";
      let mcpWarnings: string[] = [];

      if (!zcodeSessionId) {
        // ZCode accepts MCP servers only at creation; a resumed session keeps its own config.
        const { servers: mcpServers, warnings } = mergeSessionMcpServers(
          input.config.mcpServers,
          () => loadMcpConfig(input.config.cwd),
        );
        mcpWarnings = warnings;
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
      const pendingFrames: Array<{ subscriptionId: string; params: unknown }> = [];
      openingFrames.set(topic, pendingFrames);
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
      const olderItems = history
        ? await readOlderHistory(transport, zcodeSessionId, history.snapshot)
        : [];

      const session: ActiveSession = {
        paseoSessionId: input.sessionId,
        zcodeSessionId,
        workspacePath: input.config.cwd,
        topic,
        subscriptionId,
        projection: createV4SessionProjection(input.sessionId, input.history === "replay"),
        ...(providerId ? { providerId } : {}),
        ...(requestedModelId ? { model: requestedModelId } : {}),
        mode,
        planEnabled,
        ...(thinkingOption ? { thinkingOption } : {}),
        zcodeConfig: null,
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
      syncZCodeConfig(session);
      openingFrames.delete(topic);
      openingTopic = undefined;
      if (capabilities.includes("prompt.command")) {
        try {
          const { slashCommands } = await transport.request(
            "workspace/readPresentation",
            {
              workspace: {
                workspacePath: session.workspacePath,
                workspaceKey: session.workspacePath,
              },
            },
            { resultSchema: workspacePresentationSchema, timeoutMs: 5_000 },
          );
          emit({
            type: "session.commands",
            sessionId: input.sessionId,
            commands: slashCommands.map(({ name, description, inputHint }) => {
              const argumentHint = inputHint?.replace(/^\/\S+\s*/, "");
              return { name, description, ...(argumentHint ? { argumentHint } : {}) };
            }),
          });
        } catch {
          emit({
            type: "session.notice",
            sessionId: input.sessionId,
            notice: {
              id: "zcode-slash-commands",
              severity: "warning",
              title: "Could not load ZCode slash commands",
            },
          });
        }
      }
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
    } finally {
      if (openingTopic) {
        openingFrames.delete(openingTopic);
        if (openingSubscriptionId) {
          await unsubscribeV4(transport, openingTopic, connectionId, openingSubscriptionId);
        }
      }
    }
  }

  async function handleSessionConfigure(
    input: Extract<ProviderInput, { type: "session.configure" }>,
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
      const catalog = getCatalog();
      const { changes } = input;
      const modelChanged = changes.model !== undefined && changes.model !== null;
      const thinkingChanged =
        changes.thinkingOption !== undefined && changes.thinkingOption !== null;
      const modeChanged = changes.mode !== undefined && changes.mode !== null;
      const nextPlanEnabled = parsePlanModeChange(changes.providerOptions);

      if (modelChanged || thinkingChanged) {
        const nextModelId = modelChanged ? changes.model : (session.model ?? catalog.defaultModel);
        if (!nextModelId) {
          throw new Error("No ZCode model is selected");
        }
        const matchedModel = catalog.models.find((entry) => entry.id === nextModelId);
        if (!matchedModel) {
          throw new UnavailableZCodeModelError(nextModelId);
        }
        const nextProviderId = extractZCodeProviderId(matchedModel) ?? session.providerId;
        if (!nextProviderId) {
          throw new Error(`Unable to resolve ZCode provider for model: ${nextModelId}`);
        }
        const modelThinkingOptions = matchedModel?.thinkingOptions ?? [];
        let nextThinking: string | undefined;
        if (thinkingChanged) {
          if (
            modelThinkingOptions.length > 0 &&
            !modelThinkingOptions.some((opt) => opt.id === changes.thinkingOption)
          ) {
            throw new Error(
              `Unsupported thinking option "${changes.thinkingOption}" for model ${nextModelId}`,
            );
          }
          nextThinking = changes.thinkingOption ?? undefined;
        } else if (
          session.thinkingOption &&
          modelThinkingOptions.some((opt) => opt.id === session.thinkingOption)
        ) {
          nextThinking = session.thinkingOption;
        } else {
          nextThinking = matchedModel?.defaultThinkingOptionId ?? catalog.defaultThinkingOption;
        }

        await transport.request(
          "v4/command",
          {
            commandId: randomUUID(),
            clientId,
            sessionId: session.zcodeSessionId,
            type: "switchModelConfig",
            payload: {
              provider: nextProviderId,
              model: nextModelId,
              thought: nextThinking ?? "",
            },
            issuedAt: Date.now(),
          },
          { timeoutMs: 10_000 },
        );

        session.providerId = nextProviderId;
        session.model = nextModelId;
        session.thinkingOption = nextThinking;
      }

      if (modeChanged) {
        const nextMode = changes.mode;
        if (!nextMode || !VALID_ZCODE_MODES.has(nextMode)) {
          throw new Error(`Unsupported ZCode mode: ${String(nextMode)}`);
        }
        await transport.request(
          "v4/command",
          {
            commandId: randomUUID(),
            clientId,
            sessionId: session.zcodeSessionId,
            type: "switchCollaborationMode",
            payload: { mode: nextMode },
            issuedAt: Date.now(),
          },
          { timeoutMs: 10_000 },
        );
        session.mode = nextMode;
      }

      // ZCode takes the plan flag with each input, so there is no command to send here.
      if (nextPlanEnabled !== undefined) {
        session.planEnabled = nextPlanEnabled;
      }

      emit({
        type: "session.config",
        sessionId: input.sessionId,
        config: buildProviderConfigState(catalog, session),
      });
      emit({ type: "request.completed", requestId: input.requestId });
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
      const state = session.projection.getState();
      const steering = input.prompt.delivery === "steer";
      const steeredTurnId = steering ? state.activeTurnId : null;
      if (steering && !steeredTurnId) {
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "failed", error: { message: "No active ZCode turn to steer" } },
        });
        return;
      }
      const modelSelection = buildZCodeModelSelection(
        session.providerId,
        session.model,
        session.thinkingOption,
      );

      if (input.prompt.input.type === "command" && input.prompt.input.name === "compact") {
        if (input.prompt.input.arguments.trim().length > 0) {
          emit({
            type: "session.notice",
            sessionId: input.sessionId,
            notice: {
              id: "zcode-compact-instructions",
              severity: "warning",
              title: "Compaction instructions are not supported by ZCode V4",
              description: "Running /compact without custom instructions.",
            },
          });
        }
        const ack = await transport.request(
          "v4/command",
          {
            commandId: input.prompt.clientMessageId,
            clientId,
            sessionId: session.zcodeSessionId,
            ...(state.revision > 0 ? { baseRevision: state.revision } : {}),
            ...(state.logEpoch ? { baseLogEpoch: state.logEpoch } : {}),
            type: "compact",
            payload: modelSelection ? { modelSelection } : {},
            issuedAt: Date.now(),
          },
          { resultSchema: promptAckSchema, timeoutMs: 15_000 },
        );

        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result:
            ack.status === "accepted" || ack.status === "duplicate"
              ? { type: "turn", turnId: input.prompt.clientMessageId }
              : {
                  type: "failed",
                  error: {
                    ...(ack.reasonCode ? { code: ack.reasonCode } : {}),
                    message: ack.message ?? `ZCode compact ${ack.status}`,
                  },
                },
        });
        return;
      }

      const turnId = input.prompt.clientMessageId;
      // Registered per file so a failure while staging a later image still releases earlier ones.
      const { text, attachments } = await buildPromptInput(input.prompt, async (data, mimeType) => {
        const path = await imageStaging.stage(data, mimeType);
        stagedImagesByTurn.set(turnId, [...(stagedImagesByTurn.get(turnId) ?? []), path]);
        return path;
      });
      const ack = await transport.request(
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
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(steering ? { requestedDelivery: "guide" } : {}),
            ...(modelSelection ? { modelSelection } : {}),
            ...(VALID_ZCODE_MODES.has(session.mode) ? { mode: session.mode } : {}),
            planEnabled: session.planEnabled,
          },
          issuedAt: Date.now(),
        },
        { resultSchema: promptAckSchema, timeoutMs: 15_000 },
      );

      const accepted = ack.status === "accepted" || ack.status === "duplicate";
      if (
        accepted &&
        steeredTurnId &&
        attachments.length > 0 &&
        ack.result?.type === "inputAccepted" &&
        ack.result.delivery === "queue"
      ) {
        emit({
          type: "session.notice",
          sessionId: input.sessionId,
          notice: {
            id: "guide.attachmentsUnsupported",
            severity: "warning",
            title: "ZCode queued the message with attachments",
            description: "ZCode will process it in a separate turn.",
          },
        });
      }

      // ZCode already owns the input, including queued attachments. A different result
      // would make Paseo replace the running turn and submit the same message again.
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: accepted
          ? steeredTurnId
            ? { type: "steer", turnId: steeredTurnId }
            : { type: "turn", turnId }
          : {
              type: "failed",
              error: {
                ...(ack.reasonCode ? { code: ack.reasonCode } : {}),
                message: ack.message ?? `ZCode prompt ${ack.status}`,
              },
            },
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

    const request = session.projection.getPermissionRequest(input.permissionId);
    const payload = mapPermissionResponseToV4Answer(input.permissionId, request, input.response);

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
        void handleSessionOpen(input);
        return;
      case "session.configure":
        void handleSessionConfigure(input);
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
      releaseAllStagedImages();
    },
  };
}
