import { createV4FrameReader } from "./frame";
import type {
  ProviderEvent,
  ProviderPermissionAction,
  ProviderPermissionRequest,
  ProviderPermissionResponse,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const sessionPhaseSchema = z.enum([
  "draft",
  "prewarming",
  "running",
  "completedSuccess",
  "completedInterrupted",
  "error",
]);
export type V4SessionPhase = z.infer<typeof sessionPhaseSchema>;

const sessionErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
});

const sessionControlSchema = z.object({
  phase: sessionPhaseSchema,
  lastError: sessionErrorSchema.nullable().optional(),
});

const permissionOptionSchema = z.object({
  optionId: z.string(),
  label: z.string(),
  kind: z.string().optional(),
});

const permissionPayloadSchema = z.object({
  kind: z.literal("permission"),
  toolCallId: z.string(),
  toolName: z.string(),
  summary: z.string(),
  detail: z.unknown().optional(),
  options: z.array(permissionOptionSchema),
});

const planApprovalPayloadSchema = z.object({
  kind: z.literal("userInput"),
  toolCallId: z.string().optional(),
  input: z.object({ plan: z.string() }).optional(),
  schema: z.object({ interaction: z.literal("plan_approval") }),
});

const sessionConfigSchema = z.object({
  mode: z.string(),
  planEnabled: z.boolean().optional(),
  planTransition: z.object({ toolCallId: z.string() }).optional(),
});

const pendingInteractionSchema = z.object({
  interactionId: z.string(),
  kind: z.string(),
  payload: z.unknown(),
});

const userInputSourceSchema = z.union([
  z.object({ kind: z.literal("session"), sessionId: z.string() }),
  z.object({ kind: z.literal("extension"), pluginId: z.string() }),
  z.object({ kind: z.string() }),
]);

const userInputRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("userInput"),
  text: z.string(),
  origin: z.string().optional(),
  source: userInputSourceSchema.optional(),
  sourceCommandId: z.string().optional(),
});

const turnHeaderRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("turnHeader"),
  state: z.string(),
  sourceCommandId: z.string().optional(),
});

const assistantTextRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("assistantText"),
  text: z.string(),
  state: z.enum(["streaming", "complete", "interrupted", "failed"]).optional(),
});

const reasoningRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("reasoning"),
  text: z.string(),
  state: z.enum(["streaming", "complete", "interrupted"]).optional(),
});

const toolCallRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("toolCall"),
  toolCallId: z.string(),
  toolName: z.string(),
  status: z.enum(["inputStreaming", "pendingApproval", "running", "success", "error", "cancelled"]),
  inputText: z.string().optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  approvalInteractionId: z.string().optional(),
  backgrounded: z.literal(true).optional(),
  workId: z.string().optional(),
});

const subagentRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("subagent"),
  entityId: z.string().optional(),
  parentToolCallId: z.string().optional(),
  subagentType: z.string(),
  status: z.enum(["running", "success", "failed", "cancelled"]),
  summaryText: z.string(),
  childSessionId: z.string().optional(),
  backgrounded: z.literal(true).optional(),
  workId: z.string().optional(),
});

const artifactRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("artifact"),
  displayName: z.string(),
  artifactType: z.string(),
  sizeBytes: z.number(),
});

const hookExecutionSchema = z.object({
  didExecute: z.boolean(),
  state: z.enum(["running", "completed", "failed"]),
  outcome: z.enum(["success", "blocked", "failed", "cancelled", "timed_out"]).optional(),
  blockReason: z.string().optional(),
  displayName: z.string(),
});

const hookInvocationRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("hookInvocation"),
  hookEventName: z.string(),
  state: z.enum(["running", "completed", "failed"]),
  executions: z.array(hookExecutionSchema),
});

const compactMarkerSchema = z.object({
  type: z.literal("compact"),
  origin: z.enum(["manual", "auto"]),
  status: z.enum(["running", "success", "failed", "noop", "cancelled"]),
  tokensBefore: z.number().optional(),
  tokensAfter: z.number().optional(),
  summaryRef: z.string().optional(),
});
type V4CompactMarker = z.infer<typeof compactMarkerSchema>;

const modelChangeMarkerSchema = z.object({
  type: z.literal("modelChange"),
  fromProvider: z.string().optional(),
  fromModel: z.string().optional(),
  toProvider: z.string(),
  toModel: z.string(),
  toThought: z.string().optional(),
});

const forkNoticeMarkerSchema = z.object({
  type: z.literal("forkNotice"),
  parentSessionId: z.string(),
  parentRowId: z.number(),
});

const forkCreatedMarkerSchema = z.object({
  type: z.literal("forkCreated"),
  childSessionId: z.string(),
  atRowId: z.number(),
});

const goalSetMarkerSchema = z.object({
  type: z.literal("goalSet"),
  objective: z.string(),
  previousObjective: z.string().optional(),
});

const goalVerifyMarkerSchema = z.object({
  type: z.literal("goalVerify"),
  iteration: z.number(),
  outcome: z.enum(["running", "pass", "notSatisfied", "failed"]),
  detail: z.string().optional(),
});

const retryNoticeMarkerSchema = z.object({
  type: z.literal("retryNotice"),
  attempt: z.number(),
  reasonCode: z.string(),
});

const checkpointRestoredMarkerSchema = z.object({
  type: z.literal("checkpointRestored"),
  checkpointId: z.string(),
});

const worktreeCreatedMarkerSchema = z.object({
  type: z.literal("worktreeCreated"),
  path: z.string(),
  sha: z.string(),
  ref: z.string().nullable().optional(),
  output: z.string().optional(),
});

const otherMarkerSchema = z.object({
  type: z.string(),
});

const timelineMarkerPayloadSchema = z.union([
  compactMarkerSchema,
  modelChangeMarkerSchema,
  forkNoticeMarkerSchema,
  forkCreatedMarkerSchema,
  goalSetMarkerSchema,
  goalVerifyMarkerSchema,
  retryNoticeMarkerSchema,
  checkpointRestoredMarkerSchema,
  worktreeCreatedMarkerSchema,
  otherMarkerSchema,
]);
type V4TimelineMarker = z.infer<typeof timelineMarkerPayloadSchema>;

const timelineMarkerRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("timelineMarker"),
  sourceCommandId: z.string().optional(),
  marker: timelineMarkerPayloadSchema,
});

const unknownRowSchema = z.object({
  rowId: z.number(),
  kind: z.string(),
});

export const conversationRowSchema = z.union([
  turnHeaderRowSchema,
  userInputRowSchema,
  assistantTextRowSchema,
  reasoningRowSchema,
  toolCallRowSchema,
  artifactRowSchema,
  subagentRowSchema,
  hookInvocationRowSchema,
  timelineMarkerRowSchema,
  unknownRowSchema,
]);
type V4Row = z.infer<typeof conversationRowSchema>;
type V4UserInputRow = z.infer<typeof userInputRowSchema>;
type V4ToolCallRow = z.infer<typeof toolCallRowSchema>;
type V4ArtifactRow = z.infer<typeof artifactRowSchema>;
type V4SubagentRow = z.infer<typeof subagentRowSchema>;
type V4HookInvocationRow = z.infer<typeof hookInvocationRowSchema>;

const sessionUsageSchema = z.object({
  contextWindow: z.object({ usedTokens: z.number(), maxTokens: z.number() }).nullable(),
  cumulative: z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number(),
  }),
});

const conversationSnapshotSchema = z.object({
  protocolVersion: z.literal(1),
  sessionId: z.string(),
  logEpoch: z.string(),
  seq: z.number(),
  revision: z.number(),
  control: sessionControlSchema,
  usage: sessionUsageSchema.optional(),
  config: sessionConfigSchema.optional(),
  pendingInteractions: z.array(pendingInteractionSchema).default([]),
  rows: z.object({
    window: z.array(conversationRowSchema),
  }),
});

const statePatchSchema = z.object({
  revision: z.number().optional(),
  control: sessionControlSchema.optional(),
  usage: sessionUsageSchema.optional(),
  config: sessionConfigSchema.optional(),
  pendingInteractions: z.array(pendingInteractionSchema).optional(),
});

const conversationDeltaSchema = z.union([
  z.object({ op: z.literal("row.appended"), row: conversationRowSchema }),
  z.object({ op: z.literal("row.upserted"), row: conversationRowSchema }),
  z.object({ op: z.literal("row.removed"), fromRowId: z.number() }),
  z.object({
    op: z.literal("row.delta"),
    rowId: z.number(),
    path: z.string(),
    append: z.string(),
  }),
  z.object({ op: z.literal("state.updated"), patch: statePatchSchema }),
  z.object({ op: z.string() }),
]);

const logicalConversationFrameSchema = z.object({
  topic: z.string(),
  subscriptionId: z.string(),
  fromSeq: z.number(),
  toSeq: z.number(),
  sentAt: z.number(),
  payload: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("snapshot"), snapshot: conversationSnapshotSchema }),
    z.object({ kind: z.literal("deltas"), deltas: z.array(conversationDeltaSchema) }),
  ]),
});
type LogicalConversationFrame = z.infer<typeof logicalConversationFrameSchema>;

export interface V4SessionProjectionState {
  logEpoch: string | null;
  seq: number;
  revision: number;
  phase: V4SessionPhase | null;
  activeTurnId: string | null;
  config: V4SessionConfig | null;
}

export interface V4SessionConfig {
  mode: string;
  planEnabled: boolean;
  /** Changes when a ZCode tool (EnterPlanMode, ExitPlanMode) toggles plan mode. */
  planTransitionId: string | null;
}

export interface V4SessionProjection {
  applyWireFrame(rawFrame: unknown): ProviderEvent[];
  getState(): V4SessionProjectionState;
  getPermissionRequest(permissionId: string): ProviderPermissionRequest | undefined;
}

function toJsonValue(value: unknown): JsonValue {
  const parsed = jsonValueSchema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }
  try {
    const serialized = JSON.parse(JSON.stringify(value));
    const reParsed = jsonValueSchema.safeParse(serialized);
    return reParsed.success ? reParsed.data : null;
  } catch {
    return null;
  }
}

function toJsonRecord(value: unknown): Record<string, JsonValue> | undefined {
  const json = toJsonValue(value);
  if (json !== null && typeof json === "object" && !Array.isArray(json)) {
    return json;
  }
  return undefined;
}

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

function isSubagentToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return normalized === "agent" || normalized === "task" || normalized === "subagent";
}

function extractSubagentDescription(
  inputRecord: Record<string, JsonValue> | undefined,
): string | undefined {
  return (
    extractStringField(inputRecord, "description") ??
    extractStringField(inputRecord, "summary") ??
    extractStringField(inputRecord, "prompt")
  );
}

const READ_GUTTER_LINE = /^\s*(\d+)\t(.*)$/;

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
    const filePath =
      extractStringField(inputRecord, "file_path") ??
      extractStringField(inputRecord, "filePath") ??
      extractStringField(inputRecord, "path") ??
      "";
    const oldString = extractStringField(inputRecord, "old_string");
    const newString = extractStringField(inputRecord, "new_string");
    return {
      type: "edit",
      filePath,
      ...(oldString !== undefined ? { oldString } : {}),
      ...(newString !== undefined ? { newString } : {}),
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

  if (tool === "webfetch" || tool === "fetch") {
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

function mapSubagentRow(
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

function mapCompactMarker(
  marker: V4CompactMarker,
  id: string,
  status: "loading" | "completed",
): ProviderTimelineItem {
  return {
    id,
    type: "compaction",
    status,
    trigger: marker.origin,
    ...(marker.tokensBefore !== undefined ? { preTokens: marker.tokensBefore } : {}),
  };
}

function extractCompactMarker(row: V4Row): V4CompactMarker | null {
  if (
    row.kind === "timelineMarker" &&
    "marker" in row &&
    row.marker.type === "compact" &&
    "origin" in row.marker
  ) {
    return row.marker;
  }
  return null;
}

function mapToolCallRow(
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

function mapUserInputRow(row: V4UserInputRow, id: string): ProviderTimelineItem {
  if (row.source && "sessionId" in row.source) {
    return {
      id,
      type: "notification",
      level: "info",
      message: `ZCode session ${row.source.sessionId} sent: ${row.text}`,
    };
  }
  if (row.source && "pluginId" in row.source) {
    return {
      id,
      type: "notification",
      level: "info",
      message: `ZCode extension ${row.source.pluginId} sent: ${row.text}`,
    };
  }
  if (row.origin !== undefined && row.origin !== "realUser") {
    return {
      id,
      type: "notification",
      level: "info",
      message: row.text,
    };
  }
  return {
    id,
    type: "user_message",
    text: row.text,
    ...(row.sourceCommandId ? { clientMessageId: row.sourceCommandId } : {}),
  };
}

function mapArtifactRow(row: V4ArtifactRow, id: string): ProviderTimelineItem {
  return {
    id,
    type: "notification",
    level: "info",
    message: `${row.displayName} (${row.artifactType}, ${row.sizeBytes} bytes)`,
  };
}

function mapHookInvocationRow(row: V4HookInvocationRow, id: string): ProviderTimelineItem | null {
  if (row.state === "running" || row.executions.some((hook) => hook.state === "running")) {
    return null;
  }
  const problems: Array<{ hook: z.infer<typeof hookExecutionSchema>; outcome: string }> = [];
  for (const hook of row.executions) {
    if (!hook.didExecute) {
      continue;
    }
    const outcome =
      hook.outcome && hook.outcome !== "success"
        ? hook.outcome
        : hook.state === "failed"
          ? "failed"
          : undefined;
    if (outcome) {
      problems.push({ hook, outcome });
    }
  }
  if (problems.length === 0) {
    return null;
  }
  const outcomes = new Set(problems.map((problem) => problem.outcome));
  const level = outcomes.has("failed")
    ? "error"
    : outcomes.has("blocked") || outcomes.has("timed_out")
      ? "warning"
      : "info";
  const summary = problems
    .map(
      ({ hook, outcome }) =>
        `${outcome.replace("_", " ")}: ${hook.displayName}${hook.blockReason ? ` (${hook.blockReason})` : ""}`,
    )
    .join("; ");
  return {
    id,
    type: "notification",
    level,
    message: `${row.hookEventName} hook ${summary}`,
  };
}

function mapNotificationMarker(marker: V4TimelineMarker, id: string): ProviderTimelineItem | null {
  if (marker.type === "modelChange" && "toModel" in marker) {
    const to = `${marker.toProvider}/${marker.toModel}`;
    const message =
      marker.fromProvider && marker.fromModel
        ? `Model switched ${marker.fromProvider}/${marker.fromModel} -> ${to}`
        : `Using ${to}`;
    return { id, type: "notification", level: "info", message };
  }
  if (marker.type === "retryNotice" && "attempt" in marker) {
    return {
      id,
      type: "notification",
      level: "warning",
      message: `ZCode is retrying the model request (attempt ${marker.attempt}: ${marker.reasonCode}).`,
    };
  }
  if (marker.type === "forkNotice" && "parentSessionId" in marker) {
    return {
      id,
      type: "notification",
      level: "info",
      message: "Conversation continued from a parent conversation.",
    };
  }
  if (marker.type === "forkCreated" && "childSessionId" in marker) {
    return {
      id,
      type: "notification",
      level: "info",
      message: "ZCode created a child conversation.",
    };
  }
  if (marker.type === "goalSet" && "objective" in marker) {
    return {
      id,
      type: "notification",
      level: "info",
      message: `Goal: ${marker.objective}`,
    };
  }
  if (marker.type === "goalVerify" && "outcome" in marker) {
    if (marker.outcome === "running") {
      return null;
    }
    const level =
      marker.outcome === "failed"
        ? "error"
        : marker.outcome === "notSatisfied"
          ? "warning"
          : "info";
    return {
      id,
      type: "notification",
      level,
      message: `Goal verification: ${marker.outcome}${marker.detail ? ` - ${marker.detail}` : ""}`,
    };
  }
  if (marker.type === "checkpointRestored" && "checkpointId" in marker) {
    return {
      id,
      type: "notification",
      level: "info",
      message: "ZCode restored a file checkpoint.",
    };
  }
  if (marker.type === "worktreeCreated" && "sha" in marker) {
    return {
      id,
      type: "notification",
      level: "info",
      message: `ZCode created the worktree ${marker.path} at ${marker.sha.slice(0, 12)}.`,
    };
  }
  return null;
}

export function rowToTimelineItem(row: V4Row): ProviderTimelineItem | null {
  const id = `zcode-row-${row.rowId}`;

  if (row.kind === "userInput" && "text" in row) {
    return mapUserInputRow(row, id);
  }

  if (row.kind === "assistantText" && "text" in row) {
    return {
      id,
      type: "assistant_message",
      text: row.text,
    };
  }

  if (row.kind === "reasoning" && "text" in row) {
    return {
      id,
      type: "reasoning",
      text: row.text,
    };
  }

  if (row.kind === "toolCall" && "toolCallId" in row) {
    return mapToolCallRow(row, id);
  }

  if (row.kind === "subagent" && "subagentType" in row) {
    return mapSubagentRow(row, id);
  }

  if (row.kind === "artifact" && "displayName" in row) {
    return mapArtifactRow(row, id);
  }

  if (row.kind === "hookInvocation" && "executions" in row) {
    return mapHookInvocationRow(row, id);
  }

  const compactMarker = extractCompactMarker(row);
  if (compactMarker) {
    if (compactMarker.status === "running") {
      return mapCompactMarker(compactMarker, id, "loading");
    }
    if (compactMarker.status === "success") {
      return mapCompactMarker(compactMarker, id, "completed");
    }
    return null;
  }

  if (row.kind === "timelineMarker" && "marker" in row) {
    return mapNotificationMarker(row.marker, id);
  }

  return null;
}

function isRejectOption(option: { optionId: string; kind?: string }): boolean {
  const kind = option.kind?.toLowerCase() ?? "";
  const id = option.optionId.toLowerCase();
  return (
    kind.includes("reject") || kind.includes("deny") || id.includes("reject") || id.includes("deny")
  );
}

function mapPlanApprovalInteraction(
  interaction: z.infer<typeof pendingInteractionSchema>,
): ProviderPermissionRequest | null {
  const parsed = planApprovalPayloadSchema.safeParse(interaction.payload);
  if (!parsed.success) {
    return null;
  }

  return {
    id: interaction.interactionId,
    name: "ExitPlanMode",
    kind: "plan",
    title: "Plan",
    description: "Review the proposed plan before implementation starts.",
    ...(parsed.data.input ? { input: { plan: parsed.data.input.plan } } : {}),
    actions: [
      { id: "dismiss", label: "Dismiss", behavior: "deny", variant: "danger", intent: "dismiss" },
      {
        id: "implement",
        label: "Implement",
        behavior: "allow",
        variant: "primary",
        intent: "implement",
      },
    ],
    ...(parsed.data.toolCallId ? { metadata: { toolCallId: parsed.data.toolCallId } } : {}),
  };
}

function mapPermissionInteraction(
  interaction: z.infer<typeof pendingInteractionSchema>,
): ProviderPermissionRequest | null {
  const parsed = permissionPayloadSchema.safeParse(interaction.payload);
  if (!parsed.success) {
    return mapPlanApprovalInteraction(interaction);
  }

  const actions: ProviderPermissionAction[] = parsed.data.options.map((option) => {
    const deny = isRejectOption(option);
    return {
      id: option.optionId,
      label: option.label,
      behavior: deny ? "deny" : "allow",
      variant: deny ? "danger" : "primary",
    };
  });

  const input = toJsonRecord(parsed.data.detail);
  return {
    id: interaction.interactionId,
    name: parsed.data.toolName,
    kind: "tool",
    title: parsed.data.summary,
    ...(input ? { input } : {}),
    ...(actions.length > 0 ? { actions } : {}),
    metadata: { toolCallId: parsed.data.toolCallId },
  };
}

function isRunningPhase(phase: V4SessionPhase | null): boolean {
  return phase === "running" || phase === "prewarming";
}

export function createV4SessionProjection(
  paseoSessionId: string,
  replayInitialSnapshot = true,
): V4SessionProjection {
  let isInitialSnapshot = true;
  let logEpoch: string | null = null;
  let seq = 0;
  let revision = 0;
  let phase: V4SessionPhase | null = null;
  let activeTurnId: string | null = null;
  let turnCounter = 0;
  let lastEmittedErrorMessage: string | null = null;
  let config: V4SessionConfig | null = null;

  function applyConfig(next: z.infer<typeof sessionConfigSchema>): void {
    config = {
      mode: next.mode,
      planEnabled: next.planEnabled ?? false,
      planTransitionId: next.planTransition?.toolCallId ?? null,
    };
  }

  const rows = new Map<number, V4Row>();
  const compactionState = new Map<number, "loading" | "completed">();
  const emittedNotifications = new Map<number, string>();
  const pendingPermissions = new Map<string, ProviderPermissionRequest>();
  const readFrame = createV4FrameReader();

  function findPairedToolCall(parentToolCallId: string): V4ToolCallRow | undefined {
    for (const candidate of rows.values()) {
      if (
        candidate.kind === "toolCall" &&
        "toolCallId" in candidate &&
        candidate.toolCallId === parentToolCallId
      ) {
        return candidate;
      }
    }
    return undefined;
  }

  function findPairedSubagent(toolCallId: string): V4SubagentRow | undefined {
    for (const candidate of rows.values()) {
      if (
        candidate.kind === "subagent" &&
        "subagentType" in candidate &&
        candidate.parentToolCallId === toolCallId
      ) {
        return candidate;
      }
    }
    return undefined;
  }

  function projectRow(row: V4Row): ProviderTimelineItem | null {
    const id = `zcode-row-${row.rowId}`;

    if (row.kind === "subagent" && "subagentType" in row) {
      const pairedToolCall = row.parentToolCallId
        ? findPairedToolCall(row.parentToolCallId)
        : undefined;
      return mapSubagentRow(row, id, pairedToolCall);
    }

    if (row.kind === "toolCall" && "toolCallId" in row && isSubagentToolName(row.toolName)) {
      return mapToolCallRow(row, id, findPairedSubagent(row.toolCallId));
    }

    const compactMarker = extractCompactMarker(row);
    if (!compactMarker) {
      const item = rowToTimelineItem(row);
      if (item?.type === "notification") {
        // Paseo appends every notification item it receives, so suppress identical re-upserts.
        const signature = `${item.level}\0${item.message}`;
        if (emittedNotifications.get(row.rowId) === signature) {
          return null;
        }
        emittedNotifications.set(row.rowId, signature);
      }
      return item;
    }

    const prev = compactionState.get(row.rowId);
    if (compactMarker.status === "running") {
      if (prev === "loading") {
        return null;
      }
      compactionState.set(row.rowId, "loading");
      return mapCompactMarker(compactMarker, id, "loading");
    }
    if (compactMarker.status === "success") {
      if (prev === "completed") {
        return null;
      }
      compactionState.set(row.rowId, "completed");
      return mapCompactMarker(compactMarker, id, "completed");
    }
    // Paseo compaction items only have loading/completed, so clear an active spinner on terminal
    // failed/noop/cancelled markers without fabricating completed markers for historical ones.
    if (prev === "loading") {
      compactionState.set(row.rowId, "completed");
      return mapCompactMarker(compactMarker, id, "completed");
    }
    return null;
  }

  function usageEvent({
    contextWindow,
    cumulative,
  }: z.infer<typeof sessionUsageSchema>): ProviderEvent {
    return {
      type: "session.usage",
      sessionId: paseoSessionId,
      usage: {
        inputTokens: cumulative.inputTokens,
        outputTokens: cumulative.outputTokens,
        cachedInputTokens: cumulative.cacheReadTokens,
        ...(contextWindow
          ? {
              contextWindowUsedTokens: contextWindow.usedTokens,
              contextWindowMaxTokens: contextWindow.maxTokens,
            }
          : {}),
      },
    };
  }

  function emitStandaloneError(
    nextControl: z.infer<typeof sessionControlSchema>,
    events: ProviderEvent[],
  ): void {
    if (nextControl.phase !== "error") {
      return;
    }
    const message = nextControl.lastError?.message ?? "ZCode turn failed";
    if (lastEmittedErrorMessage === message) {
      return;
    }
    lastEmittedErrorMessage = message;
    events.push({
      type: "timeline.item",
      sessionId: paseoSessionId,
      item: {
        id: `zcode-error-${seq}`,
        type: "error",
        message,
      },
    });
  }

  function emitPhaseTransition(
    nextControl: z.infer<typeof sessionControlSchema>,
    events: ProviderEvent[],
    allowStandaloneError = true,
  ): void {
    const prevPhase = phase;
    phase = nextControl.phase;
    if (nextControl.phase !== "error") {
      lastEmittedErrorMessage = null;
    }

    if (!isRunningPhase(prevPhase) && isRunningPhase(nextControl.phase)) {
      const header = Array.from(rows.values()).findLast(
        (row) => row.kind === "turnHeader" && "state" in row && row.state === "running",
      );
      activeTurnId =
        header && "sourceCommandId" in header && header.sourceCommandId
          ? header.sourceCommandId
          : `zcode-turn-${++turnCounter}`;
      events.push({
        type: "session.turn",
        sessionId: paseoSessionId,
        turnId: activeTurnId,
        state: "started",
      });
      return;
    }

    if (activeTurnId && !isRunningPhase(nextControl.phase)) {
      const finishedTurnId = activeTurnId;
      activeTurnId = null;
      if (nextControl.phase === "completedSuccess") {
        events.push({
          type: "session.turn",
          sessionId: paseoSessionId,
          turnId: finishedTurnId,
          state: "completed",
        });
      } else if (nextControl.phase === "completedInterrupted") {
        events.push({
          type: "session.turn",
          sessionId: paseoSessionId,
          turnId: finishedTurnId,
          state: "canceled",
        });
      } else if (nextControl.phase === "error") {
        const message = nextControl.lastError?.message ?? "ZCode turn failed";
        // Paseo's AgentManager appends a system error timeline item on turn_failed, so record
        // the message without also emitting a duplicate timeline.item error.
        lastEmittedErrorMessage = message;
        events.push({
          type: "session.turn",
          sessionId: paseoSessionId,
          turnId: finishedTurnId,
          state: "failed",
          error: {
            code: nextControl.lastError?.code,
            message,
          },
        });
      }
      return;
    }

    if (nextControl.phase === "error") {
      if (allowStandaloneError) {
        emitStandaloneError(nextControl, events);
      } else {
        lastEmittedErrorMessage = nextControl.lastError?.message ?? "ZCode turn failed";
      }
    }
  }

  function syncPendingInteractions(
    nextInteractions: readonly z.infer<typeof pendingInteractionSchema>[],
    events: ProviderEvent[],
  ): void {
    const nextIds = new Set<string>();

    for (const interaction of nextInteractions) {
      const mapped = mapPermissionInteraction(interaction);
      if (!mapped) {
        continue;
      }
      nextIds.add(mapped.id);
      if (!pendingPermissions.has(mapped.id)) {
        pendingPermissions.set(mapped.id, mapped);
        events.push({
          type: "session.permission",
          sessionId: paseoSessionId,
          request: mapped,
        });
      }
    }

    for (const existingId of Array.from(pendingPermissions.keys())) {
      if (!nextIds.has(existingId)) {
        pendingPermissions.delete(existingId);
        events.push({
          type: "session.permission_resolved",
          sessionId: paseoSessionId,
          permissionId: existingId,
        });
      }
    }
  }

  function applyLogicalFrame(frame: LogicalConversationFrame): ProviderEvent[] {
    const events: ProviderEvent[] = [];

    if (frame.payload.kind === "snapshot") {
      const snapshot = frame.payload.snapshot;
      logEpoch = snapshot.logEpoch;
      seq = snapshot.seq;
      revision = snapshot.revision;
      rows.clear();
      compactionState.clear();
      emittedNotifications.clear();

      for (const row of snapshot.rows.window) {
        rows.set(row.rowId, row);
      }
      const hadActiveTurn = activeTurnId !== null;
      const prevErrorMessage = lastEmittedErrorMessage;
      const shouldReplay = replayInitialSnapshot || !isInitialSnapshot;
      emitPhaseTransition(snapshot.control, events, false);

      if (shouldReplay) {
        for (const row of snapshot.rows.window) {
          const item = projectRow(row);
          if (item) {
            events.push({ type: "timeline.item", sessionId: paseoSessionId, item });
          }
        }
        if (!hadActiveTurn && snapshot.control.phase === "error") {
          lastEmittedErrorMessage = prevErrorMessage;
          emitStandaloneError(snapshot.control, events);
        }
      }
      isInitialSnapshot = false;

      syncPendingInteractions(snapshot.pendingInteractions, events);
      if (snapshot.config) {
        applyConfig(snapshot.config);
      }
      if (snapshot.usage) {
        events.push(usageEvent(snapshot.usage));
      }
      return events;
    }

    // Drop duplicate or out-of-order delta frames.
    if (frame.toSeq <= seq) {
      return events;
    }
    seq = frame.toSeq;

    for (const delta of frame.payload.deltas) {
      if (delta.op === "row.appended" && "row" in delta) {
        rows.set(delta.row.rowId, delta.row);
        const item = projectRow(delta.row);
        if (item) {
          events.push({ type: "timeline.item", sessionId: paseoSessionId, item });
        }
        continue;
      }

      if (delta.op === "row.upserted" && "row" in delta) {
        rows.set(delta.row.rowId, delta.row);
        const item = projectRow(delta.row);
        if (item) {
          events.push({ type: "timeline.item", sessionId: paseoSessionId, item });
        }
        continue;
      }

      if (delta.op === "row.removed" && "fromRowId" in delta) {
        for (const rowId of Array.from(rows.keys())) {
          if (rowId >= delta.fromRowId) {
            rows.delete(rowId);
            compactionState.delete(rowId);
            emittedNotifications.delete(rowId);
          }
        }
        continue;
      }

      if (delta.op === "row.delta" && "rowId" in delta && "path" in delta && "append" in delta) {
        const existing = rows.get(delta.rowId);
        if (!existing) {
          continue;
        }
        if (
          delta.path === "text" &&
          (existing.kind === "assistantText" || existing.kind === "reasoning") &&
          "text" in existing
        ) {
          const updated: V4Row = { ...existing, text: existing.text + delta.append };
          rows.set(delta.rowId, updated);
          const item = rowToTimelineItem(updated);
          if (item) {
            events.push({ type: "timeline.item", sessionId: paseoSessionId, item });
          }
        } else if (
          delta.path === "inputText" &&
          existing.kind === "toolCall" &&
          "toolCallId" in existing
        ) {
          const updated: V4Row = {
            ...existing,
            inputText: (existing.inputText ?? "") + delta.append,
          };
          rows.set(delta.rowId, updated);
        }
        continue;
      }

      if (delta.op === "state.updated" && "patch" in delta) {
        if (delta.patch.usage) {
          events.push(usageEvent(delta.patch.usage));
        }
        if (delta.patch.revision !== undefined) {
          revision = delta.patch.revision;
        }
        if (delta.patch.config) {
          applyConfig(delta.patch.config);
        }
        if (delta.patch.pendingInteractions !== undefined) {
          syncPendingInteractions(delta.patch.pendingInteractions, events);
        }
        if (delta.patch.control !== undefined) {
          emitPhaseTransition(delta.patch.control, events);
        }
      }
    }

    return events;
  }

  return {
    applyWireFrame(rawFrame) {
      const logical = logicalConversationFrameSchema.safeParse(readFrame(rawFrame));
      if (!logical.success) {
        return [];
      }
      return applyLogicalFrame(logical.data);
    },

    getState() {
      return { logEpoch, seq, revision, phase, activeTurnId, config };
    },

    getPermissionRequest(permissionId) {
      return pendingPermissions.get(permissionId);
    },
  };
}

export interface V4ResolveInteractionPayload {
  interactionId: string;
  answer: {
    optionId?: string;
    freeText?: string;
    action: "accept" | "decline" | "cancel";
    content?: { answer: string };
  };
}

// ZCode reads a plan approval from `content.answer`: "approve" approves, and any other text is
// feedback that sends the plan back for revision.
const PLAN_APPROVAL_APPROVE = "approve";

export function mapPermissionResponseToV4Answer(
  interactionId: string,
  request: ProviderPermissionRequest | undefined,
  response: ProviderPermissionResponse,
): V4ResolveInteractionPayload {
  if (request?.kind === "plan") {
    if (response.behavior === "allow") {
      return {
        interactionId,
        answer: { action: "accept", content: { answer: PLAN_APPROVAL_APPROVE } },
      };
    }
    return {
      interactionId,
      answer: response.message
        ? { action: "accept", content: { answer: response.message } }
        : { action: "decline" },
    };
  }

  const matchingOptionId =
    response.selectedActionId ??
    request?.actions?.find((action) => action.behavior === response.behavior)?.id;

  const freeText = response.behavior === "deny" ? response.message : undefined;
  return {
    interactionId,
    answer: {
      ...(matchingOptionId ? { optionId: matchingOptionId } : {}),
      ...(freeText ? { freeText } : {}),
      action: response.behavior === "allow" ? "accept" : "decline",
    },
  };
}
