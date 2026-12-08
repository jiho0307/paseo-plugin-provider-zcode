import type {
  ProviderCatalog,
  ProviderLaunch,
  ProviderMode,
  ProviderModel,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import { detectEntitledCodingPlanFamilies } from "./auth/account";
import { keyFingerprint } from "./auth/credential-crypto";
import { createDefaultCredentialStoreDependencies } from "./auth/credential-keyring";
import {
  defaultCredentialsFilePath,
  readCredentialStoreWithOsKey,
  type CredentialStoreDependencies,
} from "./auth/credential-store";
import { installationForLaunch } from "./install";
import {
  readBuiltinProviderConfigFile,
  readPersonalProviderConfigFile,
  resolveBuiltinModelCatalog,
} from "./auth/provider-config";
import {
  localBuiltinConfigSources,
  resolveBuiltinConfig,
  type BuiltinConfigSources,
} from "./builtin-config";
import { personalProviderConfigFilePath } from "./launch";

// Mirrors the permission modes and labels the ZCode desktop app exposes; it hides "edit". Paseo
// derives the permission tier of a mode from its color only until 2027-06, so each names its own.
export const DEFAULT_ZCODE_MODES: readonly ProviderMode[] = [
  {
    id: "build",
    label: "Ask before changes",
    description: "Ask before file changes.",
    icon: "Shield",
    colorTier: "safe",
    permissionTier: "safe",
  },
  {
    id: "guarded",
    label: "Autonomous mode",
    description: "Ask when there's risk",
    icon: "ShieldCheck",
    colorTier: "moderate",
    permissionTier: "moderate",
  },
  {
    id: "yolo",
    label: "Full access",
    description: "Run with fewer confirmations.",
    icon: "ShieldOff",
    colorTier: "dangerous",
    permissionTier: "dangerous",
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

/** Where a catalogue reads the files of ZCode from, and the credentials of a launch with. */
export interface CatalogSources {
  /** Finds the built-in provider configuration of a launch, or the file its environment names. */
  builtin: BuiltinConfigSources;
  readBuiltinProviderConfigFile(filePath: string): unknown;
  readPersonalProviderConfigFile(filePath: string): unknown;
  /** The readers of the credentials of a launch, which the key of the OS keyring is read with. */
  storeDependencies(launch: ProviderLaunch): CredentialStoreDependencies;
}

const localCatalogSources: CatalogSources = {
  builtin: localBuiltinConfigSources,
  readBuiltinProviderConfigFile,
  readPersonalProviderConfigFile,
  storeDependencies(launch) {
    return createDefaultCredentialStoreDependencies(launch.env, installationForLaunch(launch));
  },
};

/**
 * The fingerprint of the OS keyring key on hand for the credentials of a launch, or null when none
 * was loaded or ZCode reset the directory since. It never waits on the OS keyring.
 */
export function defaultOsKeyFingerprint(
  launch: ProviderLaunch,
  sources: CatalogSources = localCatalogSources,
): string | null {
  const key = sources
    .storeDependencies(launch)
    .resolvedOsKey(defaultCredentialsFilePath(launch.env));
  return key ? keyFingerprint(key) : null;
}

export function defaultResolveCatalog(
  launch: ProviderLaunch,
  sources: CatalogSources = localCatalogSources,
): ProviderCatalog {
  const builtinPath = resolveBuiltinConfig(launch, sources.builtin).path;
  const builtinRaw = sources.readBuiltinProviderConfigFile(builtinPath);
  const credentialsPath = defaultCredentialsFilePath(launch.env);
  const storeDeps = sources.storeDependencies(launch);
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
    sources.readPersonalProviderConfigFile(personalProviderConfigFilePath(launch.env)),
  );

  const models: ProviderModel[] = builtinModels.map((entry, index) => {
    const thinkingOptions = buildThinkingOptions(
      entry.reasoningLevels,
      entry.defaultReasoningLevel,
    );
    return {
      id: entry.modelId,
      label: entry.modelId,
      // Paseo shows the id again beside the label of a model that has no description.
      ...(entry.providerName !== undefined ? { description: entry.providerName } : {}),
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
