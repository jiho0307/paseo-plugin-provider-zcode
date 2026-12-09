import { isDeepStrictEqual } from "node:util";
import {
  hashAccountKey,
  unavailable,
  windowFromReportedDuration,
  windowFromUsedPct,
  type UsageReport,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { type AccountProviderAuth, resolveAccountProviderAuth } from "./auth/account";
import { createDefaultCredentialStoreDependencies } from "./auth/credential-keyring";
import {
  CREDENTIAL_ENV_KEYS,
  defaultCredentialsFilePath,
  readCredentialStore,
  type CredentialStoreDependencies,
} from "./auth/credential-store";
import { createProjectTokenResolver, type ProjectTokenResolver } from "./auth/project-token";
import { createDefaultFetchJson, ProjectTokenError } from "./auth/project-token-request";
import { installationForLaunch, type ZCodeInstallation } from "./install";
import {
  findPersonalCodingPlanApiKey,
  readPersonalProviderConfigFile,
} from "./auth/provider-config";
import { localBuiltinConfigSources } from "./builtin-config";
import { defaultResolveCatalog } from "./catalog";
import { zcodeDataBaseDir } from "./data-base-dir";
import { personalProviderConfigFilePath } from "./launch";
import { ZCODE_PROVIDER_ID } from "./provider";

const ZAI_ACCOUNT_PROVIDER_ID = "account:zai-individual-coding-plan";

const inputSchema = z
  .object({
    baseDir: z.string().min(1),
    personalConfigFile: z.string().min(1),
    source: z.enum(["account", "personal"]),
    // The `zcode.cjs` the provider runs, or an empty string where the launch names none.
    entry: z.string(),
  })
  .strict();
const quotaEnvelope = z.object({
  code: z.number().optional(),
  success: z.boolean().optional(),
  data: z.object({
    level: z
      .string()
      .regex(/^[a-z]+$/i)
      .nullish()
      .catch(undefined),
    limits: z.array(
      z.object({
        type: z.string(),
        unit: z.number().nullish(),
        number: z.number().nullish(),
        usage: z.number().nonnegative().nullish(),
        remaining: z.number().nonnegative().nullish(),
        currentValue: z.number().nonnegative().nullish(),
        percentage: z.number().nullish(),
        nextResetTime: z.number().nonnegative().max(8.64e15).nullish(),
      }),
    ),
  }),
});

function utilization(limit: z.infer<typeof quotaEnvelope>["data"]["limits"][number]) {
  const { remaining, currentValue, usage, percentage } = limit;
  const total =
    remaining != null && currentValue != null ? remaining + currentValue : (usage ?? undefined);
  const usedPct =
    total && remaining != null
      ? (100 * (total - remaining)) / total
      : total && currentValue != null
        ? (100 * currentValue) / total
        : (percentage ?? undefined);
  return usedPct === undefined ? null : Math.min(100, Math.max(0, usedPct));
}

function resetTimestamp(nextResetTime: number | null | undefined): string | null {
  return nextResetTime != null && nextResetTime > 0 ? new Date(nextResetTime).toISOString() : null;
}

export function parseZaiUsage(raw: unknown): UsageReport {
  const parsed = quotaEnvelope.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.success === false ||
    (parsed.data.code !== undefined && parsed.data.code !== 200 && parsed.data.code !== 0)
  ) {
    return { status: "error", error: "Z.ai did not return a valid quota report." };
  }

  const { level, limits } = parsed.data.data;
  const windows = [];
  // Use the same type, unit and window identifiers as the ZCode account panel.
  for (const period of [
    { unit: 3, number: 5, seconds: 18_000 },
    { unit: 6, seconds: 604_800 },
  ]) {
    const limit = limits.find(
      ({ type, unit, number }) =>
        (type === "TOKENS_LIMIT" || type === "CREDIT_LIMIT") &&
        unit === period.unit &&
        (period.number === undefined || period.number === number),
    );
    if (!limit) continue;
    windows.push(
      windowFromReportedDuration({
        durationSeconds: period.seconds,
        unknown: { id: "tokens", label: "Token quota", shortLabel: "Tokens" },
        utilizationPct: utilization(limit),
        resetsAt: resetTimestamp(limit.nextResetTime),
        summary: true,
      }),
    );
  }
  const tools = limits.find(
    ({ type, unit, number }) => type === "TIME_LIMIT" && unit === 5 && number === 1,
  );
  if (tools) {
    windows.push(
      windowFromUsedPct({
        id: "monthly_tools",
        label: "Monthly tool calls",
        shortLabel: "Tools",
        utilizationPct: utilization(tools),
        resetsAt: resetTimestamp(tools.nextResetTime),
      }),
    );
  }

  if (windows.length === 0) {
    return unavailable({ kind: "no_quota", detail: "Z.ai returned no Coding Plan quota windows." });
  }
  return {
    status: "available",
    ...(level
      ? { planLabel: `GLM Coding ${level[0]?.toUpperCase()}${level.slice(1).toLowerCase()}` }
      : {}),
    windows,
  };
}

interface ZaiUsageLogins {
  accountAuth: AccountProviderAuth | null;
  personal: { providerId: string; apiKey: string } | null;
}

// A session reports the login that runs its model; elsewhere the account login, which supplies
// the catalog models first, takes precedence.
export function pickZaiUsageSource(
  logins: ZaiUsageLogins,
  modelProviderId: string | undefined,
): "account" | "personal" | null {
  if (modelProviderId === undefined) {
    return logins.accountAuth ? "account" : logins.personal ? "personal" : null;
  }
  if (modelProviderId === ZAI_ACCOUNT_PROVIDER_ID) {
    return logins.accountAuth ? "account" : null;
  }
  return logins.personal?.providerId === modelProviderId ? "personal" : null;
}

type LaunchEnv = Readonly<Record<string, string | undefined>>;

/** A report was asked for an account that no discovery of this process found. */
export class UnknownUsageAccountError extends Error {
  constructor(input: { baseDir: string; entry: string }) {
    super(
      `No discovery of this process found the Z.ai account of ${input.baseDir}, run from ${input.entry || "no entry"}`,
    );
    this.name = "UnknownUsageAccountError";
  }
}

export interface ZaiUsageSourceDependencies {
  /** The readers of the OS keyring, which the logins of a data directory are read with. */
  createCredentialStoreDependencies?(
    env: LaunchEnv,
    installation: ZCodeInstallation | undefined,
  ): CredentialStoreDependencies;
  /** Reads the personal provider configuration of a data directory. */
  readPersonalProviderConfigFile?(filePath: string): unknown;
  /** Reads the version of the Desktop app that owns an installation, when its archive holds one. */
  desktopVersion?(installation: ZCodeInstallation): string | undefined;
  /** Sends a request to the ZCode account, which mints the token a report is asked with. */
  fetchJson?(url: string, init: RequestInit): Promise<unknown>;
  /** Asks Z.ai for the quota, which a report is made of. */
  fetch?(url: string, init: RequestInit): Promise<Response>;
}

function credentialEnvOf(env: LaunchEnv): LaunchEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => CREDENTIAL_ENV_KEYS.includes(name.toUpperCase())),
  );
}

/** How the logins of a data directory are read, made with the environment of a launch. */
interface LoginReader {
  readonly credentialEnv: LaunchEnv;
  /** The credentials file the process of ZCode reads under that environment. */
  readonly credentialsPath: string;
  readonly storeDeps: CredentialStoreDependencies;
  /** The installation of the entry the reader was made for, if it belongs to a Desktop app. */
  readonly installation: ZCodeInstallation | undefined;
  /**
   * The resolver of the project token of its account, kept across reports so that its cache
   * lasts, and made again for the version of Desktop the token is asked in the name of.
   */
  tokens?: { readonly clientVersion: string | undefined; readonly resolver: ProjectTokenResolver };
}

/**
 * The Z.ai Coding Plan usage of the logins in a data directory. An account records the entry of
 * the launch that found it, so that a later report reads the keyring through the installation the
 * provider runs, wherever it was installed.
 */
export function createZaiUsageSource(
  deps: ZaiUsageSourceDependencies = {},
): UsageSourceRegistration {
  const createDependencies =
    deps.createCredentialStoreDependencies ?? createDefaultCredentialStoreDependencies;
  const readPersonalConfig = deps.readPersonalProviderConfigFile ?? readPersonalProviderConfigFile;
  const fetchJson = deps.fetchJson ?? createDefaultFetchJson();
  const quotaRequest = deps.fetch ?? fetch;
  const desktopVersion = deps.desktopVersion ?? localBuiltinConfigSources.desktopVersion;
  // One reader per data directory and entry, so that a keychain request which is refused is not
  // repeated by every poll of the usage, while a report that names another entry is read through
  // the installation of that entry. Paseo asks for the report of an account only after the
  // discovery that found it, so the reader keeps the environment of the launch that found it,
  // which names the secret the store of the directory is sealed with. The input Paseo stores for
  // the account cannot carry that secret.
  const readers = new Map<string, LoginReader>();

  function readerKey(baseDir: string, entry: string): string {
    return JSON.stringify([baseDir, entry]);
  }

  /** The reader of the data directory of a launch, made again when its credential environment changed. */
  function readerFor(
    baseDir: string,
    env: LaunchEnv,
    installation: ZCodeInstallation | undefined,
  ): LoginReader {
    const key = readerKey(baseDir, installation?.entry ?? "");
    const credentialEnv = credentialEnvOf(env);
    const known = readers.get(key);
    if (known && isDeepStrictEqual(known.credentialEnv, credentialEnv)) {
      return known;
    }
    const reader = {
      credentialEnv,
      credentialsPath: defaultCredentialsFilePath(env),
      storeDeps: createDependencies(env, installation),
      installation,
    };
    readers.set(key, reader);
    return reader;
  }

  function tokenResolverOf(reader: LoginReader): ProjectTokenResolver {
    // Read for each report, since Desktop updates itself without a reload.
    const clientVersion = reader.installation && desktopVersion(reader.installation);
    if (!reader.tokens || reader.tokens.clientVersion !== clientVersion) {
      reader.tokens = {
        clientVersion,
        resolver: createProjectTokenResolver({
          readStore: () => readCredentialStore(reader.credentialsPath, reader.storeDeps),
          fetchJson,
          clientVersion,
        }),
      };
    }
    return reader.tokens.resolver;
  }

  /** The logins a usage report can be read with, from the data directory they live in. */
  async function zaiLogins(personalConfigFile: string, reader: LoginReader) {
    return {
      credentialsPath: reader.credentialsPath,
      accountAuth: resolveAccountProviderAuth(
        ZAI_ACCOUNT_PROVIDER_ID,
        await readCredentialStore(reader.credentialsPath, reader.storeDeps),
      ),
      personal: findPersonalCodingPlanApiKey(readPersonalConfig(personalConfigFile), "zai-api"),
    };
  }

  return {
    id: "zcode-zai",
    label: "ZCode",
    icon: "icon.svg",
    provider: ZCODE_PROVIDER_ID,
    providers: [ZCODE_PROVIDER_ID],
    input: inputSchema,
    async discover(scope) {
      if (scope.kind === "session" && scope.provider !== ZCODE_PROVIDER_ID) return [];
      if (scope.kind === "session" && scope.model && !scope.launch) return [];
      const env = scope.launch?.env ?? (scope.kind === "session" ? scope.env : {});
      const baseDir = zcodeDataBaseDir(env);
      const personalConfigFile = personalProviderConfigFilePath(env);
      // Reading the logins first loads the key that the catalog of the models is read with below.
      const installation = installationForLaunch(scope.launch);
      const logins = await zaiLogins(personalConfigFile, readerFor(baseDir, env, installation));
      let modelProviderId: string | undefined;
      if (scope.kind === "session" && scope.model && scope.launch) {
        const model = defaultResolveCatalog(scope.launch).models.find(
          ({ id }) => id === scope.model,
        );
        const providerId = model?.metadata?.zcodeProviderId;
        if (typeof providerId !== "string") return [];
        modelProviderId = providerId;
      }
      const source = pickZaiUsageSource(logins, modelProviderId);
      if (!source) return [];
      return [
        {
          key: hashAccountKey(source === "account" ? logins.credentialsPath : personalConfigFile),
          harness: "ZCode",
          input: { baseDir, personalConfigFile, source, entry: installation?.entry ?? "" },
        },
      ];
    },
    async fetch(input) {
      // Read before anything of the login, so that an account another version of this plugin
      // stored is reported in the plugin's words rather than rejected with the schema's.
      const stored = inputSchema.safeParse(input);
      if (!stored.success) {
        return unavailable({
          kind: "no_quota",
          detail: "The stored Z.ai account is not one this version of the plugin can read.",
        });
      }
      const { baseDir, personalConfigFile, source, entry } = stored.data;
      const reader = readers.get(readerKey(baseDir, entry));
      if (!reader) {
        throw new UnknownUsageAccountError({ baseDir, entry });
      }
      try {
        const logins = await zaiLogins(personalConfigFile, reader);
        const auth: AccountProviderAuth | null =
          source === "account"
            ? logins.accountAuth
            : logins.personal && { type: "api-key", apiKey: logins.personal.apiKey };
        if (!auth) {
          return unavailable({ kind: "no_quota", detail: "No Z.ai Coding Plan login was found." });
        }
        const apiKey =
          auth.type === "api-key"
            ? auth.apiKey
            : (await tokenResolverOf(reader).resolve("zai")).token;
        const response = await quotaRequest("https://api.z.ai/api/monitor/usage/quota/limit", {
          headers: { Authorization: apiKey, Accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(8_000),
        });
        if (response.status === 401 || response.status === 403) {
          return unavailable({ kind: "rejected", status: response.status });
        }
        if (!response.ok) {
          return { status: "error", error: `Z.ai quota request failed (HTTP ${response.status}).` };
        }
        return parseZaiUsage(await response.json());
      } catch (error) {
        if (error instanceof ProjectTokenError && (error.status === 401 || error.status === 403)) {
          return unavailable({ kind: "rejected", status: error.status });
        }
        return { status: "error", error: "Could not read Z.ai Coding Plan quota." };
      }
    },
  };
}

export const zaiUsageSource: UsageSourceRegistration = createZaiUsageSource();
