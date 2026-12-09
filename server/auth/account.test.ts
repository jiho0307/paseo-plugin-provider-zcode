import { describe, expect, it } from "vitest";
import {
  codingPlanAccountIdentity,
  detectEntitledCodingPlanFamilies,
  extractCodingPlanLoginToken,
  resolveAccountProviderAuth,
} from "./account";

describe("account", () => {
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

  it("names the account of a login by the customer of a BigModel account linked to the ZCode user", () => {
    const store = {
      "oauth:active_provider": "zai_cn",
      "oauth:zai_cn:user_info": JSON.stringify({ user_id: "user-42" }),
      "oauth:linked_bigmodel": JSON.stringify({
        userId: "user-42",
        customerId: "customer-7",
        accessToken: "linked-bm-jwt",
      }),
    };

    expect(codingPlanAccountIdentity(store, "bigmodel")).toEqual({
      accountIdentity: "customer-7",
      zcodeUserId: "user-42",
    });
    expect(codingPlanAccountIdentity(store, "zai")).toEqual({
      accountIdentity: "user-42",
      zcodeUserId: "user-42",
    });
  });

  it("ignores blank linked tokens, falls back to user_id when id is null, and gates direct tokens by active provider", () => {
    expect(
      extractCodingPlanLoginToken(
        {
          "oauth:active_provider": "zai_cn",
          "oauth:zai_cn:user_info": JSON.stringify({ id: null, user_id: "user-42" }),
          "oauth:linked_bigmodel": JSON.stringify({
            userId: "user-42",
            accessToken: "Bearer   ",
          }),
        },
        "bigmodel",
      ),
    ).toBeNull();

    expect(
      extractCodingPlanLoginToken(
        {
          "oauth:active_provider": "zai_cn",
          "oauth:zai_cn:user_info": JSON.stringify({ id: null, user_id: "user-42" }),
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
          "oauth:active_provider": "zai",
          "oauth:zai:access_token": "zai-jwt",
          "oauth:bigmodel:access_token": "stale-bm-jwt",
        },
        "bigmodel",
      ),
    ).toBeNull();
  });
});
