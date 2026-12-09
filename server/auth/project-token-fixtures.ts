import { createProjectTokenResolver } from "./project-token";
import { ProjectTokenError } from "./project-token-request";

export const START_MS = 1_700_000_000_000;
export const START_SEC = START_MS / 1000;
export const ENABLED_TOKEN = {
  enable: true,
  accessToken: "pat-token-1",
  tokenType: "Bearer",
  expiresIn: 3600,
  expiresAt: START_SEC + 3600,
};

export function envelope(code: unknown, data: unknown) {
  return { code, data };
}

/** What ZCode answers a token request with, or the error it fails with. */
type TokenAnswer = unknown | Error;

/** An answer that refuses the request with a status, and says after what time to ask again. */
export function refused(status: number, retryAfter?: number): ProjectTokenError {
  return new ProjectTokenError(
    "project_token_http_error",
    `ZCode token exchange failed with HTTP ${status}`,
    { status, retryAfterMs: retryAfter },
  );
}

export const noAnswer = new ProjectTokenError(
  "project_token_network_error",
  "project_token_network_error",
);

/** How many of the requests of a resolver asked for the token. */
export function tokenRequests(requests: readonly string[]): string[] {
  return requests.filter((url) => url.endsWith("/access_tokens"));
}

export const SIGNED_IN = {
  "oauth:active_provider": "zai",
  "oauth:zai:user_info": JSON.stringify({ id: "user-1" }),
  "oauth:zai:access_token": "zai-login-jwt",
  zcodejwttoken: "zcode-jwt-1",
};
/** The same account, whose login token ZCode has rotated, as a launch of Desktop does. */
export const ROTATED = { ...SIGNED_IN, "oauth:zai:access_token": "zai-login-jwt-rotated" };
export const SWITCHED = {
  "oauth:active_provider": "zai",
  "oauth:zai:user_info": JSON.stringify({ id: "user-2" }),
  "oauth:zai:access_token": "zai-login-of-another-account",
  zcodejwttoken: "zcode-jwt-2",
};

/** The organization ZCode gives an account on its own, with the project it gives with it. */
export const PERSONAL_ORGANIZATION = {
  organizationId: "org-1",
  organizationName: "默认机构",
  projects: [{ projectId: "proj-1", projectName: "默认项目", projectType: "1" }],
};

/** What a test of the resolver changes while it runs. */
export interface ResolverHooks {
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
export function createResolver(
  answers: TokenAnswer[],
  nowMs: () => number,
  hooks: ResolverHooks = {},
) {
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
