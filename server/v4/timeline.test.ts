import { describe, expect, it } from "vitest";
import { conversationRowSchema } from "./rows";
import { rowTime, rowToTimelineItem } from "./timeline";

describe("rowToTimelineItem", () => {
  it("maps historical rows directly via rowToTimelineItem for older history pages", () => {
    const compactSuccess = conversationRowSchema.parse({
      rowId: 20,
      kind: "timelineMarker",
      marker: { type: "compact", origin: "manual", status: "success", tokensBefore: 64_000 },
    });
    const compactNoop = conversationRowSchema.parse({
      rowId: 21,
      kind: "timelineMarker",
      marker: { type: "compact", origin: "manual", status: "noop" },
    });
    const todoSuccess = conversationRowSchema.parse({
      rowId: 22,
      kind: "toolCall",
      toolCallId: "tc-h-1",
      toolName: "TodoWrite",
      status: "success",
      input: { todos: [{ content: "Verify history", status: "completed", priority: "high" }] },
    });

    expect(rowToTimelineItem(compactSuccess)).toEqual({
      id: "zcode-row-20",
      type: "compaction",
      status: "completed",
      trigger: "manual",
      preTokens: 64_000,
    });
    expect(rowToTimelineItem(compactNoop)).toBeNull();
    expect(rowToTimelineItem(todoSuccess)).toEqual({
      id: "zcode-row-22",
      type: "todo",
      items: [{ text: "Verify history", status: "completed", completed: true }],
    });
  });

  it("marks turns that ZCode starts for background results", () => {
    const header = conversationRowSchema.parse({
      rowId: 30,
      kind: "turnHeader",
      origin: "backgroundResult",
      originMeta: { backgroundSource: "bash", workId: "exec_1", title: "Sleep then echo" },
      state: "running",
    });
    const userTurn = conversationRowSchema.parse({
      rowId: 31,
      kind: "turnHeader",
      origin: "userInput",
      state: "running",
    });

    expect(rowToTimelineItem(header)).toEqual({
      id: "zcode-row-30",
      type: "tool_call",
      callId: "zcode-background-result-30",
      name: "background_result",
      status: "completed",
      error: null,
      detail: { type: "plain_text", label: "Sleep then echo", icon: "wrench" },
      metadata: { backgroundSource: "bash", workId: "exec_1" },
    });
    expect(rowToTimelineItem(userTurn)).toBeNull();
  });

  it("projects ExitPlanMode tool calls into plan tool_call items with approval outcome", () => {
    const pending = conversationRowSchema.parse({
      rowId: 30,
      kind: "toolCall",
      toolCallId: "tc-plan-1",
      toolName: "ExitPlanMode",
      status: "pendingApproval",
      input: { plan: "# Plan\n1. Add tests\n2. Implement" },
      approvalInteractionId: "int-plan-1",
    });
    const approved = conversationRowSchema.parse({
      rowId: 30,
      kind: "toolCall",
      toolCallId: "tc-plan-1",
      toolName: "ExitPlanMode",
      status: "success",
      input: { plan: "# Plan\n1. Add tests\n2. Implement" },
    });
    const rejected = conversationRowSchema.parse({
      rowId: 31,
      kind: "toolCall",
      toolCallId: "tc-plan-2",
      toolName: "ExitPlanMode",
      status: "error",
      input: { plan: "# Rejected plan" },
      error: { code: "plan_rejected", message: "Needs revision" },
    });
    const cancelled = conversationRowSchema.parse({
      rowId: 32,
      kind: "toolCall",
      toolCallId: "tc-plan-3",
      toolName: "ExitPlanMode",
      status: "cancelled",
      input: { plan: "# Canceled plan" },
    });

    expect(rowToTimelineItem(pending)).toEqual({
      id: "zcode-row-30",
      type: "tool_call",
      callId: "tc-plan-1",
      name: "ExitPlanMode",
      status: "running",
      error: null,
      detail: { type: "plan", text: "# Plan\n1. Add tests\n2. Implement" },
      metadata: { zcodeStatus: "pendingApproval", approvalInteractionId: "int-plan-1" },
    });
    expect(rowToTimelineItem(approved)).toEqual({
      id: "zcode-row-30",
      type: "tool_call",
      callId: "tc-plan-1",
      name: "plan_approval",
      status: "completed",
      error: null,
      detail: { type: "plan", text: "# Plan\n1. Add tests\n2. Implement" },
      metadata: { zcodeStatus: "success", approved: true },
    });
    expect(rowToTimelineItem(rejected)).toEqual({
      id: "zcode-row-31",
      type: "tool_call",
      callId: "tc-plan-2",
      name: "plan_approval",
      status: "completed",
      error: null,
      detail: { type: "plan", text: "# Rejected plan" },
      metadata: { zcodeStatus: "error", approved: false },
    });
    expect(rowToTimelineItem(cancelled)).toEqual({
      id: "zcode-row-32",
      type: "tool_call",
      callId: "tc-plan-3",
      name: "plan_approval",
      status: "canceled",
      error: null,
      detail: { type: "plan", text: "# Canceled plan" },
      metadata: { zcodeStatus: "cancelled" },
    });
  });

  it("strips ZCode cat -n line numbers from Read output and derives offset", () => {
    const row = conversationRowSchema.parse({
      rowId: 10,
      kind: "toolCall",
      toolCallId: "call-read-1",
      toolName: "Read",
      status: "success",
      input: { file_path: "/repo/src/index.ts" },
      output: { text: "1\timport a from 'a';\n2\t\n3\tconst x = 1;" },
    });

    expect(rowToTimelineItem(row)).toEqual({
      id: "zcode-row-10",
      type: "tool_call",
      callId: "call-read-1",
      name: "Read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/repo/src/index.ts",
        content: "import a from 'a';\n\nconst x = 1;",
        offset: 1,
      },
      metadata: { zcodeStatus: "success" },
    });
  });

  it("preserves explicit offset and limit and handles padded line numbers", () => {
    const row = conversationRowSchema.parse({
      rowId: 11,
      kind: "toolCall",
      toolCallId: "call-read-2",
      toolName: "read_file",
      status: "success",
      input: { file_path: "/repo/src/index.ts", offset: 41, limit: 2 },
      output: { text: "  41\tconst y = 2;\n  42\treturn y;" },
    });

    expect(rowToTimelineItem(row)).toEqual({
      id: "zcode-row-11",
      type: "tool_call",
      callId: "call-read-2",
      name: "read_file",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/repo/src/index.ts",
        content: "const y = 2;\nreturn y;",
        offset: 41,
        limit: 2,
      },
      metadata: { zcodeStatus: "success" },
    });
  });

  it("keeps trailing non-gutter notices while stripping numbered body lines", () => {
    const row = conversationRowSchema.parse({
      rowId: 12,
      kind: "toolCall",
      toolCallId: "call-read-3",
      toolName: "Read",
      status: "success",
      input: { file_path: "/repo/src/index.ts" },
      output: { text: "10\tline one\n11\tline two\n<system-reminder>truncated</system-reminder>" },
    });

    expect(rowToTimelineItem(row)).toEqual({
      id: "zcode-row-12",
      type: "tool_call",
      callId: "call-read-3",
      name: "Read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/repo/src/index.ts",
        content: "line one\nline two\n<system-reminder>truncated</system-reminder>",
        offset: 10,
      },
      metadata: { zcodeStatus: "success" },
    });
  });

  it("leaves non-gutter or non-sequential Read outputs untouched", () => {
    const rawRow = conversationRowSchema.parse({
      rowId: 13,
      kind: "toolCall",
      toolCallId: "call-read-4",
      toolName: "Read",
      status: "success",
      input: { file_path: "/repo/src/empty.txt" },
      output: {
        text: "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
      },
    });
    expect(rowToTimelineItem(rawRow)).toEqual({
      id: "zcode-row-13",
      type: "tool_call",
      callId: "call-read-4",
      name: "Read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/repo/src/empty.txt",
        content:
          "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
      },
      metadata: { zcodeStatus: "success" },
    });

    const truncatedRow = conversationRowSchema.parse({
      rowId: 14,
      kind: "toolCall",
      toolCallId: "call-read-5",
      toolName: "Read",
      status: "success",
      input: { file_path: "/repo/src/large.ts" },
      output: { text: "1\thead line\n...\n500\ttail line" },
    });
    expect(rowToTimelineItem(truncatedRow)).toEqual({
      id: "zcode-row-14",
      type: "tool_call",
      callId: "call-read-5",
      name: "Read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/repo/src/large.ts",
        content: "1\thead line\n...\n500\ttail line",
      },
      metadata: { zcodeStatus: "success" },
    });
  });
});

describe("rowTime", () => {
  it("formats a valid createdAt timestamp and ignores out-of-range values", () => {
    const valid = conversationRowSchema.parse({
      rowId: 1,
      kind: "userInput",
      text: "Hello",
      createdAt: 1_700_000_000_000,
    });
    const outOfRange = conversationRowSchema.parse({
      rowId: 2,
      kind: "userInput",
      text: "Hello",
      createdAt: 1e20,
    });
    const missing = conversationRowSchema.parse({
      rowId: 3,
      kind: "userInput",
      text: "Hello",
    });

    expect(rowTime(valid)).toBe("2023-11-14T22:13:20.000Z");
    expect(rowTime(outOfRange)).toBeUndefined();
    expect(rowTime(missing)).toBeUndefined();
  });
});
