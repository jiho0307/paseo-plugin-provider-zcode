import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";
import { historySnapshotFrameSchema, readOlderHistory } from "./history";

const rowsRangeParamsSchema = z.object({
  beforeRowId: z.number(),
});

function createFakeTransport(
  pages: Record<
    number,
    { rows: unknown[]; atRevision: number; atLogEpoch: string; hasMore: boolean }
  >,
): ZCodeTransport {
  return {
    async request<T = unknown>(
      method: string,
      params: unknown,
      options?: { resultSchema?: z.ZodType<T> },
    ): Promise<T> {
      if (method !== "v4/conversation/rowsRange") {
        throw new Error(`Unexpected method: ${method}`);
      }
      const { beforeRowId } = rowsRangeParamsSchema.parse(params);
      const page = pages[beforeRowId];
      if (!page) {
        throw new Error(`Missing page before ${beforeRowId}`);
      }
      if (!options?.resultSchema) {
        throw new Error("Expected resultSchema for rowsRange");
      }
      return options.resultSchema.parse(page);
    },
    notify() {},
    respond() {},
    respondError() {},
    onNotification() {
      return () => {};
    },
    onServerRequest() {
      return () => {};
    },
    onStderr() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    async close() {},
  };
}

describe("readOlderHistory", () => {
  it("returns older timeline items and extracts paired subagent descriptors in chronological order", async () => {
    const transport = createFakeTransport({
      10: {
        rows: [
          {
            rowId: 5,
            kind: "subagent",
            parentToolCallId: "tc-old-agent",
            subagentType: "Explore",
            status: "success",
            summaryText: "Explore",
            childSessionId: "z-old-child-1",
          },
          { rowId: 6, kind: "assistantText", text: "Summary from older turn" },
        ],
        atRevision: 4,
        atLogEpoch: "epoch-1",
        hasMore: true,
      },
      5: {
        rows: [
          { rowId: 1, kind: "userInput", text: "Earlier prompt" },
          {
            rowId: 2,
            kind: "toolCall",
            toolCallId: "tc-old-agent",
            toolName: "Agent",
            status: "success",
            input: { subagent_type: "Explore", description: "Check older directory" },
          },
        ],
        atRevision: 4,
        atLogEpoch: "epoch-1",
        hasMore: false,
      },
    });

    const snapshot = historySnapshotFrameSchema.parse({
      payload: {
        kind: "snapshot",
        snapshot: {
          logEpoch: "epoch-1",
          revision: 4,
          rows: { firstRowId: 1, window: [{ rowId: 10 }] },
        },
      },
    });

    const result = await readOlderHistory(transport, "z-sess-1", snapshot);
    expect(result.items).toEqual([
      { id: "zcode-row-1", type: "user_message", text: "Earlier prompt" },
      {
        id: "zcode-row-2",
        type: "tool_call",
        callId: "tc-old-agent",
        name: "Agent",
        status: "completed",
        error: null,
        detail: {
          type: "sub_agent",
          subAgentType: "Explore",
          description: "Check older directory",
          log: "",
        },
        metadata: { zcodeStatus: "success" },
      },
      {
        id: "zcode-row-5",
        type: "tool_call",
        callId: "tc-old-agent",
        name: "Explore",
        status: "completed",
        error: null,
        detail: {
          type: "sub_agent",
          subAgentType: "Explore",
          childSessionId: "z-old-child-1",
          log: "Explore",
        },
        metadata: { zcodeStatus: "success", zcodeChildSessionId: "z-old-child-1" },
      },
      { id: "zcode-row-6", type: "assistant_message", text: "Summary from older turn" },
    ]);
    expect(result.subagents).toEqual([
      {
        childSessionId: "z-old-child-1",
        toolCallId: "tc-old-agent",
        title: "Explore",
        description: "Check older directory",
        status: "completed",
      },
    ]);
  });
});
