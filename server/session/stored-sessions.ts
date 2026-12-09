import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";

// As many sessions as ZCode seeds a cold sessions index with for one directory.
const STORED_SESSIONS_LIMIT = 200;

const sessionListSchema = z.object({
  sessions: z.array(
    z.object({
      sessionId: z.string().min(1),
      title: z.string(),
      updatedAt: z.number().min(-8.64e15).max(8.64e15),
      workspace: z.object({
        workspacePath: z.string().min(1),
        workspaceKey: z.string().optional(),
        workspaceIdentity: z.string().optional(),
        remoteSessionId: z.string().optional(),
      }),
    }),
  ),
});

/** A session the import picker of Paseo lists, in the directory it belongs to. */
export interface ListedSession {
  sessionId: string;
  title: string;
  lastAssistantPreview?: string;
  lastActivityAt: number;
  cwd: string;
}

/**
 * The most recently updated sessions ZCode stores for local directories, newest first.
 *
 * shortcut: V4 lists the sessions of one directory only, so this reads the V3 `session/list`, which
 * has no reply preview; use V4 once ZCode adds a cross-directory listing. See
 * docs/decisions/0022-list-all-directories-through-v3.md.
 */
export async function readStoredSessions(transport: ZCodeTransport): Promise<ListedSession[]> {
  const { sessions } = await transport.request(
    "session/list",
    { limit: STORED_SESSIONS_LIMIT },
    { resultSchema: sessionListSchema, timeoutMs: 15_000 },
  );
  // A session of an SSH or WSL workspace runs on another machine than this one. Stored SQLite
  // rows carry no `remoteSessionId` and encode remote workspaces with a `remote:` prefix.
  return sessions
    .filter(({ workspace }) => {
      if (workspace.remoteSessionId !== undefined) return false;
      return ![workspace.workspaceIdentity, workspace.workspaceKey, workspace.workspacePath].some(
        (value) => value?.startsWith("remote:"),
      );
    })
    .map(({ sessionId, title, updatedAt, workspace }) => ({
      sessionId,
      title,
      lastActivityAt: updatedAt,
      cwd: workspace.workspacePath,
    }));
}
