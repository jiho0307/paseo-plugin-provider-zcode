import { describe, expect, it } from "vitest";
import { createProjectTokenResolver, transportFailureCode } from "./project-token";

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
