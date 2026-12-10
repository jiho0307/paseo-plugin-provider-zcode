import type { ProviderToolPolicy } from "@getpaseo/plugin/server/provider";
import type { V4SessionConfig, V4SessionProjection } from "../v4/projection";
import type { UntrustedWorkspaceServer } from "../workspace-mcp-trust";
import type { FrameRecovery } from "./recovery";
import type { QueuedInputs } from "./queued-inputs";

/**
 * ZCode's Cron tools call automation RPCs that only ZCode Desktop handles.
 * See docs/decisions/0007-hide-the-zcode-cron-tools.md.
 */
export const ZCODE_CRON_TOOL_DENYLIST = [
  "CronCreate",
  "CronUpdate",
  "CronDelete",
  "CronList",
] as const;

export interface ActiveSession {
  paseoSessionId: string;
  parentSessionId?: string;
  zcodeSessionId: string;
  workspacePath: string;
  queuedInputs?: QueuedInputs;
  pendingPromptAbort?: AbortController;
  promptRequestsInFlight?: number;
  promptAdmission?: { logEpoch: string | null; revision: number };
  slashMentions?: ReadonlyMap<string, string>;
  /** The slash commands announced to Paseo, which ZCode runs between turns only. */
  slashCommands?: ReadonlySet<string>;
  topic: string;
  subscriptionId: string;
  projection: V4SessionProjection;
  /** Resyncs under way for the conversation frames this subscription lost. */
  frameRecovery: FrameRecovery;
  childSessionIds: Set<string>;
  settledSubagentIds: Set<string>;
  failedSubagentIds: Set<string>;
  pendingTitle?: string;
  toolPolicy?: ProviderToolPolicy;
  autoApprovedPermissions: Set<string>;
  providerId?: string;
  model?: string;
  mode: string;
  planEnabled: boolean;
  thinkingOption?: string;
  /** The last ZCode session config seen in frames, to detect changes made inside ZCode. */
  zcodeConfig: V4SessionConfig | null;
  /**
   * True once ZCode stored the session, which it does when it accepts the first input of the
   * session, before any row of it, and for some inputs such as `/compact` without a user message.
   */
  storedInZCode?: boolean;
  /** True for a session Paseo asked not to persist, which has nothing to be opened again from. */
  notPersisted?: boolean;
  /** The workspace MCP servers the trust request of the session is about, until it is answered. */
  untrustedWorkspaceMcp?: UntrustedWorkspaceServer[];
  /** True from a trust answered while ZCode worked in the session until it is ended for it. */
  reopenForWorkspaceMcp?: boolean;
}

export interface SessionFrame {
  subscriptionId: string;
  params: unknown;
}

/** The Paseo session a problem of `session` belongs to: subsessions report to their root. */
export function findRootSessionId(
  session: ActiveSession,
  sessions: ReadonlyMap<string, ActiveSession>,
): string {
  let current = session;
  while (current.parentSessionId) {
    const parent = sessions.get(current.parentSessionId);
    if (!parent) {
      break;
    }
    current = parent;
  }
  return current.paseoSessionId;
}
