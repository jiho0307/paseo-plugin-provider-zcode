import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { resolveAccountProviderAuth, detectEntitledCodingPlanFamilies } from "./auth/account";
import { createCredentialCipher } from "./auth/credential-cipher";
import { createDefaultCredentialStoreDependencies } from "./auth/credential-keyring";
import {
  CREDENTIAL_ENV_KEYS,
  defaultCredentialsFilePath,
  OS_KEY_BUDGET_MS,
  readCredentialStore,
  waitForStoreOsKey,
  type CredentialStoreDependencies,
} from "./auth/credential-store";
import {
  isOfficialMcpOriginTrusted,
  resolveOfficialMcpAuthHeaders,
} from "./auth/official-mcp-auth";
import { createProjectTokenResolver } from "./auth/project-token";
import { createDefaultFetchJson } from "./auth/project-token-request";
import {
  accountProviderRules,
  buildAccountProviderConfig,
  readBuiltinProviderConfigFile,
} from "./auth/provider-config";
import { attachHostReverseRpcResponders } from "./auth/runtime-headers";
import { type BuiltinConfig, resolveBuiltinConfig, zcodeApiOrigin } from "./builtin-config";
import { zcodeDataBaseDir } from "./data-base-dir";
import { installationForLaunch } from "./install";
import { forwardStderrLines } from "./transport/stderr";
import { spawnZCodeProcessChannel } from "./transport/process-channel";
import {
  createStdioTransport,
  ZCodeTransportClosedError,
  type ZCodeTransport,
} from "./transport/stdio";

export function personalProviderConfigFilePath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return (
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() ||
    join(zcodeDataBaseDir(env), ".zcode", "v2", "provider_config.json")
  );
}

export function withBuiltinProviderConfigEnv(
  launch: ProviderLaunch,
  config: BuiltinConfig,
): ProviderLaunch {
  const apiOrigin = launch.env.ZCODE_BASE_URL?.trim() ? undefined : zcodeApiOrigin(launch.env);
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
      // Desktop names the ZCode API for the process it starts. The configuration of the official
      // plugins of ZCode reads it, and so does the trust in an official MCP server. A base URL the
      // launch names is kept as named.
      ...(apiOrigin ? { ZCODE_BASE_URL: apiOrigin } : {}),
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

/** What says which credentials a launch reads, whichever else its environment names. */
function credentialIdentity(launch: ProviderLaunch): string {
  const env = Object.fromEntries(
    Object.entries(launch.env)
      .filter(([name]) => CREDENTIAL_ENV_KEYS.includes(name.toUpperCase()))
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const installation = installationForLaunch(launch);
  return JSON.stringify([env, installation?.unpackedNodeModulesDir]);
}

export interface LaunchReaders {
  /**
   * The key of the OS keyring for the credentials of a launch, or null when the keyring holds none,
   * as the key of the catalogue of the launch names it. Before the first connection of a launch it
   * waits on the load of the key, within the budget of that load, and the connection takes the load
   * over, so that Paseo files a catalogue under the key it is read with. A later key names the key
   * on hand, and asks the keyring for nothing: each connection asks in its turn.
   */
  catalogueOsKey(launch: ProviderLaunch): Promise<Buffer | null>;
  /**
   * The reader of the credentials of the connection of a launch. The first connection takes the
   * reader the key of its catalogue waited on, which keeps what that wait settled on, such as a
   * refusal to answer. Every later connection has its own, as
   * [Record 14](../docs/decisions/0014-ask-the-os-keyring-asynchronously-and-remember-its-key.md)
   * keeps a refusal to the connection that was refused.
   */
  connectionReader(launch: ProviderLaunch): CredentialStoreDependencies;
}

/** A reader of the credentials of a launch, which reads nothing until it is asked to. */
export type CredentialReaderFactory = (launch: ProviderLaunch) => CredentialStoreDependencies;

interface LaunchReader {
  readonly reader: CredentialStoreDependencies;
  /** True once a connection of the launch took the reader over. */
  connected: boolean;
}

export function createLaunchReaders(create: CredentialReaderFactory): LaunchReaders {
  const readers = new Map<string, LaunchReader>();

  function readersOf(launch: ProviderLaunch): LaunchReader {
    const id = credentialIdentity(launch);
    let entry = readers.get(id);
    if (entry === undefined) {
      entry = { reader: create(launch), connected: false };
      readers.set(id, entry);
    }
    return entry;
  }

  return {
    async catalogueOsKey(launch) {
      const { reader, connected } = readersOf(launch);
      const credentialsPath = defaultCredentialsFilePath(launch.env);
      return connected
        ? (reader.resolvedOsKey(credentialsPath) ?? null)
        : ((await waitForStoreOsKey(credentialsPath, reader, OS_KEY_BUDGET_MS)) ?? null);
    },
    connectionReader(launch) {
      const entry = readersOf(launch);
      const reader = entry.connected ? create(launch) : entry.reader;
      entry.connected = true;
      return reader;
    },
  };
}

const localLaunchReaders = createLaunchReaders((launch) =>
  createDefaultCredentialStoreDependencies(launch.env, installationForLaunch(launch)),
);

export const catalogueOsKey = localLaunchReaders.catalogueOsKey;
export const connectionCredentialReader = localLaunchReaders.connectionReader;

export async function defaultPrepareTransport(
  transport: ZCodeTransport,
  launch: ProviderLaunch,
  {
    storeDependencies = connectionCredentialReader,
    readStore: readCredentials,
    readBuiltin = readBuiltinProviderConfigFile,
    resolveBuiltin = resolveBuiltinConfig,
    fetchJson = createDefaultFetchJson(),
    budgetMs = OS_KEY_BUDGET_MS,
    warn = (message) => console.warn(`[zcode] ${message}`),
  }: {
    storeDependencies?: (launch: ProviderLaunch) => CredentialStoreDependencies;
    readStore?: () => Promise<Record<string, string>>;
    readBuiltin?: typeof readBuiltinProviderConfigFile;
    resolveBuiltin?: typeof resolveBuiltinConfig;
    fetchJson?: (url: string, init: RequestInit) => Promise<unknown>;
    budgetMs?: number;
    warn?: (message: string) => void;
  } = {},
): Promise<void> {
  const credentialsPath = defaultCredentialsFilePath(launch.env);
  const storeDeps = storeDependencies(launch);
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

  const builtinPath = builtin.path;
  const builtinRaw = readBuiltin(builtinPath);
  // The process of ZCode looks at the destination of an official MCP server before it asks. Its
  // host looks too, before the account is read.
  const officialMcpHost = {
    zcodeApiOrigin: zcodeApiOrigin(launch.env),
    devTrustedOrigins: launch.env.ZCODE_OFFICIAL_MCP_DEV_TRUSTED_ORIGINS,
  };

  const credentialCipher = createCredentialCipher(credentialsPath, storeDeps, warn);
  attachHostReverseRpcResponders(transport, {
    resolveAccountAuth: async (providerId) =>
      resolveAccountProviderAuth(providerId, await readStore()),
    resolveProjectToken: (family, options) => tokenResolver.resolve(family, options),
    runCredentialCipher: ({ operation, value }) => credentialCipher.run(operation, value),
    resolveOfficialMcpAuth: async (request) => {
      if (!isOfficialMcpOriginTrusted(request.targetOrigin, officialMcpHost)) {
        return { ok: false, reason: "official_mcp_origin_untrusted" };
      }
      return resolveOfficialMcpAuthHeaders(await readStore(), accountProviderRules(builtinRaw));
    },
    warn,
  });

  async function prepareAccountConfig(): Promise<void> {
    const entitledFamilies = detectEntitledCodingPlanFamilies(await readStore());
    const accountConfig = buildAccountProviderConfig(builtinRaw, builtinPath, entitledFamilies);
    if (accountConfig) {
      try {
        await transport.request("provider/updateAccountConfig", accountConfig, {
          timeoutMs: 10_000,
        });
      } catch (error) {
        // A process that is gone has nothing left to configure. Any other failure reaches the
        // warning below; sessions still open for the API providers it configured itself.
        if (!(error instanceof ZCodeTransportClosedError)) throw error;
      }
    }
  }

  // Paseo gives connect 30 seconds. A keychain prompt (including a reload after key rotation) can
  // outlive it, so the process serves once the budget is spent, and gets the account configuration
  // when the keyring answers. The catalogue key of Paseo waits on the same load with the same budget.
  const preparation = prepareAccountConfig().catch((error: unknown) => {
    warn(
      `Failed to prepare ZCode account configuration: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  const answered = waitForStoreOsKey(credentialsPath, storeDeps, budgetMs).then(
    (key) => key !== undefined,
  );
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const budgetExpired = new Promise<void>((resolve) => {
    budgetTimer = setTimeout(resolve, budgetMs);
    budgetTimer.unref();
  });
  try {
    await Promise.race([
      answered.then((inTime) => (inTime ? preparation : undefined)),
      preparation,
      budgetExpired,
    ]);
  } finally {
    clearTimeout(budgetTimer);
  }
}
