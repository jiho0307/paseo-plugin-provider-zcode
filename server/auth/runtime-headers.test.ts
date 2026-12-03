import { describe, expect, it } from "vitest";
import {
  attachHostReverseRpcResponders,
  buildAccountProviderConfig,
  createProjectTokenResolver,
  detectEntitledCodingPlanFamilies,
  extractCodingPlanLoginToken,
  findPersonalCodingPlanApiKey,
  resolveAccountProviderAuth,
  resolveBuiltinModelCatalog,
} from "./runtime-headers";
import type { ZCodeNotification, ZCodeRequestId, ZCodeServerRequest } from "../transport/protocol";
import type { ZCodeTransport } from "../transport/stdio";

function createFakeTransport() {
  const responses: Array<{ id: ZCodeRequestId; result: unknown }> = [];
  const serverRequestListeners: Array<(req: ZCodeServerRequest) => void> = [];

  const transport: ZCodeTransport = {
    async request() {
      return {};
    },
    notify() {},
    respond(id, result) {
      responses.push({ id, result });
    },
    respondError() {},
    onNotification(_listener: (notification: ZCodeNotification) => void) {
      return () => {};
    },
    onServerRequest(listener) {
      serverRequestListeners.push(listener);
      return () => {
        const idx = serverRequestListeners.indexOf(listener);
        if (idx >= 0) {
          serverRequestListeners.splice(idx, 1);
        }
      };
    },
    onStderr() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    async close() {},
  };

  function emitServerRequest(request: ZCodeServerRequest): void {
    for (const listener of serverRequestListeners) {
      listener(request);
    }
  }

  return { transport, responses, emitServerRequest };
}

describe("runtime-headers", () => {
  it("extracts direct zai/bigmodel OAuth tokens and linked bigmodel token when bound to active user", () => {
    expect(extractCodingPlanLoginToken({ "oauth:zai:access_token": "Bearer zai-jwt" }, "zai")).toBe(
      "zai-jwt",
    );

    expect(
      extractCodingPlanLoginToken(
        {
          "oauth:active_provider": "zai_cn",
          "oauth:zai_cn:user_info": JSON.stringify({ user_id: "user-42" }),
          "oauth:linked_bigmodel": JSON.stringify({
            userId: "user-42",
            accessToken: "linked-bm-jwt",
          }),
        },
        "bigmodel",
      ),
    ).toBe("linked-bm-jwt");

    expect(
      extractCodingPlanLoginToken(
        {
          "oauth:active_provider": "zai_cn",
          "oauth:zai_cn:user_info": JSON.stringify({ user_id: "user-99" }),
          "oauth:linked_bigmodel": JSON.stringify({
            userId: "user-42",
            accessToken: "stale-jwt",
          }),
        },
        "bigmodel",
      ),
    ).toBeNull();
  });

  it("exchanges an OAuth login token for a cached project access token", async () => {
    const requests: Array<[string, string | null]> = [];
    let nowMs = 1_700_000_000_000;

    const resolver = createProjectTokenResolver({
      readStore: () => ({
        "oauth:zai:access_token": "zai-login-jwt",
      }),
      now: () => nowMs,
      fetchJson: async (url, init) => {
        requests.push([url, new Headers(init.headers).get("authorization")]);
        if (url.endsWith("/api/biz/customer/getCustomerInfo")) {
          return {
            data: {
              organizations: [
                {
                  organizationId: "org-1",
                  organizationName: "默认机构",
                  projects: [{ projectId: "proj-1", projectName: "默认项目", projectType: "1" }],
                },
              ],
            },
          };
        }
        if (url.endsWith("/api/biz/v1/organization/org-1/projects/proj-1/api_keys")) {
          return {
            data: [{ apiKey: "key-1", name: "zcode-api-key" }],
          };
        }
        if (
          url.endsWith(
            "/api/biz/v1/organization/org-1/projects/proj-1/api_keys/key-1/access_tokens",
          )
        ) {
          return {
            data: {
              accessToken: "pat-token-1",
              expiresIn: 3600,
            },
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const first = await resolver.resolve("zai");
    expect(first).toEqual({
      token: "pat-token-1",
      apiKeyId: "key-1",
      accountScope: "99cede5f972f57d28bebae5d61fde3f5f057f4115e67af33bdd794146dafac8f",
    });
    expect(requests.map(([url]) => url)).toEqual([
      "https://api.z.ai/api/biz/customer/getCustomerInfo",
      "https://api.z.ai/api/biz/v1/organization/org-1/projects/proj-1/api_keys",
      "https://api.z.ai/api/biz/v1/organization/org-1/projects/proj-1/api_keys/key-1/access_tokens",
    ]);

    // Second call within TTL uses cache without extra network requests.
    nowMs += 10_000;
    const second = await resolver.resolve("zai");
    expect(second.token).toBe("pat-token-1");
    expect(requests).toHaveLength(3);
    expect(requests.map(([, authorization]) => authorization)).toEqual([
      "zai-login-jwt",
      "Bearer zai-login-jwt",
      "Bearer zai-login-jwt",
    ]);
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

    const payload = buildAccountProviderConfig(
      builtin,
      "/opt/zcode/provider/zcode-builtin.json",
      new Set(["zai"]),
      () => 12345,
    );

    expect(payload).toEqual({
      revision: "account:paseo-native:12345",
      basedOnZCodeBuiltinRevision:
        "zcode-builtin:47:a83c538c3e14ce4e4f5e20acbead2ffc941ac23853a528e71d4db8bedddabd5f",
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

  it("answers runtime preferences, reply language, and provider runtime headers reverse RPCs", async () => {
    const { transport, responses, emitServerRequest } = createFakeTransport();

    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: () => ({ type: "oauth", family: "zai" }),
      resolveProjectToken: async (family) => {
        expect(family).toBe("zai");
        return {
          token: "pat-live-1",
          apiKeyId: "key-1",
          accountScope: "scope-1",
        };
      },
    });

    emitServerRequest({ id: 10, method: "session/requestRuntimePreferences", params: {} });
    emitServerRequest({ id: 11, method: "session/readReplyLanguage", params: {} });
    emitServerRequest({
      id: 12,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(responses).toEqual([
      {
        id: 10,
        result: {
          nativeSearchEnhancementsEnabled: false,
          memoryEnabled: false,
          askUserQuestionAutoResolutionEnabled: false,
        },
      },
      {
        id: 11,
        result: { language: "auto" },
      },
      {
        id: 12,
        result: {
          headersApplied: true,
          requestAuth: {
            apiKey: "pat-live-1",
            apiKeyId: "key-1",
            accountScope: "scope-1",
          },
        },
      },
    ]);
  });

  it("follows the ZCode auth source when choosing between a manual key and OAuth", () => {
    const providerId = "account:zai-individual-coding-plan";
    const manualKey = (identity: string) =>
      `account-provider:coding-plan:${providerId}:account:${identity}:api-key`;
    const oauthToken = { "oauth:zai:access_token": "Bearer zai-jwt" };

    expect(
      resolveAccountProviderAuth(providerId, {
        ...oauthToken,
        [`account-provider:${providerId}:identity`]: "key-1",
        [`account-provider:${providerId}:auth-source`]: "manual",
        [manualKey("key-1")]: "sk-manual",
      }),
    ).toEqual({ type: "api-key", apiKey: "sk-manual" });
    expect(
      resolveAccountProviderAuth(providerId, {
        [`account-provider:${providerId}:identity`]: "key-2",
        [`account-provider:${providerId}:auth-source`]: "manual",
        [manualKey("key-1")]: "sk-stale",
      }),
    ).toBe(null);
    expect(
      resolveAccountProviderAuth(providerId, {
        ...oauthToken,
        [`account-provider:${providerId}:identity`]: "user-1",
        [`account-provider:${providerId}:auth-source`]: "oauth",
        [manualKey("key-1")]: "sk-stale",
      }),
    ).toEqual({ type: "oauth", family: "zai" });
    expect(resolveAccountProviderAuth(providerId, oauthToken)).toEqual({
      type: "oauth",
      family: "zai",
    });
    expect(
      resolveAccountProviderAuth(providerId, {
        [`account-provider:${providerId}:auth-source`]: "oauth",
      }),
    ).toBe(null);
    expect(resolveAccountProviderAuth("zai-api", oauthToken)).toBe(null);

    expect(detectEntitledCodingPlanFamilies(oauthToken)).toEqual(new Set(["zai"]));
    expect(detectEntitledCodingPlanFamilies({})).toEqual(new Set());
  });

  it("answers runtime headers with the manual key or an OAuth project token per auth source", async () => {
    const { transport, responses, emitServerRequest } = createFakeTransport();
    const exchanged: string[] = [];

    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: (providerId) =>
        providerId === "account:zai-individual-coding-plan"
          ? { type: "api-key", apiKey: "sk-manual" }
          : providerId === "account:bigmodel-individual-coding-plan"
            ? { type: "oauth", family: "bigmodel" }
            : null,
      resolveProjectToken: async (family) => {
        exchanged.push(family);
        return { token: "pat-bm", apiKeyId: "k", accountScope: "s" };
      },
    });

    emitServerRequest({
      id: 20,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });
    emitServerRequest({
      id: 21,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:bigmodel-individual-coding-plan" },
    });
    emitServerRequest({
      id: 22,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-team-coding-plan" },
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(exchanged).toEqual(["bigmodel"]);
    expect(responses).toEqual([
      { id: 20, result: { headersApplied: true, requestAuth: { apiKey: "sk-manual" } } },
      {
        id: 22,
        result: {
          headersApplied: false,
          errorMessage:
            "Unsupported account provider for runtime headers: account:zai-team-coding-plan",
        },
      },
      {
        id: 21,
        result: {
          headersApplied: true,
          requestAuth: { apiKey: "pat-bm", apiKeyId: "k", accountScope: "s" },
        },
      },
    ]);
  });

  it("resolves builtin model catalog with cascaded reasoning levels and context windows", () => {
    const builtin = {
      revision: 47,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "account:zai-individual-coding-plan",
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
        reasoningLevels: ["low", "high", "max"],
        defaultReasoningLevel: "high",
        contextWindowMaxTokens: 1_000_000,
      },
      {
        providerId: "account:zai-individual-coding-plan",
        modelId: "GLM-5.2",
        reasoningLevels: ["disabled", "high", "max"],
        defaultReasoningLevel: "high",
        contextWindowMaxTokens: 1_000_000,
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
              config: { builtinModelIds: ["GLM-5.4", "GLM-5-Turbo", "GLM-5.3-Flash"] },
            },
          ],
          providerRules: [
            {
              providerId: "account:zai-individual-coding-plan",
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

    const entry = (providerId: string, modelId: string) => ({
      providerId,
      modelId,
      reasoningLevels: ["low", "high"],
      defaultReasoningLevel: "high",
      contextWindowMaxTokens: 1_000_000,
    });
    expect(resolveBuiltinModelCatalog(builtin, new Set(), personal)).toEqual([
      entry("zai-api", "GLM-5.4"),
      entry("zai-api", "GLM-5.3-Flash"),
    ]);
    expect(resolveBuiltinModelCatalog(builtin, new Set(["zai"]), personal)).toEqual([
      entry("account:zai-individual-coding-plan", "GLM-5.3-Flash"),
      entry("zai-api", "GLM-5.4"),
    ]);
    expect(findPersonalCodingPlanApiKey(personal, "zai-api")).toEqual({
      providerId: "zai-api",
      apiKey: "zai-key",
    });
    expect(findPersonalCodingPlanApiKey(personal, "bigmodel-api")).toBe(null);
    expect(findPersonalCodingPlanApiKey(null, "zai-api")).toBe(null);
  });
});
