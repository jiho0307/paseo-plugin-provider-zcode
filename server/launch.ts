import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { resolveAccountProviderAuth, detectEntitledCodingPlanFamilies } from "./auth/account";
import {
  createDefaultCredentialStoreDependencies,
  defaultCredentialsFilePath,
  readCredentialStore,
} from "./auth/credential-store";
import { createDefaultFetchJson, createProjectTokenResolver } from "./auth/project-token";
import { buildAccountProviderConfig, readBuiltinProviderConfigFile } from "./auth/provider-config";
import { attachHostReverseRpcResponders } from "./auth/runtime-headers";
import { forwardStderrLines } from "./transport/stderr";
import {
  createStdioTransport,
  spawnZCodeProcessChannel,
  type ZCodeTransport,
} from "./transport/stdio";

export const DEFAULT_ZCODE_COMMAND = [
  "/usr/lib/zcode/glm/zcode.cjs",
  "app-server",
  "--stdio",
] as const;

const DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE = "/usr/lib/zcode/config/provider/zcode-builtin.json";

export function personalProviderConfigFilePath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return (
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() ||
    join(env.ZCODE_DATA_BASE_DIR?.trim() || homedir(), ".zcode", "v2", "provider_config.json")
  );
}

export function withBuiltinProviderConfigEnv(launch: ProviderLaunch): ProviderLaunch {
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

export function builtinProviderConfigPath(launch: ProviderLaunch): string {
  return (
    launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim() || DEFAULT_BUILTIN_PROVIDER_CONFIG_FILE
  );
}

export function defaultCreateTransport(launch: ProviderLaunch): ZCodeTransport {
  const effectiveLaunch = withBuiltinProviderConfigEnv(launch);
  const transport = createStdioTransport(spawnZCodeProcessChannel(effectiveLaunch), {
    warn: (message) => console.warn(`[zcode] ${message}`),
  });
  forwardStderrLines(transport, (line) => {
    console.error(`[zcode] ${line}`);
  });
  return transport;
}

export async function defaultPrepareTransport(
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
