import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";

export type CodingPlanFamily = "zai" | "bigmodel";

const FAMILY_ORIGIN: Record<CodingPlanFamily, string> = {
  zai: "https://api.z.ai",
  bigmodel: "https://bigmodel.cn",
};

const ZCODE_KEY_NAME = "zcode-api-key";
const DEFAULT_ORGANIZATION_NAME = "默认机构";
const DEFAULT_PROJECT_NAME = "默认项目";
const TEAM_PROJECT_TYPE = "2";
const REFRESH_LEAD_MS = 120_000;
const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_TOKEN_TTL_SEC = 1_800;

export class ProjectTokenError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProjectTokenError";
    this.code = code;
  }
}

export interface ProjectTokenMaterial {
  token: string;
  apiKeyId: string;
  accountScope: string;
}

export interface ProjectTokenResolveOptions {
  rejectedFingerprint?: string;
}

export interface ProjectTokenResolver {
  resolve(
    family: CodingPlanFamily,
    options?: ProjectTokenResolveOptions,
  ): Promise<ProjectTokenMaterial>;
}

export interface ProjectTokenResolverDependencies {
  readStore(): Record<string, string>;
  fetchJson(url: string, init: RequestInit): Promise<unknown>;
  now?(): number;
  clientVersion?: string;
}

const linkedBigModelSchema = z.object({
  userId: z.string().min(1),
  accessToken: z.string().min(1),
});

const userInfoSchema = z.object({
  id: z.string().min(1).optional(),
  user_id: z.string().min(1).optional(),
});

const customerInfoResponseSchema = z.object({
  data: z.object({
    organizations: z.array(
      z.object({
        organizationId: z.string().min(1),
        organizationName: z.string().optional(),
        projects: z
          .array(
            z.object({
              projectId: z.string().min(1),
              projectName: z.string().optional(),
              projectType: z.union([z.string(), z.number()]).optional(),
            }),
          )
          .optional(),
      }),
    ),
  }),
});

const apiKeysResponseSchema = z.object({
  data: z.array(
    z.object({
      apiKey: z.string().min(1),
      name: z.string().optional(),
    }),
  ),
});

const accessTokenResponseSchema = z.object({
  data: z.object({
    accessToken: z.string().min(1),
    expiresIn: z.number().positive().optional(),
    expiresAt: z.number().positive().optional(),
  }),
});

const builtinProviderConfigSchema = z.object({
  revision: z.union([z.string().min(1), z.number()]).optional(),
  config: z
    .object({
      providerConfigRules: z
        .object({
          templateRules: z
            .array(
              z.object({
                templateId: z.string().min(1),
                config: z
                  .object({ builtinModelIds: z.array(z.string().min(1)).optional() })
                  .optional(),
              }),
            )
            .optional(),
          providerRules: z
            .array(
              z.object({
                providerId: z.string().min(1),
                config: z
                  .object({
                    builtinModelIds: z.array(z.string().min(1)).optional(),
                    access: z
                      .object({
                        type: z.string().min(1),
                        accountType: z.enum(["zai", "bigmodel"]).optional(),
                        mode: z.string().optional(),
                      })
                      .optional(),
                  })
                  .optional(),
              }),
            )
            .optional(),
        })
        .optional(),
      modelConfigRules: z
        .object({
          templateModelRules: z
            .array(
              z.object({
                templateId: z.string().min(1),
                modelId: z.string().min(1),
                config: z.object({ enabled: z.boolean().optional() }).optional(),
              }),
            )
            .optional(),
          modelRules: z
            .array(
              z.object({
                modelMatch: z.string().min(1),
                config: z
                  .object({
                    properties: z
                      .object({
                        contextWindow: z.number().int().positive().optional(),
                      })
                      .optional(),
                    optionSpecs: z
                      .object({
                        reasoningLevel: z
                          .object({
                            values: z.array(z.string().min(1)).optional(),
                          })
                          .optional(),
                      })
                      .optional(),
                  })
                  .optional(),
              }),
            )
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

const personalProviderConfigSchema = z.object({
  config: z
    .object({
      providerConfigRules: z
        .object({
          providerRules: z
            .array(
              z.object({
                providerId: z.string().min(1),
                templateId: z.string().min(1).optional(),
                config: z
                  .object({
                    builtinModelIds: z.array(z.string().min(1)).optional(),
                    access: z
                      .object({ type: z.string().min(1), apiKey: z.string().nullish() })
                      .optional(),
                  })
                  .optional(),
              }),
            )
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

const runtimeHeadersParamsSchema = z.object({
  providerId: z.string().optional(),
  modelSelection: z
    .object({
      providerId: z.string().optional(),
    })
    .optional(),
  rejectedProjectTokenFingerprint: z.string().optional(),
});

export interface AccountProviderConfigPayload {
  revision: string;
  basedOnZCodeBuiltinRevision: string;
  providers: Record<
    string,
    {
      builtinModelIds?: string[];
      access: { type: string; entitled: boolean };
    }
  >;
  states: Record<
    string,
    {
      availability: "available" | "unavailable";
      entitled: boolean;
      current: boolean;
    }
  >;
}

function parseJsonSafe(raw: string | undefined): unknown {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function stripBearerPrefix(token: string): string {
  return token.replace(/^Bearer\s+/iu, "").trim();
}

function resolveActiveAccountId(store: Record<string, string>): string | null {
  const provider = store["oauth:active_provider"]?.trim();
  if (!provider) {
    return null;
  }
  const parsed = userInfoSchema.safeParse(parseJsonSafe(store[`oauth:${provider}:user_info`]));
  if (!parsed.success) {
    return null;
  }
  if (parsed.data.id) {
    return parsed.data.id;
  }
  if ((provider === "zai" || provider === "zai_cn") && parsed.data.user_id) {
    return parsed.data.user_id;
  }
  return null;
}

export function extractCodingPlanLoginToken(
  store: Record<string, string>,
  family: CodingPlanFamily,
): string | null {
  if (family === "bigmodel") {
    const linked = linkedBigModelSchema.safeParse(parseJsonSafe(store["oauth:linked_bigmodel"]));
    if (linked.success) {
      const accountId = resolveActiveAccountId(store);
      if (accountId && linked.data.userId === accountId) {
        return stripBearerPrefix(linked.data.accessToken);
      }
    }
  }
  const direct = store[`oauth:${family}:access_token`]?.trim();
  if (!direct) {
    return null;
  }
  const bare = stripBearerPrefix(direct);
  return bare.length > 0 ? bare : null;
}

const FAMILY_DEFAULT_ACCOUNT_PROVIDER_ID: Record<CodingPlanFamily, string> = {
  zai: "account:zai-individual-coding-plan",
  bigmodel: "account:bigmodel-individual-coding-plan",
};

export function readPersonalProviderConfigFile(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export type AccountProviderAuth =
  | { type: "api-key"; apiKey: string }
  | { type: "oauth"; family: CodingPlanFamily };

// Mirrors the ZCode CLI runtime: the recorded auth source picks the credential, and logins never
// clear the other method's leftovers, so a key under another identity must not be used.
export function resolveAccountProviderAuth(
  providerId: string,
  store: Record<string, string>,
): AccountProviderAuth | null {
  const family = familyForProviderId(providerId);
  if (!family) {
    return null;
  }
  const source = store[`account-provider:${providerId}:auth-source`];
  if (source === "manual") {
    const identity = store[`account-provider:${providerId}:identity`]?.trim();
    const apiKey = identity
      ? store[
          `account-provider:coding-plan:${providerId}:account:${encodeURIComponent(identity)}:api-key`
        ]?.trim()
      : undefined;
    return apiKey ? { type: "api-key", apiKey } : null;
  }
  return extractCodingPlanLoginToken(store, family) ? { type: "oauth", family } : null;
}

export function detectEntitledCodingPlanFamilies(
  store: Record<string, string>,
): Set<CodingPlanFamily> {
  const families = new Set<CodingPlanFamily>();
  for (const family of ["zai", "bigmodel"] as const) {
    if (resolveAccountProviderAuth(FAMILY_DEFAULT_ACCOUNT_PROVIDER_ID[family], store)) {
      families.add(family);
    }
  }
  return families;
}

export function familyForProviderId(providerId: string | undefined): CodingPlanFamily | null {
  if (providerId === FAMILY_DEFAULT_ACCOUNT_PROVIDER_ID.zai) {
    return "zai";
  }
  if (providerId === FAMILY_DEFAULT_ACCOUNT_PROVIDER_ID.bigmodel) {
    return "bigmodel";
  }
  return null;
}

export function createDefaultFetchJson(): (url: string, init: RequestInit) => Promise<unknown> {
  return async function fetchJson(url: string, init: RequestInit): Promise<unknown> {
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new ProjectTokenError(
        "project_token_http_error",
        `ZCode token exchange failed with HTTP ${response.status}`,
      );
    }
    return response.json();
  };
}

interface CachedLocation {
  loginHash: string;
  organizationId: string;
  projectId: string;
  apiKeyId: string;
}

interface CachedToken {
  loginHash: string;
  material: ProjectTokenMaterial;
  expiresAtMs: number;
  fingerprint: string;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function createProjectTokenResolver(
  deps: ProjectTokenResolverDependencies,
): ProjectTokenResolver {
  const now = deps.now ?? Date.now;
  const clientVersion = deps.clientVersion ?? "4.1.2";
  const locations = new Map<CodingPlanFamily, CachedLocation>();
  const tokens = new Map<CodingPlanFamily, CachedToken>();

  async function resolveLocation(
    family: CodingPlanFamily,
    loginToken: string,
    loginHash: string,
  ): Promise<CachedLocation> {
    const cached = locations.get(family);
    if (cached && cached.loginHash === loginHash) {
      return cached;
    }

    const origin = FAMILY_ORIGIN[family];
    const headers = {
      Authorization: loginToken,
      "Content-Type": "application/json",
      Accept: "application/json",
    };

    const customerRaw = await deps.fetchJson(`${origin}/api/biz/customer/getCustomerInfo`, {
      method: "GET",
      headers,
    });
    const customer = customerInfoResponseSchema.safeParse(customerRaw);
    if (!customer.success) {
      throw new ProjectTokenError(
        "project_token_customer_invalid",
        "Unexpected response while resolving ZCode account organization",
      );
    }

    const orgs = customer.data.data.organizations;
    const chosenOrg =
      orgs.find((org) => org.organizationName?.includes(DEFAULT_ORGANIZATION_NAME)) ?? orgs[0];
    if (!chosenOrg) {
      throw new ProjectTokenError(
        "project_token_no_organization",
        "No ZCode organization found for the signed-in account",
      );
    }

    const personalProjects = (chosenOrg.projects ?? []).filter(
      (project) => String(project.projectType ?? "") !== TEAM_PROJECT_TYPE,
    );
    const chosenProject =
      personalProjects.find((project) => project.projectName?.includes(DEFAULT_PROJECT_NAME)) ??
      personalProjects[0];
    if (!chosenProject) {
      throw new ProjectTokenError(
        "project_token_no_project",
        "No personal ZCode project found for the signed-in account",
      );
    }

    const keysRaw = await deps.fetchJson(
      `${origin}/api/biz/v1/organization/${encodeURIComponent(chosenOrg.organizationId)}/projects/${encodeURIComponent(chosenProject.projectId)}/api_keys`,
      {
        method: "GET",
        headers: {
          ...headers,
          Authorization: family === "zai" ? `Bearer ${loginToken}` : loginToken,
        },
      },
    );
    const keys = apiKeysResponseSchema.safeParse(keysRaw);
    if (!keys.success) {
      throw new ProjectTokenError(
        "project_token_keys_invalid",
        "Unexpected response while listing ZCode API keys",
      );
    }

    const zcodeKey = keys.data.data.find((entry) => entry.name === ZCODE_KEY_NAME);
    if (!zcodeKey) {
      throw new ProjectTokenError(
        "project_token_key_missing",
        "No zcode-api-key found; open ZCode Desktop once to provision it",
      );
    }

    const location: CachedLocation = {
      loginHash,
      organizationId: chosenOrg.organizationId,
      projectId: chosenProject.projectId,
      apiKeyId: zcodeKey.apiKey,
    };
    locations.set(family, location);
    return location;
  }

  return {
    async resolve(family, options = {}) {
      const store = deps.readStore();
      const loginToken = extractCodingPlanLoginToken(store, family);
      if (!loginToken) {
        throw new ProjectTokenError(
          "project_token_not_signed_in",
          `No ZCode ${family} login session found in local credential store`,
        );
      }

      const loginHash = sha256Hex(loginToken);
      const cached = tokens.get(family);
      const rejected =
        options.rejectedFingerprint !== undefined &&
        cached?.fingerprint === options.rejectedFingerprint;

      if (
        cached &&
        cached.loginHash === loginHash &&
        !rejected &&
        cached.expiresAtMs - now() > REFRESH_LEAD_MS
      ) {
        return cached.material;
      }

      const location = await resolveLocation(family, loginToken, loginHash);
      const origin = FAMILY_ORIGIN[family];
      const tokenRaw = await deps.fetchJson(
        `${origin}/api/biz/v1/organization/${encodeURIComponent(location.organizationId)}/projects/${encodeURIComponent(location.projectId)}/api_keys/${encodeURIComponent(location.apiKeyId)}/access_tokens`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${loginToken}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            clientType: "zcode",
            clientVersion,
          }),
        },
      );
      const parsedToken = accessTokenResponseSchema.safeParse(tokenRaw);
      if (!parsedToken.success) {
        throw new ProjectTokenError(
          "project_token_exchange_invalid",
          "Unexpected response while minting ZCode project access token",
        );
      }

      const expiresAtMs =
        parsedToken.data.data.expiresAt !== undefined
          ? parsedToken.data.data.expiresAt * 1_000
          : now() + (parsedToken.data.data.expiresIn ?? DEFAULT_TOKEN_TTL_SEC) * 1_000;

      const accountScope = sha256Hex(
        JSON.stringify([
          family,
          "individual-coding-plan",
          null,
          loginToken,
          store.zcodejwttoken?.trim() || null,
        ]),
      );
      const material: ProjectTokenMaterial = {
        token: parsedToken.data.data.accessToken,
        apiKeyId: location.apiKeyId,
        accountScope,
      };
      tokens.set(family, {
        loginHash,
        material,
        expiresAtMs,
        fingerprint: sha256Hex(material.token),
      });
      return material;
    },
  };
}

export function buildAccountProviderConfig(
  builtinRaw: unknown,
  builtinPath: string,
  entitledFamilies: ReadonlySet<CodingPlanFamily>,
  now: () => number = Date.now,
): AccountProviderConfigPayload | null {
  const parsed = builtinProviderConfigSchema.safeParse(builtinRaw);
  if (!parsed.success) {
    return null;
  }
  const rules =
    parsed.data.config?.providerConfigRules?.providerRules?.filter(
      (rule) => rule.config?.access?.type === "zhipu-account",
    ) ?? [];
  if (rules.length === 0) {
    return null;
  }

  const providers: AccountProviderConfigPayload["providers"] = {};
  const states: AccountProviderConfigPayload["states"] = {};

  for (const rule of rules) {
    const family = familyForProviderId(rule.providerId);
    const entitled = family !== null && entitledFamilies.has(family);
    providers[rule.providerId] = {
      ...(rule.config?.builtinModelIds ? { builtinModelIds: rule.config.builtinModelIds } : {}),
      access: { type: "zhipu-account", entitled },
    };
    states[rule.providerId] = {
      availability: entitled ? "available" : "unavailable",
      entitled,
      current: entitled,
    };
  }

  // ZCode joins the account and bundled layers by the runtime's path-derived revision.
  const sourceKey = sha256Hex(path.resolve(builtinPath));
  return {
    revision: `account:paseo-native:${now()}`,
    basedOnZCodeBuiltinRevision: `zcode-builtin:${parsed.data.revision ?? 0}:${sourceKey}`,
    providers,
    states,
  };
}

export interface BuiltinModelEntry {
  providerId: string;
  modelId: string;
  reasoningLevels: string[];
  defaultReasoningLevel?: string;
  contextWindowMaxTokens?: number;
}

function pickDefaultReasoningLevel(values: readonly string[]): string | undefined {
  if (values.length === 0) {
    return undefined;
  }
  if (values.includes("high")) {
    return "high";
  }
  if (values.includes("enabled")) {
    return "enabled";
  }
  return values[values.length - 1];
}

function matchesModelRule(pattern: string, modelId: string): boolean {
  try {
    return new RegExp(`^(?:${pattern})$`, "i").test(modelId);
  } catch {
    return false;
  }
}

function personalCodingPlanApiKeyRules(personalRaw: unknown) {
  const parsed = personalProviderConfigSchema.safeParse(personalRaw);
  if (!parsed.success) {
    return [];
  }
  return (parsed.data.config?.providerConfigRules?.providerRules ?? []).filter(
    (rule) => rule.config?.access?.type === "zhipu-coding-plan-api-key",
  );
}

export function findPersonalCodingPlanApiKey(
  personalRaw: unknown,
  templateId: string,
): { providerId: string; apiKey: string } | null {
  for (const rule of personalCodingPlanApiKeyRules(personalRaw)) {
    const apiKey = rule.config?.access?.apiKey?.trim();
    if (rule.templateId === templateId && apiKey) {
      return { providerId: rule.providerId, apiKey };
    }
  }
  return null;
}

export function resolveBuiltinModelCatalog(
  builtinRaw: unknown,
  entitledFamilies: ReadonlySet<CodingPlanFamily>,
  personalRaw: unknown = null,
): BuiltinModelEntry[] {
  const parsed = builtinProviderConfigSchema.safeParse(builtinRaw);
  if (!parsed.success) {
    return [];
  }

  const entitledRules = (parsed.data.config?.providerConfigRules?.providerRules ?? [])
    .filter((rule) => {
      const family = familyForProviderId(rule.providerId);
      return (
        rule.config?.access?.type === "zhipu-account" &&
        family !== null &&
        entitledFamilies.has(family)
      );
    })
    .map((rule) => ({
      providerId: rule.providerId,
      modelIds: rule.config?.builtinModelIds ?? [],
    }));

  // ZCode layers a personal provider rule over its template, and templateModelRules disable models.
  const templates = parsed.data.config?.providerConfigRules?.templateRules ?? [];
  const templateModelRules = parsed.data.config?.modelConfigRules?.templateModelRules ?? [];
  const apiKeyRules = personalCodingPlanApiKeyRules(personalRaw).map((rule) => {
    const template = templates.find(({ templateId }) => templateId === rule.templateId);
    const modelIds = rule.config?.builtinModelIds ?? template?.config?.builtinModelIds ?? [];
    return {
      providerId: rule.providerId,
      modelIds: modelIds.filter(
        (modelId) =>
          !templateModelRules.some(
            (modelRule) =>
              modelRule.templateId === rule.templateId &&
              modelRule.modelId === modelId &&
              modelRule.config?.enabled === false,
          ),
      ),
    };
  });

  const modelRules = parsed.data.config?.modelConfigRules?.modelRules ?? [];

  const seenModels = new Set<string>();
  const entries: BuiltinModelEntry[] = [];

  for (const providerRule of [...entitledRules, ...apiKeyRules]) {
    for (const modelId of providerRule.modelIds) {
      if (seenModels.has(modelId)) {
        continue;
      }
      seenModels.add(modelId);

      let reasoningLevels: string[] = [];
      let contextWindowMaxTokens: number | undefined;

      for (const modelRule of modelRules) {
        if (!matchesModelRule(modelRule.modelMatch, modelId)) {
          continue;
        }
        const values = modelRule.config?.optionSpecs?.reasoningLevel?.values;
        if (values && values.length > 0) {
          reasoningLevels = [...values];
        }
        const ctx = modelRule.config?.properties?.contextWindow;
        if (ctx !== undefined) {
          contextWindowMaxTokens = ctx;
        }
      }

      const defaultReasoningLevel = pickDefaultReasoningLevel(reasoningLevels);
      entries.push({
        providerId: providerRule.providerId,
        modelId,
        reasoningLevels,
        ...(defaultReasoningLevel ? { defaultReasoningLevel } : {}),
        ...(contextWindowMaxTokens !== undefined ? { contextWindowMaxTokens } : {}),
      });
    }
  }

  return entries;
}

export function readBuiltinProviderConfigFile(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export interface HostReverseRpcResponderOptions {
  resolveAccountAuth(providerId: string): AccountProviderAuth | null;
  resolveProjectToken(
    family: CodingPlanFamily,
    options?: ProjectTokenResolveOptions,
  ): Promise<ProjectTokenMaterial>;
  replyLanguage?: string;
}

export function attachHostReverseRpcResponders(
  transport: ZCodeTransport,
  options: HostReverseRpcResponderOptions,
): () => void {
  return transport.onServerRequest((request) => {
    if (request.method === "session/requestRuntimePreferences") {
      transport.respond(request.id, {
        nativeSearchEnhancementsEnabled: false,
        memoryEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
      });
      return;
    }

    if (request.method === "session/readReplyLanguage") {
      transport.respond(request.id, { language: options.replyLanguage ?? "auto" });
      return;
    }

    if (request.method === "interaction/requestProviderRuntimeHeaders") {
      const parsed = runtimeHeadersParamsSchema.safeParse(request.params ?? {});
      const providerId = parsed.success
        ? (parsed.data.modelSelection?.providerId ?? parsed.data.providerId)
        : undefined;

      const family = familyForProviderId(providerId);
      if (!providerId || !family) {
        transport.respond(request.id, {
          headersApplied: false,
          errorMessage: `Unsupported account provider for runtime headers: ${providerId ?? "unknown"}`,
        });
        return;
      }

      const auth = options.resolveAccountAuth(providerId);
      if (!auth) {
        transport.respond(request.id, {
          headersApplied: false,
          errorMessage: `No ZCode login found for ${providerId}`,
        });
        return;
      }
      if (auth.type === "api-key") {
        transport.respond(request.id, {
          headersApplied: true,
          requestAuth: { apiKey: auth.apiKey },
        });
        return;
      }

      const rejectedFingerprint = parsed.success
        ? parsed.data.rejectedProjectTokenFingerprint
        : undefined;

      void options.resolveProjectToken(family, { rejectedFingerprint }).then(
        (material) => {
          transport.respond(request.id, {
            headersApplied: true,
            requestAuth: {
              apiKey: material.token,
              apiKeyId: material.apiKeyId,
              accountScope: material.accountScope,
            },
          });
        },
        (error: unknown) => {
          const message =
            error instanceof Error ? error.message : "Failed to resolve ZCode runtime auth";
          transport.respond(request.id, {
            headersApplied: false,
            errorMessage: message,
          });
        },
      );
    }
  });
}
