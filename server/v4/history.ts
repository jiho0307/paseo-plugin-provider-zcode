import { z } from "zod";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { ZCodeTransport } from "../transport/stdio";
import { conversationRowSchema } from "./rows";
import { rowToTimelineItem } from "./timeline";

export const historySnapshotFrameSchema = z
  .object({
    payload: z.object({
      kind: z.literal("snapshot"),
      snapshot: z.object({
        logEpoch: z.string(),
        revision: z.number(),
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
): Promise<ProviderTimelineItem[]> {
  const pages: ProviderTimelineItem[][] = [];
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
    const items = page.rows.map(rowToTimelineItem).filter((item) => item !== null);
    pages.push(items);
    beforeRowId = page.hasMore ? oldest : undefined;
  }
  return pages.reverse().flat();
}
