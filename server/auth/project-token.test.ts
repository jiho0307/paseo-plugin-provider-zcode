import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createDefaultFetchJson,
  createProjectTokenResolver,
  ProjectTokenError,
  retryAfterMs,
  transportFailureCode,
} from "./project-token";

const START_MS = 1_700_000_000_000;
const START_SEC = START_MS / 1000;
const ENABLED_TOKEN = {
  enable: true,
  accessToken: "pat-token-1",
  tokenType: "Bearer",
  expiresIn: 3600,
  expiresAt: START_SEC + 3600,
};

function envelope(code: unknown, data: unknown) {
  return { code, data };
}

/** What ZCode answers a token request with, or the error it fails with. */
type TokenAnswer = unknown | Error;

/** An answer that refuses the request with a status, and says after what time to ask again. */
function refused(status: number, retryAfter?: number): ProjectTokenError {
  return new ProjectTokenError(
    "project_token_http_error",
    `ZCode token exchange failed with HTTP ${status}`,
    { status, retryAfterMs: retryAfter },
  );
}

const noAnswer = new ProjectTokenError(
  "project_token_network_error",
  "project_token_network_error",
);

/** How many of the requests of a resolver asked for the token. */
function tokenRequests(requests: readonly string[]): string[] {
  return requests.filter((url) => url.endsWith("/access_tokens"));
}

const SIGNED_IN = {
  "oauth:active_provider": "zai",
  "oauth:zai:user_info": JSON.stringify({ id: "user-1" }),
  "oauth:zai:access_token": "zai-login-jwt",
  zcodejwttoken: "zcode-jwt-1",
};
/** The same account, whose login token ZCode has rotated, as a launch of Desktop does. */
const ROTATED = { ...SIGNED_IN, "oauth:zai:access_token": "zai-login-jwt-rotated" };
const SWITCHED = {
  "oauth:active_provider": "zai",
  "oauth:zai:user_info": JSON.stringify({ id: "user-2" }),
  "oauth:zai:access_token": "zai-login-of-another-account",
  zcodejwttoken: "zcode-jwt-2",
};

/** The organization ZCode gives an account on its own, with the project it gives with it. */
const PERSONAL_ORGANIZATION = {
  organizationId: "org-1",
  organizationName: "默认机构",
  projects: [{ projectId: "proj-1", projectName: "默认项目", projectType: "1" }],
};

/** What a test of the resolver changes while it runs. */
interface ResolverHooks {
  /** The credentials of the store, which a sign-in or a sign-out changes. */
  store?(): Record<string, string>;
  /** The organizations of the account, in the order ZCode lists them. */
  organizations?(): readonly unknown[];
  /** The keys of the project a token is asked for. */
  apiKeys?(): readonly unknown[];
  /** The version a token is asked for in the name of, which is that of the Desktop app. */
  clientVersion?: string;
  /** Runs before ZCode answers a request for the token. */
  beforeTokenResponse?(): void;
  sleep?(ms: number): Promise<void>;
  random?(): number;
}

/**
 * A resolver signed in to Z.AI that has ZCode answer its token requests from `answers` in
 * order, and waits as `hooks.sleep` says.
 */
function createResolver(answers: TokenAnswer[], nowMs: () => number, hooks: ResolverHooks = {}) {
  const requests: string[] = [];
  const tokenBodies: string[] = [];
  const resolver = createProjectTokenResolver({
    readStore: async () => hooks.store?.() ?? SIGNED_IN,
    now: nowMs,
    sleep: hooks.sleep ?? (async () => {}),
    random: hooks.random,
    clientVersion: hooks.clientVersion,
    fetchJson: async (url, init) => {
      requests.push(url);
      if (url.endsWith("/api/biz/customer/getCustomerInfo")) {
        return {
          code: 200,
          data: { organizations: hooks.organizations?.() ?? [PERSONAL_ORGANIZATION] },
        };
      }
      if (url.endsWith("/api_keys")) {
        return {
          code: 200,
          data: hooks.apiKeys?.() ?? [{ apiKey: "key-1", name: "zcode-api-key" }],
        };
      }
      if (url.endsWith("/access_tokens")) {
        hooks.beforeTokenResponse?.();
        tokenBodies.push(String(init.body));
        const answer = answers.shift();
        if (answer === undefined) throw new Error(`Unexpected token request: ${url}`);
        if (answer instanceof Error) throw answer;
        return answer;
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  return { resolver, requests, tokenBodies };
}

describe("project-token", () => {
  it("exchanges an OAuth login token for a cached project access token", async () => {
    const requests: Array<[string, string | null]> = [];
    let nowMs = 1_700_000_000_000;

    const resolver = createProjectTokenResolver({
      readStore: async () => SIGNED_IN,
      now: () => nowMs,
      fetchJson: async (url, init) => {
        requests.push([url, new Headers(init.headers).get("authorization")]);
        if (url.endsWith("/api/biz/customer/getCustomerInfo")) {
          return {
            code: 200,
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
            code: 200,
            data: [{ apiKey: "key-1", name: "zcode-api-key" }],
          };
        }
        if (
          url.endsWith(
            "/api/biz/v1/organization/org-1/projects/proj-1/api_keys/key-1/access_tokens",
          )
        ) {
          return envelope(200, ENABLED_TOKEN);
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const first = await resolver.resolve("zai");
    expect(first).toEqual({
      token: "pat-token-1",
      apiKeyId: "key-1",
      accountScope: "f2eabe18502c5802a91019028505f5dbf3900356d02ca7fb90dea19b3cd96a71",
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

  it.each([
    { answer: "a code other than a success code", body: envelope(403, ENABLED_TOKEN) },
    {
      answer: "a token type other than Bearer",
      body: envelope(200, { ...ENABLED_TOKEN, tokenType: "token" }),
    },
    {
      answer: "a token without expiresIn",
      body: envelope(200, {
        enable: true,
        accessToken: "pat-token-1",
        tokenType: "Bearer",
        expiresAt: START_SEC + 3600,
      }),
    },
    {
      answer: "a token without expiresAt",
      body: envelope(200, {
        enable: true,
        accessToken: "pat-token-1",
        tokenType: "Bearer",
        expiresIn: 3600,
      }),
    },
    {
      answer: "a lifetime that is not positive",
      body: envelope(200, { ...ENABLED_TOKEN, expiresIn: 0 }),
    },
  ])("rejects $answer the way ZCode rejects an invalid response", async ({ body }) => {
    const { resolver } = createResolver([body], () => START_MS);

    const failure: unknown = await resolver.resolve("zai").catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_exchange_invalid",
      message: "Unexpected response while minting ZCode project access token",
    });
  });

  it.each([
    { answer: "the success code 0", body: envelope(0, ENABLED_TOKEN) },
    { answer: 'the success code "200"', body: envelope("200", ENABLED_TOKEN) },
    {
      answer: "a token that leaves enable out",
      body: envelope(200, {
        accessToken: "pat-token-1",
        tokenType: "Bearer",
        expiresIn: 3600,
        expiresAt: START_SEC + 3600,
      }),
    },
    {
      // ZCode reads the expiry by the clock of the server, which a local clock ahead of it has
      // passed already.
      answer: "an expiry the local clock has passed",
      body: envelope(200, { ...ENABLED_TOKEN, expiresAt: START_SEC - 86_400 }),
    },
  ])("accepts $answer, as ZCode does", async ({ body }) => {
    const { resolver } = createResolver([body], () => START_MS);

    const material = await resolver.resolve("zai");

    expect(material.token).toBe("pat-token-1");
  });

  it("fails a disabled API key with the code ZCode gives it and forgets the token it had cached", async () => {
    const { resolver, requests } = createResolver(
      [
        envelope(200, ENABLED_TOKEN),
        envelope(200, { enable: false }),
        envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-token-2" }),
      ],
      () => START_MS,
    );
    const first = await resolver.resolve("zai");

    // A rejected fingerprint has a token minted although the cached one has not expired.
    const rejected = createHash("sha256").update("pat-token-1").digest("hex");
    const failure: unknown = await resolver
      .resolve("zai", { rejectedFingerprint: rejected, expectedAccountScope: first.accountScope })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_disabled",
      message: "The zcode-api-key is disabled in the ZCode account",
    });
    expect(requests).toHaveLength(4);

    // The token that the account has disabled is not handed out again.
    const material = await resolver.resolve("zai");

    expect(material.token).toBe("pat-token-2");
    expect(requests).toHaveLength(5);
  });

  it.each([
    { expiry: "later", expiresAt: START_SEC + 3600 },
    { expiry: "earlier", expiresAt: START_SEC + 60 },
  ])(
    "ends a token at the lifetime counted from the request, whatever the server names as the expiry ($expiry)",
    async ({ expiresAt }) => {
      let nowMs = START_MS;
      const { resolver, requests } = createResolver(
        [
          envelope(200, { ...ENABLED_TOKEN, expiresIn: 600, expiresAt }),
          envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-token-2" }),
        ],
        () => nowMs,
      );
      await resolver.resolve("zai");

      // ZCode has a token minted again during the 120s before it ends. With 121s left it is reused.
      nowMs = START_MS + 479_000;
      const reused = await resolver.resolve("zai");
      expect(reused.token).toBe("pat-token-1");
      expect(requests).toHaveLength(3);

      nowMs = START_MS + 481_000;
      const minted = await resolver.resolve("zai");
      expect(minted.token).toBe("pat-token-2");
      expect(requests).toHaveLength(4);
    },
  );

  it("counts a token's lifetime from the request, so the time the answer took is not added to it", async () => {
    let nowMs = START_MS;
    const { resolver, requests } = createResolver(
      [
        envelope(200, { ...ENABLED_TOKEN, expiresIn: 600 }),
        envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-token-2" }),
      ],
      () => nowMs,
      {
        // The answer takes 30s to arrive.
        beforeTokenResponse: () => {
          nowMs += 30_000;
        },
      },
    );
    await resolver.resolve("zai");

    // 481s after the request 119s of the 600s remain. Counted from the answer, 149s would.
    nowMs = START_MS + 481_000;
    const material = await resolver.resolve("zai");

    expect(material.token).toBe("pat-token-2");
    expect(requests).toHaveLength(4);
  });
});

describe("the organization a token is asked for", () => {
  it("passes over an organization of team projects alone for one that keeps a personal project", async () => {
    // ZCode Desktop looks for the project among the organizations that keep one which is not a
    // project of a team, and passes over the organization it names as the default otherwise.
    const { resolver, requests } = createResolver([envelope(200, ENABLED_TOKEN)], () => START_MS, {
      organizations: () => [
        {
          organizationId: "org-team",
          organizationName: "默认机构",
          projects: [{ projectId: "proj-team", projectName: "默认项目", projectType: "2" }],
        },
        {
          organizationId: "org-personal",
          organizationName: "Studio",
          projects: [
            { projectId: "proj-studio-team", projectName: "默认项目", projectType: "2" },
            { projectId: "proj-personal", projectName: "Work", projectType: "1" },
          ],
        },
      ],
    });

    const material = await resolver.resolve("zai");

    expect(material.token).toBe("pat-token-1");
    expect(requests.map((url) => new URL(url).pathname)).toEqual([
      "/api/biz/customer/getCustomerInfo",
      "/api/biz/v1/organization/org-personal/projects/proj-personal/api_keys",
      "/api/biz/v1/organization/org-personal/projects/proj-personal/api_keys/key-1/access_tokens",
    ]);
  });

  it("fails an account whose organizations keep team projects alone as one without a project", async () => {
    const { resolver } = createResolver([], () => START_MS, {
      organizations: () => [
        {
          organizationId: "org-team",
          organizationName: "默认机构",
          projects: [{ projectId: "proj-team", projectName: "默认项目", projectType: "2" }],
        },
        { organizationId: "org-without-projects", organizationName: "Studio" },
      ],
    });

    const failure: unknown = await resolver.resolve("zai").catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_no_project",
      message: "No personal ZCode project found for the signed-in account",
    });
  });
});

describe("the version a token is asked for in the name of", () => {
  it.each([
    { known: "the version it is given", clientVersion: "4.1.2", named: "4.1.2" },
    { known: "no version", clientVersion: undefined, named: "4.2.0" },
  ])("names $named where the resolver knows $known", async ({ clientVersion, named }) => {
    const { resolver, tokenBodies } = createResolver(
      [envelope(200, ENABLED_TOKEN)],
      () => START_MS,
      {
        clientVersion,
      },
    );

    await resolver.resolve("zai");

    expect(tokenBodies).toEqual([JSON.stringify({ clientType: "zcode", clientVersion: named })]);
  });
});

describe("the key a token is asked for", () => {
  it("fails an account without the key with the prompt in ZCode Desktop that creates it", async () => {
    // ZCode Desktop creates the key when it first asks ZCode for a token, which a prompt does.
    const { resolver, requests } = createResolver([], () => START_MS, { apiKeys: () => [] });

    const failure: unknown = await resolver.resolve("zai").catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_key_missing",
      message: "No zcode-api-key found; send a prompt in ZCode Desktop, which creates it",
    });
    expect(tokenRequests(requests)).toEqual([]);
  });
});

describe("a token request that failed", () => {
  it("is made once more after a request that brought no answer", async () => {
    const { resolver, requests } = createResolver(
      [noAnswer, envelope(200, ENABLED_TOKEN)],
      () => START_MS,
    );

    const material = await resolver.resolve("zai");

    expect(material.token).toBe("pat-token-1");
    // The account was asked for its organization and its key once, and for the token twice.
    expect(requests).toHaveLength(4);
    expect(tokenRequests(requests)).toHaveLength(2);
  });

  it("is made twice at the most", async () => {
    const { resolver, requests } = createResolver([noAnswer, noAnswer], () => START_MS);

    const failure: unknown = await resolver.resolve("zai").catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_network_error",
    });
    expect(tokenRequests(requests)).toHaveLength(2);
  });

  it("is not made again after an answer that refuses the request", async () => {
    const { resolver, requests } = createResolver(
      [refused(403), envelope(200, ENABLED_TOKEN)],
      () => START_MS,
    );

    await expect(resolver.resolve("zai")).rejects.toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_http_error",
      status: 403,
    });
    expect(tokenRequests(requests)).toHaveLength(1);
  });

  it("is made again at once after a server error", async () => {
    const waits: number[] = [];
    const { resolver, requests } = createResolver(
      [refused(503), envelope(200, ENABLED_TOKEN)],
      () => START_MS,
      { sleep: async (ms) => void waits.push(ms) },
    );

    const material = await resolver.resolve("zai");

    expect(material.token).toBe("pat-token-1");
    expect(waits).toEqual([]);
    expect(tokenRequests(requests)).toHaveLength(2);
  });

  it.each([
    { asks: "nothing", retryAfterMs: undefined, random: 0.5, waits: 625 },
    { asks: "600ms", retryAfterMs: 600, random: 0, waits: 600 },
    { asks: "600ms", retryAfterMs: 600, random: 1, waits: 1000 },
  ])(
    "waits $waits ms behind a rate limit that asks for $asks",
    async ({ retryAfterMs, random, waits }) => {
      const waited: number[] = [];
      const { resolver, requests } = createResolver(
        [refused(429, retryAfterMs), envelope(200, ENABLED_TOKEN)],
        () => START_MS,
        { sleep: async (ms) => void waited.push(ms), random: () => random },
      );

      const material = await resolver.resolve("zai");

      expect(material.token).toBe("pat-token-1");
      expect(waited).toEqual([waits]);
      expect(tokenRequests(requests)).toHaveLength(2);
    },
  );

  it("is not made again behind a rate limit that asks for longer than a second", async () => {
    const waited: number[] = [];
    const { resolver, requests } = createResolver([refused(429, 5_000)], () => START_MS, {
      sleep: async (ms) => void waited.push(ms),
    });

    await expect(resolver.resolve("zai")).rejects.toMatchObject({
      code: "project_token_http_error",
      status: 429,
    });
    expect(waited).toEqual([]);
    expect(tokenRequests(requests)).toHaveLength(1);
  });
});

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

describe("the account answers ZCode accepts", () => {
  it("accept names that are null and keys other than the zcode-api-key that ZCode cannot read", async () => {
    const { resolver } = createResolver([envelope(200, ENABLED_TOKEN)], () => START_MS, {
      organizations: () => [
        {
          organizationId: "org-1",
          organizationName: null,
          projects: [{ projectId: "proj-1", projectName: null, projectType: null }],
        },
      ],
      apiKeys: () => [
        { apiKey: null, name: null },
        { apiKey: "key-1", name: "zcode-api-key" },
      ],
    });

    const material = await resolver.resolve("zai");

    expect(material).toMatchObject({ token: "pat-token-1", apiKeyId: "key-1" });
  });

  it("fail a zcode-api-key that names no key", async () => {
    const { resolver } = createResolver([], () => START_MS, {
      apiKeys: () => [{ apiKey: " ", name: "zcode-api-key" }],
    });

    await expect(resolver.resolve("zai")).rejects.toMatchObject({
      code: "project_token_keys_invalid",
    });
  });
});

describe("what a rate limit asks for", () => {
  it.each<[string, string | null, number | undefined]>([
    ["a number of seconds", " 1.5 ", 1_500],
    ["a whole second", "3", 3_000],
    ["a date", "Tue, 14 Nov 2023 22:30:10 GMT", 10_000],
    ["nothing", null, undefined],
    ["words", "soon", undefined],
    ["a number it cannot hold", "1e308", undefined],
  ])("reads %s", (_, value, expected) => {
    expect(retryAfterMs(value, Date.parse("2023-11-14T22:30:00Z"))).toBe(expected);
  });

  it("names the status and the wait on the error of a failed request", async () => {
    const fetchJson = createDefaultFetchJson(
      async () => new Response(null, { status: 429, headers: { "Retry-After": "2" } }),
    );

    const failure: unknown = await fetchJson("https://api.z.ai/api/biz/x", {
      method: "GET",
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_http_error",
      message: "ZCode token exchange failed with HTTP 429",
      status: 429,
      retryAfterMs: 2_000,
    });
  });
});

describe("the body of an answer", () => {
  it("fails one that is not JSON with a code, and without quoting it", async () => {
    const fetchJson = createDefaultFetchJson(
      async () => new Response("pat-secret", { status: 200 }),
    );

    const failure: unknown = await fetchJson("https://api.z.ai/api/biz/x", {
      method: "GET",
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProjectTokenError);
    expect(failure).toMatchObject({
      code: "project_token_invalid_response",
      message: "ZCode answered with a body that is not JSON",
    });
  });

  it("names a connection that broke while the body was read the way ZCode does", async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.error(new TypeError("terminated"));
      },
    });
    const fetchJson = createDefaultFetchJson(async () => new Response(body, { status: 200 }));

    const failure: unknown = await fetchJson("https://api.z.ai/api/biz/x", {
      method: "GET",
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_network_error",
      message: "project_token_network_error",
    });
  });

  it("strips raw messages from unexpected fetch errors", async () => {
    const fetchJson = createDefaultFetchJson(async () => {
      throw new Error("Bearer secret-login-token failed TLS");
    });

    const failure: unknown = await fetchJson("https://api.z.ai/api/biz/x", {
      method: "GET",
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ProjectTokenError",
      code: "project_token_request_failed",
      message: "ZCode token exchange failed",
    });
  });
});

describe("envelope codes, JSON 404 invalidation, and scope/rotation cache isolation", () => {
  it("rejects non-success envelope codes on getCustomerInfo and api_keys", async () => {
    const resolver = createProjectTokenResolver({
      readStore: async () => SIGNED_IN,
      now: () => START_MS,
      fetchJson: async (url) => {
        if (url.endsWith("/getCustomerInfo")) {
          return { code: 401, data: { organizations: [] } };
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    await expect(resolver.resolve("zai")).rejects.toMatchObject({
      code: "project_token_customer_invalid",
    });

    const keyErrorResolver = createProjectTokenResolver({
      readStore: async () => SIGNED_IN,
      now: () => START_MS,
      fetchJson: async (url) => {
        if (url.endsWith("/getCustomerInfo")) {
          return { code: 200, data: { organizations: [PERSONAL_ORGANIZATION] } };
        }
        return { code: 401, data: [] };
      },
    });
    await expect(keyErrorResolver.resolve("zai")).rejects.toMatchObject({
      code: "project_token_keys_invalid",
    });
  });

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

describe("transportFailureCode", () => {
  it.each<[string, unknown, string | undefined]>([
    [
      "a request that ran out of time",
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      "project_token_timeout",
    ],
    [
      "a request that was aborted",
      Object.assign(new Error("This operation was aborted"), { name: "AbortError" }),
      "project_token_timeout",
    ],
    [
      "a connection that failed",
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
          code: "ECONNREFUSED",
        }),
      }),
      "project_token_network_error",
    ],
    ["any other failure", new Error("redirect count exceeded"), undefined],
  ])("names %s the way ZCode does", (_, error, code) => {
    expect(transportFailureCode(error)).toBe(code);
  });
});
