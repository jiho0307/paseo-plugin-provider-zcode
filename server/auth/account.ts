import { z } from "zod";

export type CodingPlanFamily = "zai" | "bigmodel";

const linkedBigModelSchema = z.object({
  userId: z.string().min(1),
  customerId: z.string().trim().min(1).optional(),
  accessToken: z.string().min(1),
});

const userInfoSchema = z.object({
  id: z.unknown().optional(),
  user_id: z.unknown().optional(),
});

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseJsonSafe(raw: string | undefined): unknown {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function stripBearerPrefix(token: string): string {
  return token.replace(/^Bearer\s+/iu, "").trim();
}

function resolveActiveAccountId(store: Record<string, string>): string | null {
  const provider = store["oauth:active_provider"]?.trim();
  if (!provider) {
    return null;
  }
  const parsed = userInfoSchema.safeParse(parseJsonSafe(store[`oauth:${provider}:user_info`]));
  if (!parsed.success) {
    return null;
  }
  const id = nonEmptyString(parsed.data.id);
  if (id) {
    return id;
  }
  const userId = nonEmptyString(parsed.data.user_id);
  if ((provider === "zai" || provider === "zai_cn") && userId) {
    return userId;
  }
  return null;
}

/**
 * The ids that tell the account of a login apart, as ZCode takes them: the ZCode user, and the
 * account of the family, which is the customer of a linked BigModel account.
 */
export function codingPlanAccountIdentity(
  store: Record<string, string>,
  family: CodingPlanFamily,
): { accountIdentity: string | null; zcodeUserId: string | null } {
  const zcodeUserId = resolveActiveAccountId(store);
  const linked =
    family === "bigmodel"
      ? linkedBigModelSchema.safeParse(parseJsonSafe(store["oauth:linked_bigmodel"]))
      : undefined;
  const customerId =
    linked?.success && linked.data.userId === zcodeUserId ? linked.data.customerId : undefined;
  return { accountIdentity: customerId ?? zcodeUserId, zcodeUserId };
}

// The providers a login to ZCode is made through.
const LOGIN_PROVIDERS: ReadonlySet<string> = new Set(["zai", "bigmodel", "zai_cn"]);

/**
 * The token of the ZCode session an account is logged into, which tells an official MCP server of
 * ZCode who asks, or null when the login is not whole.
 */
export function zcodeSessionToken(store: Record<string, string>): string | null {
  if (!LOGIN_PROVIDERS.has(store["oauth:active_provider"]?.trim() ?? "")) {
    return null;
  }
  const token = store.zcodejwttoken?.trim();
  return token && resolveActiveAccountId(store) ? token : null;
}

export function extractCodingPlanLoginToken(
  store: Record<string, string>,
  family: CodingPlanFamily,
): string | null {
  if (family === "bigmodel") {
    const linked = linkedBigModelSchema.safeParse(parseJsonSafe(store["oauth:linked_bigmodel"]));
    if (linked.success) {
      const accountId = resolveActiveAccountId(store);
      if (accountId && linked.data.userId === accountId) {
        const bare = stripBearerPrefix(linked.data.accessToken);
        if (bare.length > 0) {
          return bare;
        }
      }
    }
  }
  // When an active login provider is recorded, direct tokens belong only to that provider, as in
  // ZCode: a leftover token from a previous sign-in must not masquerade as an active login.
  const activeProvider = store["oauth:active_provider"]?.trim();
  if (activeProvider && activeProvider !== family) {
    return null;
  }
  const direct = store[`oauth:${family}:access_token`]?.trim();
  if (!direct) {
    return null;
  }
  const bare = stripBearerPrefix(direct);
  return bare.length > 0 ? bare : null;
}

const FAMILY_DEFAULT_ACCOUNT_PROVIDER_ID: Record<CodingPlanFamily, string> = {
  zai: "account:zai-individual-coding-plan",
  bigmodel: "account:bigmodel-individual-coding-plan",
};

export type AccountProviderAuth =
  | { type: "api-key"; apiKey: string }
  | { type: "oauth"; family: CodingPlanFamily };

// Mirrors the ZCode CLI runtime: the recorded auth source picks the credential, and logins never
// clear the other method's leftovers, so a key under another identity must not be used.
export function resolveAccountProviderAuth(
  providerId: string,
  store: Record<string, string>,
): AccountProviderAuth | null {
  const family = familyForProviderId(providerId);
  if (!family) {
    return null;
  }
  const source = store[`account-provider:${providerId}:auth-source`];
  if (source === "manual") {
    const identity = store[`account-provider:${providerId}:identity`]?.trim();
    const apiKey = identity
      ? store[
          `account-provider:coding-plan:${providerId}:account:${encodeURIComponent(identity)}:api-key`
        ]?.trim()
      : undefined;
    return apiKey ? { type: "api-key", apiKey } : null;
  }
  return extractCodingPlanLoginToken(store, family) ? { type: "oauth", family } : null;
}

export function detectEntitledCodingPlanFamilies(
  store: Record<string, string>,
): Set<CodingPlanFamily> {
  const families = new Set<CodingPlanFamily>();
  for (const family of ["zai", "bigmodel"] as const) {
    if (resolveAccountProviderAuth(FAMILY_DEFAULT_ACCOUNT_PROVIDER_ID[family], store)) {
      families.add(family);
    }
  }
  return families;
}

export function familyForProviderId(providerId: string | undefined): CodingPlanFamily | null {
  if (providerId === FAMILY_DEFAULT_ACCOUNT_PROVIDER_ID.zai) {
    return "zai";
  }
  if (providerId === FAMILY_DEFAULT_ACCOUNT_PROVIDER_ID.bigmodel) {
    return "bigmodel";
  }
  return null;
}
