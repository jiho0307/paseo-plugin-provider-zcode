import { basename } from "node:path";
import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";
import { readSessionsIndex } from "../v4/sessions-index";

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

/** Answers a request of Paseo for the sessions it can import, newest first. */
export async function listSessions(
  input: Extract<ProviderInput, { type: "sessions" }>,
  transport: ZCodeTransport,
  emit: (event: ProviderEvent) => void,
): Promise<void> {
  try {
    const { cwd } = input;
    const entries: ListedSession[] = cwd
      ? (await readSessionsIndex(transport, cwd)).map((entry) => ({ ...entry, cwd }))
      : await readStoredSessions(transport);
    const query = input.query?.trim().toLowerCase();
    const sessions = entries
      .filter(
        (entry) =>
          !query ||
          [entry.title, entry.lastAssistantPreview, basename(entry.cwd)].some((value) =>
            value?.toLowerCase().includes(query),
          ),
      )
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, input.limit)
      .map(({ sessionId, title, lastAssistantPreview, lastActivityAt, cwd: workspacePath }) => ({
        persistence: { version: 1, data: { zcodeSessionId: sessionId, workspacePath } },
        cwd: workspacePath,
        title,
        ...(lastAssistantPreview ? { description: lastAssistantPreview } : {}),
        updatedAt: new Date(lastActivityAt).toISOString(),
      }));
    emit({ type: "sessions", requestId: input.requestId, sessions });
    emit({ type: "request.completed", requestId: input.requestId });
  } catch (error) {
    emit({
      type: "request.failed",
      requestId: input.requestId,
      error: { message: error instanceof Error ? error.message : String(error) },
    });
  }
}
