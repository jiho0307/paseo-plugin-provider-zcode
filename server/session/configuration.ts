import { randomUUID } from "node:crypto";
import type {
  ProviderCatalog,
  ProviderConfigState,
  ProviderEvent,
  ProviderInput,
  ProviderModel,
  ProviderOptionControl,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import { VALID_ZCODE_MODES } from "../catalog";
import type { ZCodeTransport } from "../transport/stdio";
import type { ActiveSession } from "./state";

// ZCode keeps plan mode as a flag next to the permission mode, so Paseo shows it as a toggle.
const PLAN_MODE_OPTION_KEY = "plan_mode";

const PLAN_MODE_CONTROL: ProviderOptionControl = {
  type: "toggle",
  key: PLAN_MODE_OPTION_KEY,
  label: "Plan mode",
  description: "Plan before editing.",
  icon: "ListTodo",
  defaultValue: false,
};

export class UnavailableZCodeModelError extends Error {
  constructor(model: string) {
    super(`ZCode model is unavailable for the configured account: ${model}`);
    this.name = "UnavailableZCodeModelError";
  }
}

export function extractZCodeProviderId(model: ProviderModel | undefined): string | undefined {
  const value = model?.metadata?.zcodeProviderId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function buildZCodeModelSelection(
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

/** The thinking levels Paseo offers for a model: its own, or those of the catalogue when it names none. */
export function resolveThinkingOptionsForModel(
  catalog: ProviderCatalog,
  modelId: string | undefined,
): readonly ProviderThinkingOption[] {
  const matched = catalog.models.find((entry) => entry.id === modelId);
  if (matched?.thinkingOptions) {
    return matched.thinkingOptions;
  }
  return catalog.thinkingOptions ?? [];
}

export function buildProviderConfigState(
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

export function parsePlanModeChange(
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

export function syncZCodeConfig(
  session: ActiveSession,
  getCatalog: () => ProviderCatalog,
  emit: (event: ProviderEvent) => void,
): void {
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

export async function configureSession(
  input: Extract<ProviderInput, { type: "session.configure" }>,
  session: ActiveSession | undefined,
  {
    transport,
    clientId,
    getCatalog,
    emit,
  }: {
    transport: ZCodeTransport;
    clientId: string;
    getCatalog: () => ProviderCatalog;
    emit: (event: ProviderEvent) => void;
  },
): Promise<void> {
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
    const thinkingChanged = changes.thinkingOption !== undefined && changes.thinkingOption !== null;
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
