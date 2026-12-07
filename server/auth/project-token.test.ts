import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createProjectTokenResolver, transportFailureCode } from "./project-token";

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

/** A resolver signed in to Z.AI that has ZCode answer its token requests from `bodies` in order. */
function createResolver(bodies: unknown[], nowMs: () => number, beforeTokenResponse?: () => void) {
  const requests: string[] = [];
  const resolver = createProjectTokenResolver({
    readStore: async () => ({ "oauth:zai:access_token": "zai-login-jwt" }),
    now: nowMs,
    fetchJson: async (url) => {
      requests.push(url);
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
      if (url.endsWith("/api_keys")) {
        return { data: [{ apiKey: "key-1", name: "zcode-api-key" }] };
      }
      if (url.endsWith("/access_tokens")) {
        beforeTokenResponse?.();
        const body = bodies.shift();
        if (body === undefined) throw new Error(`Unexpected token request: ${url}`);
        return body;
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  return { resolver, requests };
}

describe("project-token", () => {
  it("exchanges an OAuth login token for a cached project access token", async () => {
    const requests: Array<[string, string | null]> = [];
    let nowMs = 1_700_000_000_000;

    const resolver = createProjectTokenResolver({
      readStore: async () => ({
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
          return envelope(200, ENABLED_TOKEN);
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
    {
      answer: "an expiry that has passed",
      body: envelope(200, { ...ENABLED_TOKEN, expiresAt: START_SEC - 1 }),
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
    await resolver.resolve("zai");

    // A rejected fingerprint has a token minted although the cached one has not expired.
    const rejected = createHash("sha256").update("pat-token-1").digest("hex");
    const failure: unknown = await resolver
      .resolve("zai", { rejectedFingerprint: rejected })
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
    {
      ends: "the lifetime counted from the request",
      token: { expiresIn: 600, expiresAt: START_SEC + 3600 },
    },
    { ends: "the expiry the server names", token: { expiresIn: 3600, expiresAt: START_SEC + 600 } },
  ])("ends a token at $ends when it comes first", async ({ token }) => {
    let nowMs = START_MS;
    const { resolver, requests } = createResolver(
      [
        envelope(200, { ...ENABLED_TOKEN, ...token }),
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
  });

  it("counts a token's lifetime from the request, so the time the answer took is not added to it", async () => {
    let nowMs = START_MS;
    const { resolver, requests } = createResolver(
      [
        envelope(200, { ...ENABLED_TOKEN, expiresIn: 600 }),
        envelope(200, { ...ENABLED_TOKEN, accessToken: "pat-token-2" }),
      ],
      () => nowMs,
      // The answer takes 30s to arrive.
      () => {
        nowMs += 30_000;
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
