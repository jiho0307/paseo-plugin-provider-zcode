import { describe, expect, it } from "vitest";
import {
  isOfficialMcpOriginTrusted,
  officialMcpAuthRequestSchema,
  resolveOfficialMcpAuthHeaders,
} from "./official-mcp-auth";
import type { AccountProviderRule } from "./provider-config";

const api = "https://zcode.z.ai";
const devListed = { zcodeApiOrigin: api, devTrustedOrigins: "http://127.0.0.1:3999" };

describe("isOfficialMcpOriginTrusted", () => {
  it.each([
    { what: "the origin of the ZCode API", origin: "https://zcode.z.ai", host: devListed },
    {
      what: "a URL of the ZCode API, by its origin",
      origin: "https://zcode.z.ai:443/api",
      host: devListed,
    },
    { what: "an origin with space around it", origin: " https://zcode.z.ai ", host: devListed },
    {
      what: "a loopback origin that the launch lists",
      origin: "http://127.0.0.1:3999",
      host: devListed,
    },
    {
      what: "any loopback origin the launch lists, among others and with space around them",
      origin: "http://localhost:4000",
      host: {
        zcodeApiOrigin: api,
        devTrustedOrigins: " http://127.0.0.1:3999 , http://localhost:4000 ",
      },
    },
  ])("trusts $what", ({ origin, host }) => {
    expect(isOfficialMcpOriginTrusted(origin, host)).toBe(true);
  });

  it.each([
    { what: "another origin", origin: "https://other.example", host: devListed },
    { what: "a subdomain of the ZCode API", origin: "https://api.zcode.z.ai", host: devListed },
    { what: "the ZCode API over http", origin: "http://zcode.z.ai", host: devListed },
    {
      what: "the origin of a ZCode API over http that is not on the loopback interface",
      origin: "http://zcode.example",
      host: { zcodeApiOrigin: "http://zcode.example", devTrustedOrigins: undefined },
    },
    {
      what: "the origin of the ZCode API that carries a user and a password",
      origin: "https://user:pass@zcode.z.ai",
      host: devListed,
    },
    {
      what: "a loopback origin the launch does not list",
      origin: "http://127.0.0.1:3999",
      host: { zcodeApiOrigin: api, devTrustedOrigins: undefined },
    },
    {
      what: "a loopback origin that another loopback origin of the launch does not name",
      origin: "http://127.0.0.1:3999",
      host: { zcodeApiOrigin: api, devTrustedOrigins: "http://127.0.0.1:4000" },
    },
    {
      what: "a remote origin over https that the launch lists for development",
      origin: "https://dev.example",
      host: { zcodeApiOrigin: api, devTrustedOrigins: "https://dev.example" },
    },
    {
      what: "a remote origin over http that the launch lists for development",
      origin: "http://dev.example",
      host: { zcodeApiOrigin: api, devTrustedOrigins: "http://dev.example" },
    },
    { what: "an empty origin", origin: "  ", host: devListed },
  ])("trusts neither $what", ({ origin, host }) => {
    expect(isOfficialMcpOriginTrusted(origin, host)).toBe(false);
  });

  it("trusts no https origin while that of the ZCode API cannot be resolved", () => {
    for (const zcodeApiOrigin of [undefined, "", "zcode.z.ai", "ftp://zcode.z.ai"]) {
      expect(
        isOfficialMcpOriginTrusted("https://zcode.z.ai", {
          zcodeApiOrigin,
          devTrustedOrigins: undefined,
        }),
      ).toBe(false);
    }
  });

  it("refuses non-https target URLs whose origin matches the ZCode API and non-http dev entries", () => {
    expect(
      isOfficialMcpOriginTrusted("blob:https://zcode.z.ai/id", {
        zcodeApiOrigin: "https://zcode.z.ai",
        devTrustedOrigins: undefined,
      }),
    ).toBe(false);
    expect(
      isOfficialMcpOriginTrusted("http://127.0.0.1:3999", {
        zcodeApiOrigin: "https://zcode.z.ai",
        devTrustedOrigins: "blob:http://127.0.0.1:3999/id",
      }),
    ).toBe(false);
  });
});

describe("resolveOfficialMcpAuthHeaders", () => {
  const zaiPlan: AccountProviderRule = {
    providerId: "account:zai-individual-coding-plan",
    builtinModelIds: ["GLM-5.3-Flash"],
  };
  const bigmodelPlan: AccountProviderRule = {
    providerId: "account:bigmodel-individual-coding-plan",
    builtinModelIds: ["GLM-5.3-Flash"],
  };
  const identity = { Authorization: "Bearer zcode-jwt" };
  const loggedIn = {
    "oauth:active_provider": "zai",
    "oauth:zai:user_info": JSON.stringify({ user_id: "user-1" }),
    zcodejwttoken: "zcode-jwt",
  };
  const zaiLogin = { ...loggedIn, "oauth:zai:access_token": "zai-login-token" };

  it("names the account and the Coding Plan it is logged into", () => {
    expect(resolveOfficialMcpAuthHeaders(zaiLogin, [zaiPlan])).toEqual({
      ok: true,
      headers: {
        Authorization: "Bearer zcode-jwt",
        "X-Bigmodel-Authorization": "Bearer zai-login-token",
        "Bigmodel-Target-Type": "PERSONAL",
      },
    });
  });

  it("takes the Coding Plan of the family linked to the account", () => {
    expect(
      resolveOfficialMcpAuthHeaders(
        {
          "oauth:active_provider": "zai_cn",
          "oauth:zai_cn:user_info": JSON.stringify({ user_id: "user-1" }),
          "oauth:linked_bigmodel": JSON.stringify({
            userId: "user-1",
            accessToken: "linked-login-token",
          }),
          zcodejwttoken: "zcode-jwt",
        },
        [bigmodelPlan],
      ),
    ).toEqual({
      ok: true,
      headers: {
        Authorization: "Bearer zcode-jwt",
        "X-Bigmodel-Authorization": "Bearer linked-login-token",
        "Bigmodel-Target-Type": "PERSONAL",
      },
    });
  });

  it("names the account alone when no Coding Plan family is logged into", () => {
    expect(resolveOfficialMcpAuthHeaders(loggedIn, [zaiPlan])).toEqual({
      ok: true,
      headers: identity,
    });
    expect(resolveOfficialMcpAuthHeaders(zaiLogin, [])).toEqual({ ok: true, headers: identity });
  });

  it("names the account alone when two Coding Plan connections are entitled", () => {
    expect(
      resolveOfficialMcpAuthHeaders(
        {
          ...zaiLogin,
          "oauth:linked_bigmodel": JSON.stringify({
            userId: "user-1",
            accessToken: "linked-login-token",
          }),
        },
        [zaiPlan, bigmodelPlan],
      ),
    ).toEqual({ ok: true, headers: identity });
  });

  it("names the account alone when the family has a manual key and no login", () => {
    const providerId = zaiPlan.providerId;
    expect(
      resolveOfficialMcpAuthHeaders(
        {
          ...loggedIn,
          [`account-provider:${providerId}:auth-source`]: "manual",
          [`account-provider:${providerId}:identity`]: "key-1",
          [`account-provider:coding-plan:${providerId}:account:key-1:api-key`]: "sk-manual",
        },
        [zaiPlan],
      ),
    ).toEqual({ ok: true, headers: identity });
  });

  it("takes the plan from the login, whichever credential the provider was switched to", () => {
    const providerId = zaiPlan.providerId;
    expect(
      resolveOfficialMcpAuthHeaders(
        { ...zaiLogin, [`account-provider:${providerId}:auth-source`]: "manual" },
        [zaiPlan],
      ),
    ).toEqual({
      ok: true,
      headers: {
        Authorization: "Bearer zcode-jwt",
        "X-Bigmodel-Authorization": "Bearer zai-login-token",
        "Bigmodel-Target-Type": "PERSONAL",
      },
    });
  });

  it("counts no provider of the account that is not a Coding Plan", () => {
    expect(
      resolveOfficialMcpAuthHeaders(zaiLogin, [
        { providerId: "account:zai-team-coding-plan", builtinModelIds: undefined },
        { providerId: "account:zai-start-plan", builtinModelIds: undefined },
        { providerId: "account:zai-offpeak-idle-plan", builtinModelIds: undefined },
        { providerId: "account:zai-highspeed-card", builtinModelIds: undefined },
        { providerId: "account:bigmodel-start-plan", builtinModelIds: undefined },
        zaiPlan,
      ]),
    ).toEqual({
      ok: true,
      headers: {
        Authorization: "Bearer zcode-jwt",
        "X-Bigmodel-Authorization": "Bearer zai-login-token",
        "Bigmodel-Target-Type": "PERSONAL",
      },
    });
  });

  it.each([
    { what: "nobody logged in", store: {} },
    {
      what: "the profile of the account is missing",
      store: { ...zaiLogin, "oauth:zai:user_info": "" },
    },
    {
      what: "the session token is missing",
      store: { ...zaiLogin, zcodejwttoken: "  " },
    },
    {
      what: "the active provider is one ZCode does not log into, though it has a profile",
      store: {
        ...zaiLogin,
        "oauth:active_provider": "github",
        "oauth:github:user_info": JSON.stringify({ id: "user-1" }),
      },
    },
  ])("answers that the auth is unavailable when $what", ({ store }) => {
    expect(resolveOfficialMcpAuthHeaders(store, [zaiPlan])).toEqual({
      ok: false,
      reason: "official_auth_unavailable",
    });
  });
});

describe("officialMcpAuthRequestSchema", () => {
  const workspace = { workspacePath: "/work", workspaceKey: "/work" };
  const server = {
    requestId: "official-mcp-auth:1",
    workspace,
    pluginId: "image-search",
    mcpKey: "image_search",
    targetOrigin: "https://zcode.z.ai",
  };

  it.each([
    { who: "an MCP server, which names no consumer", params: server },
    {
      who: "the command process of a plugin, which names no MCP server",
      params: {
        requestId: server.requestId,
        workspace,
        pluginId: "zcode-site",
        consumer: "plugin-command",
        targetOrigin: "https://zcode.z.ai",
      },
    },
  ])("accepts the request of $who", ({ params }) => {
    expect(officialMcpAuthRequestSchema.safeParse(params).success).toBe(true);
  });

  it("trims each string, as ZCode does before it looks at the length", () => {
    const parsed = officialMcpAuthRequestSchema.parse({
      ...server,
      pluginId: " image-search ",
      targetOrigin: " https://zcode.z.ai ",
    });
    expect(parsed.pluginId).toBe("image-search");
    expect(parsed.targetOrigin).toBe("https://zcode.z.ai");
  });

  it.each([
    { what: "an MCP server that names no mcpKey", params: { ...server, mcpKey: undefined } },
    {
      what: "the command process of a plugin that names an mcpKey",
      params: { ...server, consumer: "plugin-command" },
    },
    { what: "a consumer outside the contract", params: { ...server, consumer: "agent" } },
    { what: "a field outside the contract", params: { ...server, workspacePath: "/work" } },
    {
      what: "a workspace with a field outside the contract",
      params: { ...server, workspace: { ...workspace, url: "/work" } },
    },
    { what: "a target origin that is empty", params: { ...server, targetOrigin: "  " } },
    {
      what: "a workspace without its key",
      params: { ...server, workspace: { workspacePath: "/work" } },
    },
  ])("rejects the request of $what", ({ params }) => {
    expect(officialMcpAuthRequestSchema.safeParse(params).success).toBe(false);
  });
});
