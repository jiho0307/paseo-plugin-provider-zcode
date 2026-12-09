import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { familyForProviderId, type CodingPlanFamily } from "./account";

export const builtinProviderConfigSchema = z.object({
  revision: z.union([z.string().min(1), z.number()]).optional(),
  config: z
    .object({
      providerConfigRules: z
        .object({
          templateRules: z
            .array(
              z.object({
                templateId: z.string().min(1),
                templateNameMap: z.object({ "en-US": z.string().min(1).optional() }).optional(),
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
                providerName: z.string().min(1).nullish(),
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
                providerName: z.string().min(1).nullish(),
                templateId: z.string().min(1).nullish(),
                enabled: z.boolean().nullish(),
                config: z
                  .object({
                    builtinModelIds: z.array(z.string().min(1)).nullish(),
                    access: z
                      .object({ type: z.string().min(1), apiKey: z.string().nullish() })
                      .nullish(),
                  })
                  .nullish(),
              }),
            )
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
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

/** A provider of the built-in configuration that runs on a ZCode account. */
export interface AccountProviderRule {
  readonly providerId: string;
  readonly builtinModelIds: string[] | undefined;
}

function accountRulesOfConfig(
  config: z.infer<typeof builtinProviderConfigSchema>,
): AccountProviderRule[] {
  return (config.config?.providerConfigRules?.providerRules ?? []).flatMap((rule) =>
    rule.config?.access?.type === "zhipu-account"
      ? [{ providerId: rule.providerId, builtinModelIds: rule.config.builtinModelIds }]
      : [],
  );
}

/** The providers of a built-in configuration that run on a ZCode account, none when it holds none. */
export function accountProviderRules(builtinRaw: unknown): AccountProviderRule[] {
  const parsed = builtinProviderConfigSchema.safeParse(builtinRaw);
  return parsed.success ? accountRulesOfConfig(parsed.data) : [];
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
  const rules = accountRulesOfConfig(parsed.data);
  if (rules.length === 0) {
    return null;
  }

  const providers: AccountProviderConfigPayload["providers"] = {};
  const states: AccountProviderConfigPayload["states"] = {};

  for (const rule of rules) {
    const family = familyForProviderId(rule.providerId);
    const entitled = family !== null && entitledFamilies.has(family);
    providers[rule.providerId] = {
      ...(rule.builtinModelIds ? { builtinModelIds: rule.builtinModelIds } : {}),
      access: { type: "zhipu-account", entitled },
    };
    states[rule.providerId] = {
      availability: entitled ? "available" : "unavailable",
      entitled,
      current: entitled,
    };
  }

  // ZCode joins the account and bundled layers by the runtime's path-derived revision.
  const sourceKey = createHash("sha256").update(path.resolve(builtinPath)).digest("hex");
  return {
    revision: `account:paseo-plugin-provider-zcode:${now()}`,
    basedOnZCodeBuiltinRevision: `zcode-builtin:${parsed.data.revision ?? 0}:${sourceKey}`,
    providers,
    states,
  };
}

export interface BuiltinModelEntry {
  providerId: string;
  modelId: string;
  /** The name ZCode gives the provider that runs the model, when its configuration has one. */
  providerName?: string;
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
    (rule) => rule.enabled !== false && rule.config?.access?.type === "zhipu-coding-plan-api-key",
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
      providerName: rule.providerName ?? undefined,
      modelIds: rule.config?.builtinModelIds ?? [],
    }));

  // ZCode layers a personal provider rule over its template, and templateModelRules disable models.
  const templates = parsed.data.config?.providerConfigRules?.templateRules ?? [];
  const templateModelRules = parsed.data.config?.modelConfigRules?.templateModelRules ?? [];
  const apiKeyRules = personalCodingPlanApiKeyRules(personalRaw)
    .filter((rule) => Boolean(rule.config?.access?.apiKey?.trim()))
    .map((rule) => {
      const template = templates.find(({ templateId }) => templateId === rule.templateId);
      const modelIds = rule.config?.builtinModelIds ?? template?.config?.builtinModelIds ?? [];
      return {
        providerId: rule.providerId,
        // ZCode names a provider made from a template after the template, unless its rule names it.
        providerName: rule.providerName ?? template?.templateNameMap?.["en-US"],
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
        ...(providerRule.providerName !== undefined
          ? { providerName: providerRule.providerName }
          : {}),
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

export function readPersonalProviderConfigFile(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}
