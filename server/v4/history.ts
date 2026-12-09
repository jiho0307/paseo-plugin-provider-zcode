import { z } from "zod";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { ZCodeTransport } from "../transport/stdio";
import { sessionConfigSchema } from "./conversation-frame";
import { conversationRowSchema, type V4Row, type V4ToolCallRow } from "./rows";
import {
  descriptorFromSubagentRow,
  mergeSubagentDescriptor,
  type V4SubagentDescriptor,
} from "./subagents";
import { createProjectionRows } from "./projection-rows";
import { isSubagentToolName } from "./tool-calls";
import { rowTime, rowToTimelineItem } from "./timeline";

/** An item of the stored history, with the time ZCode created its row at when it stored one. */
export interface ReplayedItem {
  item: ProviderTimelineItem;
  timestamp?: string;
}

export interface OlderHistoryResult {
  items: ReplayedItem[];
  rowProjection: ReturnType<typeof createProjectionRows>;
  subagents: V4SubagentDescriptor[];
}

export const historySnapshotFrameSchema = z
  .object({
    payload: z.object({
      kind: z.literal("snapshot"),
      snapshot: z.object({
        logEpoch: z.string(),
        revision: z.number(),
        // Read where the first frame of a session is read, because a subagent is told of Paseo
        // before any other frame of it is applied.
        config: sessionConfigSchema.optional(),
        rows: z.object({
          firstRowId: z.number().nullish(),
          window: z.array(z.object({ rowId: z.number() })),
        }),
      }),
    }),
  })
  .transform(({ payload }) => payload.snapshot);

const historyPageSchema = z.object({
  rows: z.array(conversationRowSchema),
  atRevision: z.number(),
  atLogEpoch: z.string(),
  hasMore: z.boolean(),
});

class HistoryChangedError extends Error {
  constructor() {
    super("ZCode history changed while it was being imported");
    this.name = "HistoryChangedError";
  }
}

export async function readOlderHistory(
  transport: ZCodeTransport,
  sessionId: string,
  snapshot: z.infer<typeof historySnapshotFrameSchema>,
  options?: { isSubsession?: boolean },
): Promise<OlderHistoryResult> {
  const rowPages: V4Row[][] = [];
  let beforeRowId: number | undefined = snapshot.rows.window[0]?.rowId;
  const firstRowId = snapshot.rows.firstRowId;
  while (beforeRowId !== undefined && firstRowId != null && beforeRowId > firstRowId) {
    const page: z.infer<typeof historyPageSchema> = await transport.request(
      "v4/conversation/rowsRange",
      { sessionId, beforeRowId, limit: 200, clientMode: "desktop-continuous" },
      { resultSchema: historyPageSchema, timeoutMs: 15_000 },
    );
    const oldest = page.rows[0]?.rowId;
    if (
      oldest === undefined ||
      oldest >= beforeRowId ||
      page.atRevision !== snapshot.revision ||
      page.atLogEpoch !== snapshot.logEpoch
    ) {
      throw new HistoryChangedError();
    }
    rowPages.push(page.rows);
    beforeRowId = page.hasMore ? oldest : undefined;
  }

  const orderedRows = rowPages.reverse().flat();
  const toolCallsById = new Map<string, V4ToolCallRow>();
  for (const row of orderedRows) {
    if (row.kind === "toolCall" && "toolCallId" in row) {
      toolCallsById.set(row.toolCallId, row);
    }
  }

  const projection = createProjectionRows(options?.isSubsession ?? false);
  projection.replace(orderedRows, false);
  const items: ReplayedItem[] = [];
  const subagents = new Map<string, V4SubagentDescriptor>();
  for (const row of orderedRows) {
    const item =
      (row.kind === "subagent" && "subagentType" in row) ||
      (row.kind === "toolCall" && "toolCallId" in row && isSubagentToolName(row.toolName))
        ? projection.projectSubagentCall(row, null)
        : rowToTimelineItem(row, options);
    if (item) {
      const timestamp = rowTime(row);
      items.push({ item, ...(timestamp ? { timestamp } : {}) });
    }
    if (row.kind === "subagent" && "subagentType" in row) {
      const pairedToolCall = row.parentToolCallId
        ? toolCallsById.get(row.parentToolCallId)
        : undefined;
      const descriptor = descriptorFromSubagentRow(row, pairedToolCall);
      if (descriptor) {
        subagents.set(
          descriptor.childSessionId,
          mergeSubagentDescriptor(subagents.get(descriptor.childSessionId), descriptor),
        );
      }
    }
  }

  return {
    items,
    rowProjection: projection,
    subagents: Array.from(subagents.values()),
  };
}
