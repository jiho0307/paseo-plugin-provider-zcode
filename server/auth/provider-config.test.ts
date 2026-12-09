import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  accountProviderRules,
  buildAccountProviderConfig,
  findPersonalCodingPlanApiKey,
  resolveBuiltinModelCatalog,
} from "./provider-config";

describe("provider-config", () => {
  it("names each provider of the built-in configuration that runs on a ZCode account", () => {
    expect(
      accountProviderRules({
        revision: 47,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: "custom:openai",
                config: { access: { type: "api-key" } },
              },
              {
                providerId: "account:zai-individual-coding-plan",
                providerName: "Z.AI Individual Coding Plan",
                config: {
                  builtinModelIds: ["glm-5", "glm-4.7"],
                  access: {
                    type: "zhipu-account",
                    accountType: "zai",
                    mode: "individual-coding-plan",
                  },
                },
              },
              {
                providerId: "account:zai-highspeed-card",
                config: {
                  access: { type: "zhipu-account", accountType: "zai", mode: "highspeed" },
                },
              },
              {
                providerId: "account:bigmodel-individual-coding-plan",
                config: {
                  access: {
                    type: "zhipu-account",
                    accountType: "bigmodel",
                    mode: "individual-coding-plan",
                  },
                },
              },
            ],
          },
        },
      }),
    ).toEqual([
      {
        providerId: "account:zai-individual-coding-plan",
        builtinModelIds: ["glm-5", "glm-4.7"],
      },
      { providerId: "account:zai-highspeed-card", builtinModelIds: undefined },
      {
        providerId: "account:bigmodel-individual-coding-plan",
        builtinModelIds: undefined,
      },
    ]);
  });

  it("names no rule in a configuration that cannot be read as one", () => {
    for (const builtin of [null, "{", { revision: 47 }, { config: { providerConfigRules: {} } }]) {
      expect(accountProviderRules(builtin)).toEqual([]);
    }
  });

  it("builds provider/updateAccountConfig payload from zcode-builtin.json", () => {
    const builtin = {
      revision: 47,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "account:zai-individual-coding-plan",
              config: {
                builtinModelIds: ["glm-5", "glm-4.7"],
                access: {
                  type: "zhipu-account",
                  accountType: "zai",
                  mode: "individual-coding-plan",
                },
              },
            },
            {
              providerId: "account:zai-start-plan",
              config: {
                builtinModelIds: ["GLM-5-Turbo"],
                access: { type: "zhipu-account", accountType: "zai", mode: "start-plan" },
              },
            },
            {
              providerId: "account:bigmodel-individual-coding-plan",
              config: {
                builtinModelIds: ["glm-5"],
                access: {
                  type: "zhipu-account",
                  accountType: "bigmodel",
                  mode: "individual-coding-plan",
                },
              },
            },
          ],
        },
      },
    };

    const builtinPath = "/opt/zcode/provider/zcode-builtin.json";
    const payload = buildAccountProviderConfig(builtin, builtinPath, new Set(["zai"]), () => 12345);

    expect(payload).toEqual({
      revision: "account:paseo-plugin-provider-zcode:12345",
      // ZCode hashes the absolute path, which carries a drive letter on Windows.
      basedOnZCodeBuiltinRevision: `zcode-builtin:47:${createHash("sha256").update(resolve(builtinPath)).digest("hex")}`,
      providers: {
        "account:zai-individual-coding-plan": {
          builtinModelIds: ["glm-5", "glm-4.7"],
          access: { type: "zhipu-account", entitled: true },
        },
        "account:zai-start-plan": {
          builtinModelIds: ["GLM-5-Turbo"],
          access: { type: "zhipu-account", entitled: false },
        },
        "account:bigmodel-individual-coding-plan": {
          builtinModelIds: ["glm-5"],
          access: { type: "zhipu-account", entitled: false },
        },
      },
      states: {
        "account:zai-individual-coding-plan": {
          availability: "available",
          entitled: true,
          current: true,
        },
        "account:zai-start-plan": {
          availability: "unavailable",
          entitled: false,
          current: false,
        },
        "account:bigmodel-individual-coding-plan": {
          availability: "unavailable",
          entitled: false,
          current: false,
        },
      },
    });
  });

  it("resolves builtin model catalog with cascaded reasoning levels and context windows", () => {
    const builtin = {
      revision: 47,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "account:zai-individual-coding-plan",
              providerName: "Z.AI Individual Coding Plan",
              config: {
                builtinModelIds: ["GLM-5.3-Flash", "GLM-5.2"],
                access: { type: "zhipu-account", accountType: "zai" },
              },
            },
            {
              providerId: "account:zai-start-plan",
              config: {
                builtinModelIds: ["GLM-5-Turbo"],
                access: { type: "zhipu-account", accountType: "zai", mode: "start-plan" },
              },
            },
            {
              providerId: "account:bigmodel-individual-coding-plan",
              config: {
                builtinModelIds: ["GLM-5.3-Flash"],
                access: { type: "zhipu-account", accountType: "bigmodel" },
              },
            },
          ],
        },
        modelConfigRules: {
          modelRules: [
            {
              modelMatch: ".*",
              config: {
                properties: { contextWindow: 1_000_000 },
                optionSpecs: { reasoningLevel: { values: ["low", "high", "max"] } },
              },
            },
            {
              modelMatch: ".*GLM-5\\.2.*",
              config: {
                optionSpecs: { reasoningLevel: { values: ["disabled", "high", "max"] } },
              },
            },
            {
              modelMatch: ".*GLM-5-Turbo.*",
              config: {
                properties: { contextWindow: 200_000 },
                optionSpecs: { reasoningLevel: { values: ["disabled", "enabled"] } },
              },
            },
          ],
        },
      },
    };

    expect(resolveBuiltinModelCatalog(builtin, new Set())).toEqual([]);
    expect(resolveBuiltinModelCatalog(builtin, new Set(["zai"]))).toEqual([
      {
        providerId: "account:zai-individual-coding-plan",
        modelId: "GLM-5.3-Flash",
        providerName: "Z.AI Individual Coding Plan",
        reasoningLevels: ["low", "high", "max"],
        defaultReasoningLevel: "high",
        contextWindowMaxTokens: 1_000_000,
      },
      {
        providerId: "account:zai-individual-coding-plan",
        modelId: "GLM-5.2",
        providerName: "Z.AI Individual Coding Plan",
        reasoningLevels: ["disabled", "high", "max"],
        defaultReasoningLevel: "high",
        contextWindowMaxTokens: 1_000_000,
      },
    ]);
  });

  it("lists built-in models whose provider has no display name", () => {
    const builtin = {
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "account:zai-individual-coding-plan",
              providerName: null,
              config: {
                builtinModelIds: ["GLM-5.3-Flash"],
                access: { type: "zhipu-account" },
              },
            },
          ],
        },
      },
    };

    expect(resolveBuiltinModelCatalog(builtin, new Set(["zai"]))).toEqual([
      {
        providerId: "account:zai-individual-coding-plan",
        modelId: "GLM-5.3-Flash",
        reasoningLevels: [],
      },
    ]);
  });

  it("adds Coding Plan API key providers from the personal provider config", () => {
    const builtin = {
      revision: 47,
      config: {
        providerConfigRules: {
          templateRules: [
            {
              templateId: "zai-api",
              templateNameMap: { "zh-CN": "Z.ai Coding Plan", "en-US": "Z.ai Coding Plan" },
              config: { builtinModelIds: ["GLM-5.4", "GLM-5-Turbo", "GLM-5.3-Flash"] },
            },
          ],
          providerRules: [
            {
              providerId: "account:zai-individual-coding-plan",
              providerName: "Z.AI Individual Coding Plan",
              config: {
                builtinModelIds: ["GLM-5.3-Flash"],
                access: { type: "zhipu-account", accountType: "zai" },
              },
            },
          ],
        },
        modelConfigRules: {
          modelRules: [
            {
              modelMatch: ".*",
              config: {
                properties: { contextWindow: 1_000_000 },
                optionSpecs: { reasoningLevel: { values: ["low", "high"] } },
              },
            },
          ],
          templateModelRules: [
            { templateId: "zai-api", modelId: "GLM-5.4", config: { enabled: true } },
            { templateId: "zai-api", modelId: "GLM-5-Turbo", config: { enabled: false } },
          ],
        },
      },
    };
    const personal = {
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "zai-api",
              templateId: "zai-api",
              config: { access: { type: "zhipu-coding-plan-api-key", apiKey: "zai-key" } },
            },
            {
              providerId: "custom-openai",
              config: { access: { type: "api-key", apiKey: "other-key" } },
            },
          ],
        },
      },
    };

    const entry = (providerId: string, providerName: string, modelId: string) => ({
      providerId,
      modelId,
      providerName,
      reasoningLevels: ["low", "high"],
      defaultReasoningLevel: "high",
      contextWindowMaxTokens: 1_000_000,
    });
    expect(resolveBuiltinModelCatalog(builtin, new Set(), personal)).toEqual([
      entry("zai-api", "Z.ai Coding Plan", "GLM-5.4"),
      entry("zai-api", "Z.ai Coding Plan", "GLM-5.3-Flash"),
    ]);
    expect(resolveBuiltinModelCatalog(builtin, new Set(["zai"]), personal)).toEqual([
      entry("account:zai-individual-coding-plan", "Z.AI Individual Coding Plan", "GLM-5.3-Flash"),
      entry("zai-api", "Z.ai Coding Plan", "GLM-5.4"),
    ]);
    expect(findPersonalCodingPlanApiKey(personal, "zai-api")).toEqual({
      providerId: "zai-api",
      apiKey: "zai-key",
    });

    const sparsePersonal = {
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "zai-api",
              providerName: null,
              templateId: "zai-api",
              config: {
                builtinModelIds: null,
                access: { type: "zhipu-coding-plan-api-key", apiKey: "zai-key" },
              },
            },
            {
              providerId: "disabled-plan",
              templateId: "zai-api",
              enabled: false,
              config: { access: { type: "zhipu-coding-plan-api-key", apiKey: "disabled-key" } },
            },
            {
              providerId: "cleared-plan",
              templateId: "zai-api",
              config: { access: { type: "zhipu-coding-plan-api-key", apiKey: "   " } },
            },
            {
              providerId: "other-cleared",
              templateId: null,
              config: { access: null },
            },
          ],
        },
      },
    };
    expect(resolveBuiltinModelCatalog(builtin, new Set(), sparsePersonal)).toEqual([
      entry("zai-api", "Z.ai Coding Plan", "GLM-5.4"),
      entry("zai-api", "Z.ai Coding Plan", "GLM-5.3-Flash"),
    ]);
    expect(
      findPersonalCodingPlanApiKey(
        {
          config: {
            providerConfigRules: {
              providerRules: [
                {
                  providerId: "disabled-plan",
                  templateId: "zai-api",
                  enabled: false,
                  config: { access: { type: "zhipu-coding-plan-api-key", apiKey: "disabled-key" } },
                },
              ],
            },
          },
        },
        "zai-api",
      ),
    ).toBeNull();
    expect(findPersonalCodingPlanApiKey(personal, "bigmodel-api")).toBe(null);
    expect(findPersonalCodingPlanApiKey(null, "zai-api")).toBe(null);
  });

  it("names the provider of a model as ZCode does, and names none that ZCode leaves unnamed", () => {
    const builtin = {
      revision: 47,
      config: {
        providerConfigRules: {
          templateRules: [
            {
              templateId: "named",
              templateNameMap: { "en-US": "Named Plan" },
              config: { builtinModelIds: ["glm-named"] },
            },
            { templateId: "bare", config: { builtinModelIds: ["glm-bare"] } },
          ],
          providerRules: [
            {
              providerId: "account:zai-individual-coding-plan",
              config: {
                builtinModelIds: ["glm-account"],
                access: { type: "zhipu-account", accountType: "zai" },
              },
            },
          ],
        },
      },
    };
    const key = { type: "zhipu-coding-plan-api-key", apiKey: "zai-key" };
    const personal = {
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: "personal-named", templateId: "named", config: { access: key } },
            {
              providerId: "personal-renamed",
              providerName: "Work key",
              templateId: "named",
              // A rule lists its own models where ZCode shows the ones of its template.
              config: { builtinModelIds: ["glm-renamed"], access: key },
            },
            { providerId: "personal-bare", templateId: "bare", config: { access: key } },
          ],
        },
      },
    };

    expect(resolveBuiltinModelCatalog(builtin, new Set(["zai"]), personal)).toEqual([
      {
        providerId: "account:zai-individual-coding-plan",
        modelId: "glm-account",
        reasoningLevels: [],
      },
      {
        providerId: "personal-named",
        modelId: "glm-named",
        providerName: "Named Plan",
        reasoningLevels: [],
      },
      {
        providerId: "personal-renamed",
        modelId: "glm-renamed",
        providerName: "Work key",
        reasoningLevels: [],
      },
      { providerId: "personal-bare", modelId: "glm-bare", reasoningLevels: [] },
    ]);
  });
});
