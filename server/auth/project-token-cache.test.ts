import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createProjectTokenResolver } from "./project-token";
import {
  createResolver,
  ENABLED_TOKEN,
  envelope,
  PERSONAL_ORGANIZATION,
  refused,
  type ResolverHooks,
  ROTATED,
  SIGNED_IN,
  START_MS,
  SWITCHED,
  tokenRequests,
} from "./project-token-fixtures";

describe("a retry made after a project token was rejected", () => {
  /** The fingerprint ZCode computes of a token, which it names when the model refused the token. */
  function fingerprintOf(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  it("is refused when it names the rejected token but not the account it was minted for", async () => {
    const { resolver, requests } = createResolver([envelope(200, ENABLED_TOKEN)], () => START_MS);
    const first = await resolver.resolve("zai");

    const failure: unknown = await resolver
      .resolve("zai", { rejectedFingerprint: fingerprintOf(first.token) })
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_scope_invalidated",
      message: "project_token_scope_invalidated",
    });
    expect(tokenRequests(requests)).toHaveLength(1);
  });

  it("is minted for the account the rejected token was minted for", async () => {
    const { resolver, requests } = createResolver(
      [envelope(200, ENABLED_TOKEN), envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-2" })],
      () => START_MS,
    );
    const first = await resolver.resolve("zai");

    const second = await resolver.resolve("zai", {
      rejectedFingerprint: fingerprintOf(first.token),
      expectedAccountScope: first.accountScope,
    });

    expect(second).toEqual({ ...first, token: "pat-2" });
    expect(tokenRequests(requests)).toHaveLength(2);
  });

  it("is minted for the account whose login token ZCode rotated since the rejected token was minted", async () => {
    const hooks: ResolverHooks = {};
    const { resolver, requests } = createResolver(
      [envelope(200, ENABLED_TOKEN), envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-2" })],
      () => START_MS,
      hooks,
    );
    const first = await resolver.resolve("zai");
    hooks.store = () => ROTATED;

    const second = await resolver.resolve("zai", {
      rejectedFingerprint: fingerprintOf(first.token),
      expectedAccountScope: first.accountScope,
    });

    expect(second).toEqual({ ...first, token: "pat-2" });
    expect(tokenRequests(requests)).toHaveLength(2);
  });

  it("is refused when another account was signed in since the rejected token was minted", async () => {
    const hooks: ResolverHooks = {};
    const { resolver, requests } = createResolver(
      [envelope(200, ENABLED_TOKEN), envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-2" })],
      () => START_MS,
      hooks,
    );
    const first = await resolver.resolve("zai");
    hooks.store = () => SWITCHED;

    const failure: unknown = await resolver
      .resolve("zai", {
        rejectedFingerprint: fingerprintOf(first.token),
        expectedAccountScope: first.accountScope,
      })
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: "project_token_scope_invalidated" });
    // Nothing is asked of ZCode for an account that the retry is not for.
    expect(tokenRequests(requests)).toHaveLength(1);
  });

  it("is refused, and its token kept for nobody, when another account is signed in while it is minted", async () => {
    const hooks: ResolverHooks = {};
    const { resolver, requests } = createResolver(
      [
        envelope(200, ENABLED_TOKEN),
        envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-2" }),
        envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-3" }),
      ],
      () => START_MS,
      hooks,
    );
    const first = await resolver.resolve("zai");
    hooks.beforeTokenResponse = () => {
      hooks.store = () => SWITCHED;
    };

    const failure: unknown = await resolver
      .resolve("zai", {
        rejectedFingerprint: fingerprintOf(first.token),
        expectedAccountScope: first.accountScope,
      })
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: "project_token_scope_invalidated" });
    // The account that is signed in now gets a token of its own, not the one minted in between.
    const current = await resolver.resolve("zai");
    expect(current.token).toBe("pat-3");
    expect(current.accountScope).not.toBe(first.accountScope);
    expect(tokenRequests(requests)).toHaveLength(3);
  });

  it("forgets the rejected token before another is asked for, so a failed request is not answered with it again", async () => {
    const { resolver, requests } = createResolver(
      [
        envelope(200, ENABLED_TOKEN),
        refused(503),
        refused(503),
        envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-2" }),
      ],
      () => START_MS,
    );
    const first = await resolver.resolve("zai");

    const failure: unknown = await resolver
      .resolve("zai", {
        rejectedFingerprint: fingerprintOf(first.token),
        expectedAccountScope: first.accountScope,
      })
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: "project_token_http_error", status: 503 });
    // Only the retry after a 401 names a token. A model call that comes next asks without one.
    const next = await resolver.resolve("zai");
    expect(next.token).toBe("pat-2");
    expect(tokenRequests(requests)).toHaveLength(4);
  });

  it("leaves the token that replaced the rejected one, where a late rejection names the old token", async () => {
    const { resolver, requests } = createResolver(
      [envelope(200, ENABLED_TOKEN), envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-2" })],
      () => START_MS,
    );
    const first = await resolver.resolve("zai");
    await resolver.resolve("zai", {
      rejectedFingerprint: fingerprintOf(first.token),
      expectedAccountScope: first.accountScope,
    });

    const current = await resolver.resolve("zai", {
      rejectedFingerprint: fingerprintOf(first.token),
      expectedAccountScope: first.accountScope,
    });

    expect(current.token).toBe("pat-2");
    expect(tokenRequests(requests)).toHaveLength(2);
  });
});

describe("requests for a token made at once", () => {
  it("share one exchange", async () => {
    const { resolver, requests } = createResolver([envelope(200, ENABLED_TOKEN)], () => START_MS);

    const materials = await Promise.all([resolver.resolve("zai"), resolver.resolve("zai")]);

    expect(materials.map((material) => material.token)).toEqual(["pat-token-1", "pat-token-1"]);
    expect(requests).toEqual([
      "https://api.z.ai/api/biz/customer/getCustomerInfo",
      "https://api.z.ai/api/biz/v1/organization/org-1/projects/proj-1/api_keys",
      "https://api.z.ai/api/biz/v1/organization/org-1/projects/proj-1/api_keys/key-1/access_tokens",
    ]);
  });
});

describe("a token refreshed before it ends", () => {
  it("is kept, and asked for again 5s later, when the refresh fails in a way that may pass", async () => {
    let nowMs = START_MS;
    const { resolver, requests } = createResolver(
      [
        envelope(200, ENABLED_TOKEN),
        refused(503),
        envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-token-2" }),
      ],
      () => nowMs,
    );
    await resolver.resolve("zai");

    // 119s before the token ends it is refreshed, and ZCode does not retry while it still has one.
    nowMs = START_MS + 3_481_000;
    const kept = await resolver.resolve("zai");
    expect(kept.token).toBe("pat-token-1");
    expect(tokenRequests(requests)).toHaveLength(2);

    nowMs += 4_999;
    expect((await resolver.resolve("zai")).token).toBe("pat-token-1");
    expect(tokenRequests(requests)).toHaveLength(2);

    nowMs += 1;
    expect((await resolver.resolve("zai")).token).toBe("pat-token-2");
    expect(tokenRequests(requests)).toHaveLength(3);
  });

  it("is not returned when the signed-in account changes during a transient refresh failure", async () => {
    let nowMs = START_MS;
    let store: Record<string, string> = SIGNED_IN;
    const { resolver } = createResolver([envelope(200, ENABLED_TOKEN), refused(503)], () => nowMs, {
      store: () => store,
      beforeTokenResponse() {
        if (nowMs > START_MS) store = SWITCHED;
      },
    });
    await resolver.resolve("zai");

    nowMs = START_MS + 3_481_000;
    await expect(resolver.resolve("zai")).rejects.toMatchObject({
      code: "project_token_scope_invalidated",
    });
  });

  it("is not kept when the refresh is refused", async () => {
    let nowMs = START_MS;
    const { resolver } = createResolver([envelope(200, ENABLED_TOKEN), refused(403)], () => nowMs);
    await resolver.resolve("zai");

    nowMs = START_MS + 3_481_000;
    await expect(resolver.resolve("zai")).rejects.toMatchObject({
      code: "project_token_http_error",
      status: 403,
    });
  });
});

describe("a key that is gone", () => {
  it("is looked up again after ZCode answers that it does not exist", async () => {
    let keys = [{ apiKey: "key-1", name: "zcode-api-key" }];
    const { resolver, requests } = createResolver(
      [refused(404), envelope(200, ENABLED_TOKEN)],
      () => START_MS,
      { apiKeys: () => keys },
    );

    await expect(resolver.resolve("zai")).rejects.toMatchObject({ status: 404 });
    // ZCode Desktop created the key again.
    keys = [{ apiKey: "key-2", name: "zcode-api-key" }];
    const material = await resolver.resolve("zai");

    expect(material.apiKeyId).toBe("key-2");
    expect(requests.map((url) => new URL(url).pathname)).toEqual([
      "/api/biz/customer/getCustomerInfo",
      "/api/biz/v1/organization/org-1/projects/proj-1/api_keys",
      "/api/biz/v1/organization/org-1/projects/proj-1/api_keys/key-1/access_tokens",
      "/api/biz/customer/getCustomerInfo",
      "/api/biz/v1/organization/org-1/projects/proj-1/api_keys",
      "/api/biz/v1/organization/org-1/projects/proj-1/api_keys/key-2/access_tokens",
    ]);
  });
});

describe("envelope codes, JSON 404 invalidation, and scope/rotation cache isolation", () => {
  it("invalidates cached location on JSON code 404 from access_tokens", async () => {
    let keyId = "key-1";
    const { resolver, requests } = createResolver(
      [
        envelope(200, ENABLED_TOKEN),
        envelope(404, null),
        envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-token-2" }),
      ],
      () => START_MS,
      { apiKeys: () => [{ apiKey: keyId, name: "zcode-api-key" }] },
    );

    const first = await resolver.resolve("zai");
    keyId = "key-2";
    await expect(
      resolver.resolve("zai", {
        rejectedFingerprint: createHash("sha256").update(first.token).digest("hex"),
        expectedAccountScope: first.accountScope,
      }),
    ).rejects.toMatchObject({ code: "project_token_exchange_invalid", status: 404 });

    const second = await resolver.resolve("zai");
    expect(second.apiKeyId).toBe("key-2");
    expect(second.token).toBe("pat-token-2");
    expect(requests.filter((url) => url.endsWith("/api_keys"))).toHaveLength(2);
  });

  it("does not serve stale accountScope when zcodejwttoken changes with the same login token", async () => {
    let store = SIGNED_IN;
    const { resolver } = createResolver(
      [
        envelope(200, ENABLED_TOKEN),
        envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-token-2" }),
      ],
      () => START_MS,
      { store: () => store },
    );

    const first = await resolver.resolve("zai");
    store = { ...SIGNED_IN, zcodejwttoken: "zcode-jwt-rotated" };
    const second = await resolver.resolve("zai");

    expect(second.token).toBe("pat-token-2");
    expect(second.accountScope).not.toBe(first.accountScope);
  });

  it("does not let an out-of-order mint for an older login token clobber a newer login cache", async () => {
    let store = SIGNED_IN;
    const gate = Promise.withResolvers<void>();
    let tokenCalls = 0;

    const resolver = createProjectTokenResolver({
      readStore: async () => store,
      now: () => START_MS,
      fetchJson: async (url) => {
        if (url.endsWith("/getCustomerInfo")) {
          return { code: 200, data: { organizations: [PERSONAL_ORGANIZATION] } };
        }
        if (url.endsWith("/api_keys")) {
          return { code: 200, data: [{ apiKey: "key-1", name: "zcode-api-key" }] };
        }
        tokenCalls += 1;
        if (tokenCalls === 1) {
          await gate.promise;
          return envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-old" });
        }
        return envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-new" });
      },
    });

    const oldRequest = resolver.resolve("zai");
    // Wait until the first mint reaches access_tokens.
    while (tokenCalls === 0) {
      await Promise.resolve();
    }
    store = ROTATED;
    const newer = await resolver.resolve("zai");
    expect(newer.token).toBe("pat-new");

    gate.resolve();
    const older = await oldRequest;
    expect(older.token).toBe("pat-old");

    // Subsequent resolution with the rotated login must still hit the newer cache.
    const cached = await resolver.resolve("zai");
    expect(cached.token).toBe("pat-new");
    expect(tokenCalls).toBe(2);
  });
});
