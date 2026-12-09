import { createHash } from "node:crypto";
import { z } from "zod";
import {
  codingPlanAccountIdentity,
  extractCodingPlanLoginToken,
  type CodingPlanFamily,
} from "./account";

const FAMILY_ORIGIN: Record<CodingPlanFamily, string> = {
  zai: "https://api.z.ai",
  bigmodel: "https://bigmodel.cn",
};

const ZCODE_KEY_NAME = "zcode-api-key";
const DEFAULT_ORGANIZATION_NAME = "默认机构";
const DEFAULT_PROJECT_NAME = "默认项目";
const TEAM_PROJECT_TYPE = "2";
// The version named where the entry of a launch belongs to no Desktop installation, which leaves
// the version of the app unknown. It is that of the latest release this plugin is verified with.
const DESKTOP_VERSION_WHEN_UNKNOWN = "4.2.0";
const REFRESH_LEAD_MS = 120_000;
// How long ZCode keeps a token whose refresh failed in a way that may pass before it asks again.
const REFRESH_RETRY_BACKOFF_MS = 5_000;
const REQUEST_TIMEOUT_MS = 15_000;
// ZCode asks for a token twice at the most. Behind a rate limit it waits from a quarter of a
// second to a whole one, and gives up on one that asks for longer.
const MAX_TOKEN_ISSUE_ATTEMPTS = 2;
const MIN_RATE_LIMIT_RETRY_DELAY_MS = 250;
const MAX_RATE_LIMIT_RETRY_DELAY_MS = 1_000;

/** What an answer that refused the request says about asking again. Neither is a credential. */
interface ProjectTokenRefusal {
  readonly status: number;
  readonly retryAfterMs?: number;
}

export class ProjectTokenError extends Error {
  readonly code: string;
  /** The status of an answer that refused the request. */
  readonly status?: number;
  /** How long an answer that refused the request asked to wait before another one. */
  readonly retryAfterMs?: number;

  constructor(code: string, message: string, refusal?: ProjectTokenRefusal) {
    super(message);
    this.name = "ProjectTokenError";
    this.code = code;
    if (refusal) {
      this.status = refusal.status;
      if (refusal.retryAfterMs !== undefined) {
        this.retryAfterMs = refusal.retryAfterMs;
      }
    }
  }
}

/**
 * How long a `Retry-After` header asks to wait, in milliseconds. ZCode takes a number of seconds
 * or a date, and nothing from a value that is neither. Only the wait is kept, not the header.
 */
export function retryAfterMs(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const milliseconds = Number(text) * 1_000;
    return Number.isFinite(milliseconds) ? milliseconds : undefined;
  }
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : undefined;
}

/** The two codes ZCode gives a token request that brought no HTTP response. */
export type ProjectTokenTransportCode = "project_token_network_error" | "project_token_timeout";

/**
 * Whether the agent of ZCode retries a project token failure with this code. It does so within the
 * budget it keeps for network failures, and ends the turn on every other failure.
 */
export function isProjectTokenTransportFailureCode(
  code: string,
): code is ProjectTokenTransportCode {
  return code === "project_token_network_error" || code === "project_token_timeout";
}

/** What fetch throws for a request that brought no HTTP response, named the way ZCode names it. */
export function transportFailureCode(error: unknown): ProjectTokenTransportCode | undefined {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return "project_token_timeout";
  }
  // fetch reports a connection that failed, a name that did not resolve, or a broken pipe this way.
  return error instanceof TypeError ? "project_token_network_error" : undefined;
}

export interface ProjectTokenMaterial {
  token: string;
  apiKeyId: string;
  accountScope: string;
}

export interface ProjectTokenResolveOptions {
  rejectedFingerprint?: string;
  /**
   * The scope of the account a rejected token was minted for, which ZCode takes from the answer
   * it was given with that token. The token is replaced for that account alone.
   */
  expectedAccountScope?: string;
}

export interface ProjectTokenResolver {
  resolve(
    family: CodingPlanFamily,
    options?: ProjectTokenResolveOptions,
  ): Promise<ProjectTokenMaterial>;
}

export interface ProjectTokenResolverDependencies {
  /** The decrypted credentials, which wait on the OS keyring when that has not answered yet. */
  readStore(): Promise<Record<string, string>>;
  fetchJson(url: string, init: RequestInit): Promise<unknown>;
  now?(): number;
  /** Waits as long as a rate limit asks before the token is requested again. */
  sleep?(ms: number): Promise<void>;
  /** Spreads the wait behind a rate limit, from 0 to 1. */
  random?(): number;
  /**
   * The version of the Desktop app whose ZCode asks for the token, which ZCode names when it asks
   * for one itself.
   */
  clientVersion?: string;
}

/** A failure that may have passed when the token is asked for again, as ZCode judges them. */
type FailureThatMayPass =
  | { readonly kind: "no answer" }
  | ({ readonly kind: "refused" } & ProjectTokenRefusal);

function failureThatMayPass(error: unknown): FailureThatMayPass | null {
  if (!(error instanceof ProjectTokenError)) return null;
  if (isProjectTokenTransportFailureCode(error.code)) return { kind: "no answer" };
  const { status, retryAfterMs } = error;
  if (status === undefined || (status !== 429 && !(status >= 500 && status < 600))) return null;
  return {
    kind: "refused",
    status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The codes BigModel and Z.AI answer a successful request with.
const successCodeSchema = z.union([z.literal(200), z.literal(0), z.literal("200"), z.literal("0")]);
const notFoundCodeSchema = z.object({ code: z.union([z.literal(404), z.literal("404")]) });

const customerInfoResponseSchema = z.object({
  code: successCodeSchema,
  data: z.object({
    organizations: z.array(
      z.object({
        organizationId: z.string().trim().min(1),
        organizationName: z.string().nullish(),
        projects: z
          .array(
            z.object({
              projectId: z.string().trim().min(1),
              projectName: z.string().nullish(),
              projectType: z.union([z.string(), z.number()]).nullish(),
            }),
          )
          .nullish(),
      }),
    ),
  }),
});

// ZCode reads only the key it looks for, since the list may hold others it cannot read.
const apiKeysResponseSchema = z.object({ code: successCodeSchema, data: z.array(z.unknown()) });
const zcodeKeyNameSchema = z.object({ name: z.literal(ZCODE_KEY_NAME) });
const apiKeySchema = z.object({ apiKey: z.string().trim().min(1) });

// ZCode takes a token that leaves `enable` out as enabled, and fails any other shape.
const accessTokenResponseSchema = z.object({
  code: successCodeSchema,
  data: z.union([
    z.object({ enable: z.literal(false) }),
    z.object({
      enable: z.literal(true).optional(),
      accessToken: z.string().trim().min(1),
      tokenType: z.literal("Bearer"),
      expiresIn: z.number().positive(),
      expiresAt: z.number().positive(),
    }),
  ]),
});

function invalidTokenResponse(): ProjectTokenError {
  return new ProjectTokenError(
    "project_token_exchange_invalid",
    "Unexpected response while minting ZCode project access token",
  );
}

// ZCode gives this failure its code as its message, and ends the turn on it rather than retrying.
function invalidatedScope(): ProjectTokenError {
  return new ProjectTokenError(
    "project_token_scope_invalidated",
    "project_token_scope_invalidated",
  );
}

/** What tells the account of a login apart from another, or null where the family is signed out. */
function accountScopeOf(family: CodingPlanFamily, store: Record<string, string>): string | null {
  if (!extractCodingPlanLoginToken(store, family)) {
    return null;
  }
  // As in ZCode, the scope leaves the login token out: ZCode rotates it for the same account, on
  // a launch of Desktop or a pairing of a phone, and a scope that changed with it ended the turns
  // of the account with project_token_scope_invalidated. A new login gets a new ZCode JWT.
  const { accountIdentity, zcodeUserId } = codingPlanAccountIdentity(store, family);
  return sha256Hex(
    JSON.stringify([
      family,
      "individual-coding-plan",
      null,
      store.zcodejwttoken?.trim() || null,
      accountIdentity,
      zcodeUserId,
    ]),
  );
}

export function createDefaultFetchJson(
  request: typeof fetch = fetch,
): (url: string, init: RequestInit) => Promise<unknown> {
  return async function fetchJson(url: string, init: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await request(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      // ZCode keeps neither the message nor the cause of a request failure, because either may
      // carry a credential. Its agent retries only the two transport codes.
      const code = transportFailureCode(error);
      if (code !== undefined) {
        throw new ProjectTokenError(code, code);
      }
      throw new ProjectTokenError("project_token_request_failed", "ZCode token exchange failed");
    }
    if (!response.ok) {
      const requested = retryAfterMs(response.headers.get("Retry-After"));
      throw new ProjectTokenError(
        "project_token_http_error",
        `ZCode token exchange failed with HTTP ${response.status}`,
        {
          status: response.status,
          ...(requested !== undefined ? { retryAfterMs: requested } : {}),
        },
      );
    }
    try {
      return await response.json();
    } catch (error) {
      // The body can break off like the request. One that is not JSON is not quoted, since the
      // message of the parser would quote it, credentials and all.
      const code = transportFailureCode(error);
      if (code !== undefined) {
        throw new ProjectTokenError(code, code);
      }
      throw new ProjectTokenError(
        "project_token_invalid_response",
        "ZCode answered with a body that is not JSON",
      );
    }
  };
}

interface CachedLocation {
  cacheKey: string;
  organizationId: string;
  projectId: string;
  apiKeyId: string;
}

interface CachedToken {
  cacheKey: string;
  material: ProjectTokenMaterial;
  expiresAtMs: number;
  refreshAtMs: number;
  fingerprint: string;
}

interface PendingToken {
  cacheKey: string;
  material: Promise<ProjectTokenMaterial>;
}

interface ActiveKey {
  readonly cacheKey: string;
  readonly generation: number;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function createProjectTokenResolver(
  deps: ProjectTokenResolverDependencies,
): ProjectTokenResolver {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? sleepMs;
  const random = deps.random ?? Math.random;
  const clientVersion = deps.clientVersion ?? DESKTOP_VERSION_WHEN_UNKNOWN;
  const locations = new Map<CodingPlanFamily, CachedLocation>();
  const tokens = new Map<CodingPlanFamily, CachedToken>();
  const pending = new Map<CodingPlanFamily, PendingToken>();
  const activeKeys = new Map<CodingPlanFamily, ActiveKey>();
  let nextGeneration = 0;

  function isCurrent(family: CodingPlanFamily, generation: number): boolean {
    return activeKeys.get(family)?.generation === generation;
  }

  /** The cached token of a login that has not ended yet, which a failed refresh falls back on. */
  function validToken(family: CodingPlanFamily, cacheKey: string): CachedToken | undefined {
    const cached = tokens.get(family);
    return cached && cached.cacheKey === cacheKey && now() < cached.expiresAtMs
      ? cached
      : undefined;
  }

  async function resolveLocation(
    family: CodingPlanFamily,
    loginToken: string,
    cacheKey: string,
    generation: number,
  ): Promise<CachedLocation> {
    const cached = locations.get(family);
    if (cached && cached.cacheKey === cacheKey) {
      return cached;
    }

    const origin = FAMILY_ORIGIN[family];
    const headers = {
      Authorization: loginToken,
      "Content-Type": "application/json",
      Accept: "application/json",
    };

    const customerRaw = await deps.fetchJson(`${origin}/api/biz/customer/getCustomerInfo`, {
      method: "GET",
      headers,
    });
    const customer = customerInfoResponseSchema.safeParse(customerRaw);
    if (!customer.success) {
      throw new ProjectTokenError(
        "project_token_customer_invalid",
        "Unexpected response while resolving ZCode account organization",
      );
    }

    const orgs = customer.data.data.organizations;
    if (orgs.length === 0) {
      throw new ProjectTokenError(
        "project_token_no_organization",
        "No ZCode organization found for the signed-in account",
      );
    }

    // A token is asked for a project that is not one of a team, from the first organization that
    // keeps such a project, as ZCode Desktop asks. An organization of team projects alone is
    // passed over, and fails the account only when no other keeps a project.
    const withPersonalProjects = orgs
      .map((org) => ({
        ...org,
        projects: (org.projects ?? []).filter(
          (project) => String(project.projectType ?? "").trim() !== TEAM_PROJECT_TYPE,
        ),
      }))
      .filter((org) => org.projects.length > 0);
    const chosenOrg =
      withPersonalProjects.find((org) =>
        org.organizationName?.includes(DEFAULT_ORGANIZATION_NAME),
      ) ?? withPersonalProjects[0];
    if (!chosenOrg) {
      throw new ProjectTokenError(
        "project_token_no_project",
        "No personal ZCode project found for the signed-in account",
      );
    }

    const chosenProject =
      chosenOrg.projects.find((project) => project.projectName?.includes(DEFAULT_PROJECT_NAME)) ??
      chosenOrg.projects[0];

    const keysRaw = await deps.fetchJson(
      `${origin}/api/biz/v1/organization/${encodeURIComponent(chosenOrg.organizationId)}/projects/${encodeURIComponent(chosenProject.projectId)}/api_keys`,
      {
        method: "GET",
        headers: {
          ...headers,
          Authorization: family === "zai" ? `Bearer ${loginToken}` : loginToken,
        },
      },
    );
    const keysInvalid = new ProjectTokenError(
      "project_token_keys_invalid",
      "Unexpected response while listing ZCode API keys",
    );
    const keys = apiKeysResponseSchema.safeParse(keysRaw);
    if (!keys.success) {
      throw keysInvalid;
    }

    const zcodeEntry = keys.data.data.find((entry) => zcodeKeyNameSchema.safeParse(entry).success);
    if (zcodeEntry === undefined) {
      // ZCode Desktop creates the key when it first asks ZCode for a token, which a prompt makes
      // it do. Opening Desktop alone does not.
      throw new ProjectTokenError(
        "project_token_key_missing",
        "No zcode-api-key found; send a prompt in ZCode Desktop, which creates it",
      );
    }
    const zcodeKey = apiKeySchema.safeParse(zcodeEntry);
    if (!zcodeKey.success) {
      throw keysInvalid;
    }

    const location: CachedLocation = {
      cacheKey,
      organizationId: chosenOrg.organizationId,
      projectId: chosenProject.projectId,
      apiKeyId: zcodeKey.data.apiKey,
    };
    if (isCurrent(family, generation)) {
      locations.set(family, location);
    }
    return location;
  }

  /** The token ZCode issues for a key, which is asked for again after a failure that may pass. */
  async function issueToken(
    family: CodingPlanFamily,
    location: CachedLocation,
    loginToken: string,
    hasValidToken: () => boolean,
  ): Promise<unknown> {
    const origin = FAMILY_ORIGIN[family];
    for (let attempt = 1; ; attempt++) {
      try {
        return await deps.fetchJson(
          `${origin}/api/biz/v1/organization/${encodeURIComponent(location.organizationId)}/projects/${encodeURIComponent(location.projectId)}/api_keys/${encodeURIComponent(location.apiKeyId)}/access_tokens`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${loginToken}`,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({ clientType: "zcode", clientVersion }),
          },
        );
      } catch (error) {
        const failure = failureThatMayPass(error);
        // A refresh that still has a valid token falls back on it at once instead.
        if (attempt >= MAX_TOKEN_ISSUE_ATTEMPTS || failure === null || hasValidToken()) throw error;
        if (failure.kind === "refused" && failure.status === 429) {
          // A rate limit is not asked again right away. One that asks for longer than the wait
          // ZCode allows ends the request instead of being waited for.
          const minimumDelay = Math.max(MIN_RATE_LIMIT_RETRY_DELAY_MS, failure.retryAfterMs ?? 0);
          if (minimumDelay > MAX_RATE_LIMIT_RETRY_DELAY_MS) throw error;
          const spread = Math.max(0, Math.min(1, random()));
          await sleep(
            minimumDelay + Math.floor((MAX_RATE_LIMIT_RETRY_DELAY_MS - minimumDelay) * spread),
          );
        }
      }
    }
  }

  async function mint(
    family: CodingPlanFamily,
    loginToken: string,
    cacheKey: string,
    scopeAtStart: string,
    generation: number,
  ): Promise<ProjectTokenMaterial> {
    try {
      return await mintToken(family, loginToken, cacheKey, scopeAtStart, generation);
    } catch (error) {
      // As ZCode does, a refresh that failed in a way that may pass keeps a token that has not
      // ended yet, and asks again a little later. Any other failure forgets the token.
      if (failureThatMayPass(error) !== null && validToken(family, cacheKey)) {
        if (accountScopeOf(family, await deps.readStore()) !== scopeAtStart) {
          throw invalidatedScope();
        }
        // The token may have expired or been rejected while reading the current account.
        const fallback = validToken(family, cacheKey);
        if (fallback) {
          fallback.refreshAtMs = Math.min(now() + REFRESH_RETRY_BACKOFF_MS, fallback.expiresAtMs);
          return fallback.material;
        }
      }
      if (tokens.get(family)?.cacheKey === cacheKey) {
        tokens.delete(family);
      }
      // ZCode looks the key up again only where it answers that the key does not exist.
      if (
        error instanceof ProjectTokenError &&
        error.status === 404 &&
        locations.get(family)?.cacheKey === cacheKey
      ) {
        locations.delete(family);
      }
      throw error;
    }
  }

  async function mintToken(
    family: CodingPlanFamily,
    loginToken: string,
    cacheKey: string,
    scopeAtStart: string,
    generation: number,
  ): Promise<ProjectTokenMaterial> {
    const location = await resolveLocation(family, loginToken, cacheKey, generation);
    const requestedAt = now();
    const tokenRaw = await issueToken(
      family,
      location,
      loginToken,
      () => validToken(family, cacheKey) !== undefined,
    );
    if (notFoundCodeSchema.safeParse(tokenRaw).success) {
      throw new ProjectTokenError(
        "project_token_exchange_invalid",
        "Unexpected response while minting ZCode project access token",
        { status: 404 },
      );
    }
    const parsedToken = accessTokenResponseSchema.safeParse(tokenRaw);
    if (!parsedToken.success) {
      throw invalidTokenResponse();
    }
    const token = parsedToken.data.data;
    if (token.enable === false) {
      throw new ProjectTokenError(
        "project_token_disabled",
        "The zcode-api-key is disabled in the ZCode account",
      );
    }

    // ZCode counts the lifetime from the request, so that the time the answer took does not
    // extend the token. It leaves out the expiry the server names, which is read by the clock of
    // the server: a local clock ahead of it would find every new token ended.
    const expiresAtMs = requestedAt + token.expiresIn * 1_000;
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now()) {
      throw invalidTokenResponse();
    }

    // Read again, since the account may have changed while the token was minted. A token minted
    // for an account that is signed out now is handed to nobody, and cached for nobody.
    const accountScope = accountScopeOf(family, await deps.readStore());
    if (accountScope === null || accountScope !== scopeAtStart) {
      throw invalidatedScope();
    }
    const material: ProjectTokenMaterial = {
      token: token.accessToken,
      apiKeyId: location.apiKeyId,
      accountScope,
    };
    if (isCurrent(family, generation)) {
      tokens.set(family, {
        cacheKey,
        material,
        expiresAtMs,
        refreshAtMs: expiresAtMs - REFRESH_LEAD_MS,
        fingerprint: sha256Hex(material.token),
      });
    }
    return material;
  }

  return {
    async resolve(family, options = {}) {
      const store = await deps.readStore();
      const loginToken = extractCodingPlanLoginToken(store, family);
      if (!loginToken) {
        throw new ProjectTokenError(
          "project_token_not_signed_in",
          `No ZCode ${family} login session found in local credential store`,
        );
      }

      // A rejected token is replaced for the account it was minted for alone, which ZCode names
      // by the scope answered with that token. Another account may have been signed in since, or
      // may be while the replacement is minted.
      const { rejectedFingerprint, expectedAccountScope } = options;
      if (rejectedFingerprint !== undefined && expectedAccountScope === undefined) {
        throw invalidatedScope();
      }
      const scopeAtStart = accountScopeOf(family, store);
      if (
        scopeAtStart === null ||
        (expectedAccountScope !== undefined && expectedAccountScope !== scopeAtStart)
      ) {
        throw invalidatedScope();
      }
      const cacheKey = `${sha256Hex(loginToken)}:${scopeAtStart}`;
      let active = activeKeys.get(family);
      if (active?.cacheKey !== cacheKey) {
        active = { cacheKey, generation: ++nextGeneration };
        activeKeys.set(family, active);
      }
      // A token the model rejected is forgotten before another is asked for, as ZCode forgets it,
      // so that a request which fails leaves nothing to hand out again. A rejection that names a
      // token replaced already leaves the replacement alone.
      if (
        rejectedFingerprint !== undefined &&
        tokens.get(family)?.fingerprint === rejectedFingerprint
      ) {
        tokens.delete(family);
      }
      // Requests made at once share one exchange, as in ZCode.
      const inFlight = pending.get(family);
      if (inFlight && inFlight.cacheKey === cacheKey) {
        return inFlight.material;
      }
      const cached = tokens.get(family);
      if (cached && cached.cacheKey === cacheKey && now() < cached.refreshAtMs) {
        return cached.material;
      }

      const material = mint(family, loginToken, cacheKey, scopeAtStart, active.generation).finally(
        () => {
          if (pending.get(family)?.material === material) pending.delete(family);
        },
      );
      pending.set(family, { cacheKey, material });
      return material;
    },
  };
}
