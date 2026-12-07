import { addAbortListener } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { resolveAccountProviderAuth, detectEntitledCodingPlanFamilies } from "./auth/account";
import { createCredentialCipher } from "./auth/credential-cipher";
import { createDefaultCredentialStoreDependencies } from "./auth/credential-keyring";
import { defaultCredentialsFilePath, readCredentialStore } from "./auth/credential-store";
import { createDefaultFetchJson, createProjectTokenResolver } from "./auth/project-token";
import { buildAccountProviderConfig, readBuiltinProviderConfigFile } from "./auth/provider-config";
import { attachHostReverseRpcResponders } from "./auth/runtime-headers";
import { type BuiltinConfig, resolveBuiltinConfig } from "./builtin-config";
import { installationForLaunch } from "./install";
import { forwardStderrLines } from "./transport/stderr";
import { spawnZCodeProcessChannel } from "./transport/process-channel";
import { createStdioTransport, type ZCodeTransport } from "./transport/stdio";

export function personalProviderConfigFilePath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return (
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() ||
    join(env.ZCODE_DATA_BASE_DIR?.trim() || homedir(), ".zcode", "v2", "provider_config.json")
  );
}

export function withBuiltinProviderConfigEnv(
  launch: ProviderLaunch,
  config: BuiltinConfig,
): ProviderLaunch {
  return {
    ...launch,
    env: {
      ...launch.env,
      // ZCode uses the supplied builtin path for its revision only when both paths are explicit.
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: config.path,
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personalProviderConfigFilePath(launch.env),
      // Desktop labels its model requests with this version; without it the CLI names its own. A
      // version the launch names wins, as every other variable of the launch does.
      ...(config.appVersion && !launch.env.ZCODE_APP_VERSION?.trim()
        ? { ZCODE_APP_VERSION: config.appVersion }
        : {}),
    },
  };
}

export function pinBuiltinConfig(launch: ProviderLaunch, config: BuiltinConfig) {
  if (config.cachedContent === undefined) {
    return { launch: withBuiltinProviderConfigEnv(launch, config), dispose() {} };
  }

  // app-server locks and watches this path. Keep Desktop's cache read-only and pin this revision.
  const directory = mkdtempSync(join(tmpdir(), "paseo-zcode-config-"));
  const path = join(directory, "zcode-builtin.json");
  try {
    writeFileSync(path, config.cachedContent, { mode: 0o600 });
    return {
      launch: withBuiltinProviderConfigEnv(launch, { ...config, path }),
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }

  function dispose(): void {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function defaultCreateTransport(launch: ProviderLaunch): ZCodeTransport {
  const transport = createStdioTransport(spawnZCodeProcessChannel(launch), {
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
  {
    startupDeadline = AbortSignal.timeout(15_000),
    readStore: readCredentials,
    readBuiltin = readBuiltinProviderConfigFile,
    resolveBuiltin = resolveBuiltinConfig,
    fetchJson = createDefaultFetchJson(),
  }: {
    startupDeadline?: AbortSignal;
    readStore?: () => Promise<Record<string, string>>;
    readBuiltin?: typeof readBuiltinProviderConfigFile;
    resolveBuiltin?: typeof resolveBuiltinConfig;
    fetchJson?: (url: string, init: RequestInit) => Promise<unknown>;
  } = {},
): Promise<void> {
  const credentialsPath = defaultCredentialsFilePath(launch.env);
  const storeDeps = createDefaultCredentialStoreDependencies(
    launch.env,
    installationForLaunch(launch),
  );
  function readStore(): Promise<Record<string, string>> {
    return readCredentials ? readCredentials() : readCredentialStore(credentialsPath, storeDeps);
  }

  const builtin = resolveBuiltin(launch);
  const tokenResolver = createProjectTokenResolver({
    readStore,
    fetchJson,
    // ZCode Desktop names its own version when it asks for a token, which is asked for in its place.
    clientVersion: builtin.appVersion,
  });

  function warn(message: string): void {
    console.warn(`[zcode] ${message}`);
  }
  const credentialCipher = createCredentialCipher(credentialsPath, storeDeps, warn);
  attachHostReverseRpcResponders(transport, {
    resolveAccountAuth: async (providerId) =>
      resolveAccountProviderAuth(providerId, await readStore()),
    resolveProjectToken: (family, options) => tokenResolver.resolve(family, options),
    runCredentialCipher: ({ operation, value }) => credentialCipher.run(operation, value),
    warn,
  });

  const builtinPath = builtin.path;
  const builtinRaw = readBuiltin(builtinPath);

  async function prepareAccountConfig(): Promise<void> {
    const entitledFamilies = detectEntitledCodingPlanFamilies(await readStore());
    const accountConfig = buildAccountProviderConfig(builtinRaw, builtinPath, entitledFamilies);
    if (accountConfig) {
      try {
        await transport.request("provider/updateAccountConfig", accountConfig, {
          timeoutMs: 10_000,
        });
      } catch {
        // Account config push is best-effort; sessions still open for configured API providers.
      }
    }
  }

  // Paseo gives connect 30 seconds. A keychain prompt can outlive it, so let API providers
  // connect and apply the account configuration to this transport when the keyring answers.
  const deadline = Promise.withResolvers<void>();
  const listener = addAbortListener(startupDeadline, () => deadline.resolve());
  const preparation = prepareAccountConfig();
  try {
    await Promise.race([preparation, deadline.promise]);
  } finally {
    listener[Symbol.dispose]();
  }
}
