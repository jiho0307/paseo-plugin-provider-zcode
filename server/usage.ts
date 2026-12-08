import { homedir } from "node:os";
import { resolve } from "node:path";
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
  defaultCredentialsFilePath,
  readCredentialStore,
  type CredentialStoreDependencies,
} from "./auth/credential-store";
import { createDefaultFetchJson, createProjectTokenResolver } from "./auth/project-token";
import { installationFromEntry, installationForLaunch, type ZCodeInstallation } from "./install";
import {
  findPersonalCodingPlanApiKey,
  readPersonalProviderConfigFile,
} from "./auth/provider-config";
import { defaultResolveCatalog } from "./catalog";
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
      .optional()
      .catch(undefined),
    limits: z.array(
      z.object({
        type: z.string(),
        unit: z.number(),
        number: z.number(),
        usage: z.number().nonnegative().optional(),
        remaining: z.number().nonnegative().optional(),
        currentValue: z.number().nonnegative().optional(),
        percentage: z.number().optional(),
        nextResetTime: z.number().positive().max(8.64e15).optional(),
      }),
    ),
  }),
});

function utilization(limit: z.infer<typeof quotaEnvelope>["data"]["limits"][number]) {
  const { remaining, currentValue, usage, percentage } = limit;
  const total =
    remaining !== undefined && currentValue !== undefined ? remaining + currentValue : usage;
  const usedPct =
    total && remaining !== undefined
      ? (100 * (total - remaining)) / total
      : total && currentValue !== undefined
        ? (100 * currentValue) / total
        : percentage;
  return usedPct === undefined ? null : Math.min(100, Math.max(0, usedPct));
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
        resetsAt: limit.nextResetTime ? new Date(limit.nextResetTime).toISOString() : null,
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
        resetsAt: tools.nextResetTime ? new Date(tools.nextResetTime).toISOString() : null,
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

export interface ZaiUsageSourceDependencies {
  /** The readers of the OS keyring, which the logins of a data directory are read with. */
  createCredentialStoreDependencies?(
    env: Readonly<Record<string, string | undefined>>,
    installation: ZCodeInstallation | undefined,
  ): CredentialStoreDependencies;
  /** Reads the personal provider configuration of a data directory. */
  readPersonalProviderConfigFile?(filePath: string): unknown;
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
  // One reader per data directory and entry, so that a keychain request which is refused is not
  // repeated by every poll of the usage, while a report that names another entry is read through
  // the installation of that entry.
  const readers = new Map<string, CredentialStoreDependencies>();

  /** The logins a usage report can be read with, from the data directory they live in. */
  async function zaiLogins(
    baseDir: string,
    personalConfigFile: string,
    installation: ZCodeInstallation | undefined,
  ) {
    const env = { ZCODE_DATA_BASE_DIR: baseDir };
    const credentialsPath = defaultCredentialsFilePath(env);
    const reader = JSON.stringify([baseDir, installation?.entry]);
    const known = readers.get(reader);
    const storeDeps = known ?? createDependencies(env, installation);
    if (known === undefined) {
      readers.set(reader, storeDeps);
    }

    function readStore(): Promise<Record<string, string>> {
      return readCredentialStore(credentialsPath, storeDeps);
    }

    return {
      credentialsPath,
      readStore,
      accountAuth: resolveAccountProviderAuth(ZAI_ACCOUNT_PROVIDER_ID, await readStore()),
      personal: findPersonalCodingPlanApiKey(readPersonalConfig(personalConfigFile), "zai-api"),
    };
  }

  /** The installation that the entry of an account names, or none where the launch named no entry. */
  function installationOfEntry(entry: string): ZCodeInstallation | undefined {
    return entry === "" ? undefined : installationFromEntry(entry, process.platform);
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
      const baseDir = resolve(env.ZCODE_DATA_BASE_DIR?.trim() || homedir());
      const personalConfigFile = personalProviderConfigFilePath({
        ...env,
        ZCODE_DATA_BASE_DIR: baseDir,
      });
      // Reading the logins first loads the key that the catalog of the models is read with below.
      const installation = installationForLaunch(scope.launch);
      const logins = await zaiLogins(baseDir, personalConfigFile, installation);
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
      try {
        const logins = await zaiLogins(baseDir, personalConfigFile, installationOfEntry(entry));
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
            : (
                await createProjectTokenResolver({
                  readStore: logins.readStore,
                  fetchJson: createDefaultFetchJson(),
                }).resolve("zai")
              ).token;
        const response = await fetch("https://api.z.ai/api/monitor/usage/quota/limit", {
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
      } catch {
        return { status: "error", error: "Could not read Z.ai Coding Plan quota." };
      }
    },
  };
}

export const zaiUsageSource: UsageSourceRegistration = createZaiUsageSource();
