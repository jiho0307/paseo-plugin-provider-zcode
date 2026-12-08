import { z } from "zod";
import { extractCodingPlanLoginToken, familyForProviderId, zcodeSessionToken } from "./account";
import type { AccountProviderRule } from "./provider-config";

// What the process of ZCode asks its host for an official MCP server
// (zcodeOfficialMcpAuthHeadersRequestParamsSchema). The process names the server and decides
// nothing: the answer is where it gets the identity to send.
export const officialMcpAuthRequestSchema = z
  .object({
    requestId: z.string().trim().min(1),
    workspace: z
      .object({
        workspacePath: z.string().trim().min(1),
        workspaceIdentity: z.string().trim().min(1).optional(),
        remoteSessionId: z.string().trim().min(1).optional(),
        workspaceKey: z.string().trim().min(1),
      })
      .strict(),
    pluginId: z.string().trim().min(1),
    // The command process of a plugin has no MCP server to name.
    consumer: z.enum(["mcp-server", "plugin-command"]).optional(),
    mcpKey: z.string().trim().min(1).optional(),
    targetOrigin: z.string().trim().min(1),
  })
  .strict()
  .superRefine((request, ctx) => {
    const isCommand = request.consumer === "plugin-command";
    if (isCommand && request.mcpKey !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "plugin-command must not carry mcpKey",
        path: ["mcpKey"],
      });
    }
    if (!isCommand && request.mcpKey === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "mcpKey is required for mcp-server",
        path: ["mcpKey"],
      });
    }
  });
export type OfficialMcpAuthRequest = z.infer<typeof officialMcpAuthRequestSchema>;

export type OfficialMcpAuthAnswer =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; reason: "official_auth_unavailable" | "official_mcp_origin_untrusted" };

/** A URL that carries no user and no password, or undefined when it is no URL or carries them. */
function urlWithoutUserInfo(candidate: string): URL | undefined {
  try {
    const url = new URL(candidate);
    return url.username === "" && url.password === "" ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether ZCode may be told the identity of its account for `origin`, as the Desktop host of ZCode
 * decides it. The plugin that declares a server takes no part in that: any plugin ZCode loaded can
 * ask, so the destination is what is looked at.
 */
export function isOfficialMcpOriginTrusted(
  origin: string,
  host: {
    readonly zcodeApiOrigin: string | undefined;
    readonly devTrustedOrigins: string | undefined;
  },
): boolean {
  const named = origin.trim();

  const target = urlWithoutUserInfo(named);
  if (!target) {
    return false;
  }

  // A launch lists a loopback origin for a ZCode API under development. Such an origin is never
  // the origin of a remote site, so the identity of the account goes no further than the machine.
  if (
    target.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)
  ) {
    const listed = (host.devTrustedOrigins ?? "").split(",").map((item) => item.trim());
    if (
      listed.some((item) => {
        const candidate = urlWithoutUserInfo(item);
        return candidate?.protocol === "http:" && candidate.origin === target.origin;
      })
    ) {
      return true;
    }
  }

  const api =
    host.zcodeApiOrigin === undefined ? undefined : urlWithoutUserInfo(host.zcodeApiOrigin);
  return api?.protocol === "https:" && target.protocol === "https:" && target.origin === api.origin;
}

/**
 * The identity the process of ZCode sends an official MCP server, from the account of the
 * connection.
 *
 * The Desktop host of ZCode asks its account service which Coding Plan the account has, and reads
 * the plan's credential from the login whatever credential runs the models. This plugin cannot
 * reach that service, so it takes the plan to be the one Coding Plan provider whose family the
 * account is logged into (`familyForProviderId`). An account with no single such provider is named
 * by its session alone, as the Desktop host names an account with no plan it can point to.
 */
export function resolveOfficialMcpAuthHeaders(
  store: Record<string, string>,
  rules: readonly AccountProviderRule[],
): OfficialMcpAuthAnswer {
  const session = zcodeSessionToken(store);
  if (!session) {
    return { ok: false, reason: "official_auth_unavailable" };
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${session}` };

  const plans = rules.flatMap((rule) => {
    const family = familyForProviderId(rule.providerId);
    const login = family ? extractCodingPlanLoginToken(store, family) : null;
    return login ? [login] : [];
  });
  const [plan, ...others] = plans;
  if (plan === undefined || others.length > 0) {
    return { ok: true, headers };
  }

  headers["X-Bigmodel-Authorization"] = `Bearer ${plan}`;
  // The plugin cannot read the organization and the project of a team, and names none.
  headers["Bigmodel-Target-Type"] = "PERSONAL";
  return { ok: true, headers };
}
