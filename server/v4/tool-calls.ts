import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { toJsonRecord, toJsonValue, type JsonValue } from "./json-value";
import type { V4SubagentRow, V4ToolCallRow } from "./rows";

function extractStringField(
  record: Record<string, JsonValue> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function extractNumberField(
  record: Record<string, JsonValue> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" ? value : undefined;
}

export function isSubagentToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return normalized === "agent" || normalized === "task" || normalized === "subagent";
}

export function extractSubagentDescription(
  inputRecord: Record<string, JsonValue> | undefined,
): string | undefined {
  return (
    extractStringField(inputRecord, "description") ??
    extractStringField(inputRecord, "summary") ??
    extractStringField(inputRecord, "prompt")
  );
}

const READ_GUTTER_LINE = /^\s*(\d+)\t(.*)$/;

const fileDiffDisplaySchema = z.object({
  kind: z.literal("file_diff"),
  filePath: z.string().min(1),
  structuredPatch: z
    .array(
      z.object({
        oldStart: z.int().nonnegative(),
        oldLines: z.int().nonnegative(),
        newStart: z.int().nonnegative(),
        newLines: z.int().nonnegative(),
        lines: z.array(z.string()).min(1),
      }),
    )
    .min(1),
});

const taskOutputDisplaySchema = z.object({
  kind: z.literal("task_output"),
  retrievalStatus: z.string(),
  taskStatus: z.string().optional(),
  output: z.string().optional(),
});

const taskStopDisplaySchema = z.object({
  kind: z.literal("task_stop"),
  taskId: z.string(),
  command: z.string().optional(),
  message: z.string(),
});

const askUserQuestionInputSchema = z.object({
  questions: z.array(z.object({ question: z.string(), header: z.string() })),
});

interface StrippedReadContent {
  content: string;
  startLine: number | undefined;
}

// ZCode's Read tool formats text output with `cat -n` line numbers (`1\t...`),
// while Paseo renders its own line-number gutter from `detail.offset`. Strip
// sequential gutters so line numbers are not duplicated in the UI.
function stripReadLineNumberGutter(content: string): StrippedReadContent | undefined {
  if (content.length === 0) {
    return undefined;
  }

  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const stripped: string[] = [];
  let nonEmpty = 0;
  let matched = 0;
  let startLine: number | undefined;
  let prevNumber: number | undefined;
  let sequential = true;
  let firstNonEmptyMatched = false;
  let sawNonEmpty = false;

  for (const line of lines) {
    if (line.length === 0) {
      stripped.push(line);
      continue;
    }
    nonEmpty += 1;
    const match = line.match(READ_GUTTER_LINE);
    if (!match) {
      if (!sawNonEmpty) {
        return undefined;
      }
      stripped.push(line);
      sawNonEmpty = true;
      continue;
    }
    if (!sawNonEmpty) {
      firstNonEmptyMatched = true;
    }
    sawNonEmpty = true;
    matched += 1;
    const lineNumber = Number.parseInt(match[1], 10);
    if (startLine === undefined) {
      startLine = lineNumber;
    }
    if (prevNumber !== undefined && lineNumber !== prevNumber + 1) {
      sequential = false;
    }
    prevNumber = lineNumber;
    stripped.push(match[2]);
  }

  if (!firstNonEmptyMatched || !sequential || nonEmpty === 0) {
    return undefined;
  }
  if (matched / nonEmpty < 0.5) {
    return undefined;
  }

  return { content: stripped.join("\n"), startLine };
}

function mapToolDetail(row: V4ToolCallRow, pairedSubagent?: V4SubagentRow): ProviderToolCallDetail {
  const inputRecord = toJsonRecord(row.input);
  const outputRecord = toJsonRecord(row.output);
  const outputText =
    typeof row.output === "string"
      ? row.output
      : (extractStringField(outputRecord, "text") ?? extractStringField(outputRecord, "content"));

  const tool = row.toolName.toLowerCase();
  if (isSubagentToolName(tool)) {
    const subAgentType =
      pairedSubagent?.subagentType ??
      extractStringField(inputRecord, "subagent_type") ??
      extractStringField(inputRecord, "subagentType") ??
      extractStringField(inputRecord, "agent_type") ??
      extractStringField(inputRecord, "agentType");
    const description = extractSubagentDescription(inputRecord);
    const childSessionId = pairedSubagent?.childSessionId;
    return {
      type: "sub_agent",
      ...(subAgentType ? { subAgentType } : {}),
      ...(description ? { description } : {}),
      ...(childSessionId ? { childSessionId } : {}),
      log: outputText ?? pairedSubagent?.summaryText ?? "",
    };
  }
  if (tool === "bash" || tool === "shell") {
    const command = extractStringField(inputRecord, "command") ?? row.inputText ?? "";
    const cwd = extractStringField(inputRecord, "cwd");
    const exitCode = extractNumberField(outputRecord, "exitCode");
    return {
      type: "shell",
      command,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(outputText !== undefined ? { output: outputText } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }

  if (tool === "read" || tool === "read_file") {
    const filePath =
      extractStringField(inputRecord, "file_path") ??
      extractStringField(inputRecord, "filePath") ??
      extractStringField(inputRecord, "path") ??
      "";
    const stripped = outputText !== undefined ? stripReadLineNumberGutter(outputText) : undefined;
    const content = stripped?.content ?? outputText;
    const offset = extractNumberField(inputRecord, "offset") ?? stripped?.startLine;
    const limit = extractNumberField(inputRecord, "limit");
    return {
      type: "read",
      filePath,
      ...(content !== undefined ? { content } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  }

  if (tool === "edit" || tool === "edit_file") {
    const { data: fileDiff } = fileDiffDisplaySchema.safeParse(outputRecord?.display);
    const filePath =
      extractStringField(inputRecord, "file_path") ??
      extractStringField(inputRecord, "filePath") ??
      extractStringField(inputRecord, "path") ??
      fileDiff?.filePath ??
      "";
    const oldString = extractStringField(inputRecord, "old_string");
    const newString = extractStringField(inputRecord, "new_string");
    const unifiedDiff = fileDiff?.structuredPatch
      .flatMap(({ oldStart, oldLines, newStart, newLines, lines }) => [
        `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`,
        ...lines,
      ])
      .join("\n");
    return {
      type: "edit",
      filePath,
      ...(oldString !== undefined ? { oldString } : {}),
      ...(newString !== undefined ? { newString } : {}),
      ...(unifiedDiff !== undefined ? { unifiedDiff } : {}),
    };
  }

  if (tool === "write" || tool === "write_file") {
    const filePath =
      extractStringField(inputRecord, "file_path") ??
      extractStringField(inputRecord, "filePath") ??
      extractStringField(inputRecord, "path") ??
      "";
    const content = extractStringField(inputRecord, "content");
    return {
      type: "write",
      filePath,
      ...(content !== undefined ? { content } : {}),
    };
  }

  if (tool === "grep" || tool === "glob" || tool === "search" || tool === "websearch") {
    const query =
      extractStringField(inputRecord, "pattern") ??
      extractStringField(inputRecord, "query") ??
      row.inputText ??
      "";
    return {
      type: "search",
      query,
      ...(outputText !== undefined ? { content: outputText } : {}),
    };
  }

  if (tool === "skill") {
    const skill = extractStringField(inputRecord, "skill");
    return {
      type: "plain_text",
      ...(skill !== undefined ? { label: skill } : {}),
      ...(outputText !== undefined ? { text: outputText } : {}),
      icon: "sparkles",
    };
  }

  if (tool === "askuserquestion") {
    const { data } = askUserQuestionInputSchema.safeParse(inputRecord);
    const questions = data?.questions ?? [];
    // ZCode records the answers only in its summary text, not in the tool input.
    const text = [questions.map(({ question }) => question).join("\n"), outputText]
      .filter((part) => part !== undefined && part.length > 0)
      .join("\n\n");
    return {
      type: "plain_text",
      ...(questions.length > 0 ? { label: questions.map(({ header }) => header).join(", ") } : {}),
      ...(text.length > 0 ? { text } : {}),
      icon: "brain",
    };
  }

  // ZCode tells models TaskOutput is deprecated in favor of task notifications, but the tool is
  // still registered and older sessions replay TaskOutput rows from history.
  if (tool === "taskoutput") {
    const { data: display } = taskOutputDisplaySchema.safeParse(outputRecord?.display);
    const taskId = extractStringField(inputRecord, "task_id");
    const status = display?.taskStatus ?? display?.retrievalStatus;
    const label = taskId !== undefined && status !== undefined ? `${taskId} (${status})` : taskId;
    const text = display?.output ?? outputText;
    return {
      type: "plain_text",
      ...(label !== undefined ? { label } : {}),
      ...(text !== undefined ? { text } : {}),
      icon: "square_terminal",
    };
  }

  if (tool === "taskstop") {
    const { data: display } = taskStopDisplaySchema.safeParse(outputRecord?.display);
    const label = display?.taskId ?? extractStringField(inputRecord, "task_id");
    const text = display
      ? [display.message, display.command].filter((part) => part !== undefined).join("\n")
      : outputText;
    return {
      type: "plain_text",
      ...(label !== undefined ? { label } : {}),
      ...(text !== undefined ? { text } : {}),
      icon: "square_terminal",
    };
  }

  // webReader is a GLM server-side tool that ZCode records as an MCP tool card.
  if (tool === "webfetch" || tool === "fetch" || tool === "webreader") {
    const url = extractStringField(inputRecord, "url") ?? "";
    const prompt = extractStringField(inputRecord, "prompt");
    return {
      type: "fetch",
      url,
      ...(prompt !== undefined ? { prompt } : {}),
      ...(outputText !== undefined ? { result: outputText } : {}),
    };
  }

  return {
    type: "unknown",
    input: toJsonValue(row.input ?? row.inputText ?? null),
    output: toJsonValue(row.output ?? null),
  };
}

function mapToolMetadata(
  row: V4ToolCallRow,
  pairedSubagent?: V4SubagentRow,
): Record<string, JsonValue> | undefined {
  const metadata: Record<string, JsonValue> = {
    zcodeStatus: row.status,
  };
  if (row.approvalInteractionId) {
    metadata.approvalInteractionId = row.approvalInteractionId;
  }
  if (row.backgrounded) {
    metadata.backgrounded = true;
  }
  if (row.workId) {
    metadata.workId = row.workId;
  }
  if (pairedSubagent?.childSessionId) {
    metadata.zcodeChildSessionId = pairedSubagent.childSessionId;
  }
  return metadata;
}

export function mapSubagentRow(
  row: V4SubagentRow,
  id: string,
  pairedToolCall?: V4ToolCallRow,
): ProviderTimelineItem {
  const description = pairedToolCall
    ? extractSubagentDescription(toJsonRecord(pairedToolCall.input))
    : undefined;
  const metadata: Record<string, JsonValue> = {
    zcodeStatus: row.status,
    ...(row.backgrounded ? { backgrounded: true } : {}),
    ...(row.workId ? { workId: row.workId } : {}),
    ...(row.childSessionId ? { zcodeChildSessionId: row.childSessionId } : {}),
  };
  const base = {
    id,
    type: "tool_call" as const,
    callId: row.parentToolCallId ?? row.entityId ?? `subagent-${row.rowId}`,
    name: pairedToolCall?.toolName ?? row.subagentType,
    detail: {
      type: "sub_agent" as const,
      subAgentType: row.subagentType,
      ...(description ? { description } : {}),
      ...(row.childSessionId ? { childSessionId: row.childSessionId } : {}),
      log: row.summaryText,
    },
    metadata,
  };
  if (row.status === "failed") {
    return {
      ...base,
      status: "failed",
      error: row.summaryText || "Subagent failed",
    };
  }
  const status =
    row.status === "success" ? "completed" : row.status === "cancelled" ? "canceled" : "running";
  return {
    ...base,
    status,
    error: null,
  };
}

const todoEntrySchema = z.object({
  content: z.string().optional(),
  text: z.string().optional(),
  status: z.string().optional(),
  id: z.string().optional(),
  activeForm: z.string().optional(),
});

const todoCollectionSchema = z.object({
  todos: z.array(todoEntrySchema),
});

type TodoTimelineItems = Extract<ProviderTimelineItem, { type: "todo" }>["items"];

function isTodoWriteToolName(toolName: string): boolean {
  return toolName.toLowerCase().replace(/[_\s-]/g, "") === "todowrite";
}

function normalizeTodoStatus(status: string | undefined): "pending" | "in_progress" | "completed" {
  const normalized = status?.trim().replace(/-/g, "_").toLowerCase();
  if (normalized === "completed") {
    return "completed";
  }
  if (normalized === "in_progress" || normalized === "inprogress") {
    return "in_progress";
  }
  return "pending";
}

function parseJsonObject(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseTodoItemsFromPayload(value: unknown): TodoTimelineItems | null {
  let candidate: unknown = value;
  if (typeof candidate === "string") {
    candidate = parseJsonObject(candidate);
  } else if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
    const direct = todoCollectionSchema.safeParse(candidate);
    if (direct.success) {
      return toTodoTimelineItems(direct.data.todos);
    }
    const textField = "text" in candidate ? candidate.text : undefined;
    if (typeof textField === "string") {
      candidate = parseJsonObject(textField);
    }
  }

  const parsed = todoCollectionSchema.safeParse(candidate);
  return parsed.success ? toTodoTimelineItems(parsed.data.todos) : null;
}

function toTodoTimelineItems(
  entries: readonly z.infer<typeof todoEntrySchema>[],
): TodoTimelineItems {
  const items: TodoTimelineItems = [];
  for (const entry of entries) {
    const text = (entry.content ?? entry.text ?? "").trim();
    if (text.length === 0) {
      continue;
    }
    const status = normalizeTodoStatus(entry.status);
    const id = entry.id?.trim();
    const activeForm = entry.activeForm?.trim();
    items.push({
      ...(id ? { id } : {}),
      text,
      status,
      completed: status === "completed",
      ...(activeForm ? { activeForm } : {}),
    });
  }
  return items;
}

function isExitPlanModeToolName(toolName: string): boolean {
  return toolName.toLowerCase().replace(/[_\s-]/g, "") === "exitplanmode";
}

function mapExitPlanModeRow(row: V4ToolCallRow, id: string): ProviderTimelineItem {
  const inputRecord = toJsonRecord(row.input);
  const planText = extractStringField(inputRecord, "plan") ?? "";
  const isTerminal =
    row.status === "success" || row.status === "error" || row.status === "cancelled";
  const baseMetadata = mapToolMetadata(row);
  const metadata: Record<string, JsonValue> = {
    ...baseMetadata,
    ...(row.status === "success"
      ? { approved: true }
      : row.status === "error"
        ? { approved: false }
        : {}),
  };

  // Paseo hides pending ExitPlanMode rows while the plan approval card is active, then renders
  // the resolved plan card when the tool name switches to "plan_approval".
  return {
    id,
    type: "tool_call",
    callId: row.toolCallId,
    name: isTerminal ? "plan_approval" : row.toolName,
    status: row.status === "cancelled" ? "canceled" : isTerminal ? "completed" : "running",
    error: null,
    detail: { type: "plan", text: planText },
    metadata,
  };
}

function mapTodoWriteRow(row: V4ToolCallRow, id: string): ProviderTimelineItem | null {
  if (row.status !== "success") {
    return null;
  }
  const items = parseTodoItemsFromPayload(row.input) ?? parseTodoItemsFromPayload(row.output);
  if (items === null) {
    return null;
  }
  return { id, type: "todo", items };
}

export function mapToolCallRow(
  row: V4ToolCallRow,
  id: string,
  pairedSubagent?: V4SubagentRow,
): ProviderTimelineItem | null {
  if (isTodoWriteToolName(row.toolName)) {
    return mapTodoWriteRow(row, id);
  }
  if (isExitPlanModeToolName(row.toolName)) {
    return mapExitPlanModeRow(row, id);
  }

  const detail = mapToolDetail(row, pairedSubagent);
  const metadata = mapToolMetadata(row, pairedSubagent);

  if (row.status === "error") {
    return {
      id,
      type: "tool_call",
      callId: row.toolCallId,
      name: row.toolName,
      status: "failed",
      error: toJsonValue(row.error ?? { message: "Tool execution failed" }),
      detail,
      metadata,
    };
  }

  const status =
    row.status === "success" ? "completed" : row.status === "cancelled" ? "canceled" : "running";

  return {
    id,
    type: "tool_call",
    callId: row.toolCallId,
    name: row.toolName,
    status,
    error: null,
    detail,
    metadata,
  };
}
