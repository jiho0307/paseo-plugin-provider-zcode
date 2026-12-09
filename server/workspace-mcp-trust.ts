import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type { ZCodeMcpServer } from "./mcp-servers";
import type { ZCodeTransport } from "./transport/stdio";

const workspaceTrustSchema = z.object({
  declarationDigest: z.string().min(1),
  sourcePaths: z.array(z.string().min(1)),
  display: z.string(),
});

type WorkspaceTrust = z.infer<typeof workspaceTrustSchema>;

// Only what tells a server ZCode refused to connect, and what it would trust, from `mcp/list`.
const statusListSchema = z.object({
  statuses: z.record(
    z.string(),
    z.object({
      status: z.enum([
        "connecting",
        "connected",
        "disabled",
        "disconnected",
        "failed",
        "untrusted",
      ]),
      workspaceTrust: workspaceTrustSchema.optional(),
    }),
  ),
});

const trustRefusalSchema = z.enum([
  "workspace_mcp_declaration_changed",
  "workspace_mcp_trust_unavailable",
]);

const trustResultSchema = z.object({
  accepted: z.boolean(),
  reasonCode: trustRefusalSchema.optional(),
});

const TRUST_REFUSALS: Record<z.infer<typeof trustRefusalSchema>, string> = {
  workspace_mcp_declaration_changed:
    "Its declaration changed since the session opened. Reopen the session to review it",
  workspace_mcp_trust_unavailable: "ZCode could not record the trust. Try again later",
};

export interface UntrustedWorkspaceServer {
  name: string;
  /** What ZCode asks to be trusted as the declaration of `name`. It names a server without it too. */
  workspaceTrust?: WorkspaceTrust;
}

/**
 * The workspace servers ZCode left out because nobody trusted them for `cwd` yet. `status` mode
 * reads ZCode's trust records and connects nothing. A session asks about them in the request of
 * `workspaceMcpTrustRequest` (docs/decisions/0023-trust-a-workspace-mcp-server-from-paseo.md).
 *
 * ZCode reports nothing about a workspace server that its own config no longer holds, such as one
 * of a file above a nearer file that declares servers, so that server is not named either.
 */
export async function listUntrustedWorkspaceServers(
  transport: ZCodeTransport,
  cwd: string,
  servers: readonly ZCodeMcpServer[],
): Promise<UntrustedWorkspaceServer[]> {
  const sent = servers.filter(({ scope }) => scope === "workspace").map(({ name }) => name);
  if (sent.length === 0) {
    return [];
  }
  const { statuses } = await transport.request(
    "mcp/list",
    { workspace: { workspacePath: cwd, workspaceKey: cwd }, mode: "status" },
    { resultSchema: statusListSchema, timeoutMs: 15_000 },
  );
  return sent.flatMap((name) => {
    const server = statuses[name];
    if (server?.status !== "untrusted") {
      return [];
    }
    return [{ name, ...(server.workspaceTrust ? { workspaceTrust: server.workspaceTrust } : {}) }];
  });
}

export const WORKSPACE_MCP_TRUST_REQUEST_ID = "zcode-workspace-mcp-trust";

/** The one request Paseo shows for the servers of a session that wait for trust. */
export function workspaceMcpTrustRequest(
  sessionId: string,
  servers: readonly UntrustedWorkspaceServer[],
): Extract<ProviderEvent, { type: "session.permission" }> {
  const single = servers.length === 1 ? servers[0] : undefined;
  const subject = single
    ? `workspace MCP server "${single.name}"`
    : `${servers.length} workspace MCP servers`;
  return {
    type: "session.permission",
    sessionId,
    request: {
      id: WORKSPACE_MCP_TRUST_REQUEST_ID,
      name: subject,
      kind: "other",
      title: `Trust ${subject} for this folder?`,
      description: single?.workspaceTrust
        ? `Declared in ${single.workspaceTrust.sourcePaths.join(", ")}. ZCode connects it in this folder only, from your next message.`
        : "ZCode connects them in this folder only, from your next message. Each declaration names its file.",
      detail: {
        type: "plain_text",
        label: single ? "Declaration" : "Declarations",
        text: servers
          .flatMap(({ name, workspaceTrust }) =>
            workspaceTrust
              ? [
                  `${name} (declared in ${workspaceTrust.sourcePaths.join(", ")})\n${workspaceTrust.display}`,
                ]
              : [],
          )
          .join("\n\n"),
        icon: "wrench",
      },
      actions: [
        { id: "trust", label: "Trust for this folder", behavior: "allow", variant: "primary" },
        { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
      ],
    },
  };
}

/**
 * Asks ZCode to trust the declaration of a workspace server for `cwd`. ZCode refuses a declaration
 * that is no longer the one it reported.
 */
export async function trustWorkspaceServer(
  transport: ZCodeTransport,
  cwd: string,
  serverName: string,
  trust: WorkspaceTrust,
): Promise<z.infer<typeof trustResultSchema>> {
  return transport.request(
    "workspace/mcp/trust",
    {
      workspace: { workspacePath: cwd, workspaceKey: cwd },
      serverName,
      declarationDigest: trust.declarationDigest,
      trusted: true,
    },
    { resultSchema: trustResultSchema, timeoutMs: 15_000 },
  );
}

/** Why ZCode refused to trust a server, in the words of its own reason. */
export function trustRefusal(reasonCode: z.infer<typeof trustRefusalSchema> | undefined): string {
  return reasonCode ? TRUST_REFUSALS[reasonCode] : "ZCode did not say why";
}

/** The report of servers ZCode refused to trust, one line of each. */
export function untrustedServersNotice(
  sessionId: string,
  refused: readonly string[],
): Extract<ProviderEvent, { type: "session.notice" }> {
  return {
    type: "session.notice",
    sessionId,
    notice: {
      id: "zcode-mcp-trust-error",
      severity: "error",
      title: "ZCode did not trust these workspace MCP servers",
      description: refused.join("\n"),
    },
  };
}

/**
 * The report of servers ZCode trusted. `reopen` tells whether the session was ended now, will be
 * ended once its work finishes, or stays open because Paseo cannot reopen it.
 */
export function trustedServersNotice(
  sessionId: string,
  names: readonly string[],
  reopen: "now" | "after-work" | "none",
): Extract<ProviderEvent, { type: "session.notice" }> {
  const one = names.length === 1;
  const subject = one
    ? `Workspace MCP server "${names[0]}"`
    : `${names.length} workspace MCP servers`;
  const description =
    reopen === "now"
      ? `The session was ended to attach ${one ? "it" : "them"}, and opens again with your next message`
      : reopen === "after-work"
        ? `ZCode is still working in this session. It attaches the ${one ? "server" : "servers"} once that work ends, and the session opens again with your next message`
        : `ZCode attaches ${one ? "it" : "them"} in the next session opened in this folder`;
  return {
    type: "session.notice",
    sessionId,
    notice: {
      id: "zcode-mcp-trust",
      severity: "info",
      title: `${subject} ${one ? "is" : "are"} trusted for this folder`,
      description,
    },
  };
}
