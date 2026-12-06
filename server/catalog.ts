import type {
  ProviderCatalog,
  ProviderLaunch,
  ProviderMode,
  ProviderModel,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import { detectEntitledCodingPlanFamilies } from "./auth/account";
import {
  createDefaultCredentialStoreDependencies,
  defaultCredentialsFilePath,
  readCredentialStoreWithOsKey,
} from "./auth/credential-store";
import { installationForLaunch } from "./install";
import {
  readBuiltinProviderConfigFile,
  readPersonalProviderConfigFile,
  resolveBuiltinModelCatalog,
} from "./auth/provider-config";
import { resolveBuiltinConfig } from "./builtin-config";
import { personalProviderConfigFilePath } from "./launch";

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

export const VALID_ZCODE_MODES = new Set(DEFAULT_ZCODE_MODES.map(({ id }) => id));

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

export function defaultResolveCatalog(launch: ProviderLaunch): ProviderCatalog {
  const builtinPath = resolveBuiltinConfig(launch).path;
  const builtinRaw = readBuiltinProviderConfigFile(builtinPath);
  const credentialsPath = defaultCredentialsFilePath(launch.env);
  const storeDeps = createDefaultCredentialStoreDependencies(
    launch.env,
    installationForLaunch(launch),
  );
  // Preparing a transport reads the key before a catalog is asked for, so the key is on hand here.
  // A catalog never waits on the OS keyring, which may be waiting for a person.
  const store = readCredentialStoreWithOsKey(
    credentialsPath,
    storeDeps,
    storeDeps.resolvedOsKey(credentialsPath) ?? null,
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
