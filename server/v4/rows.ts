import { z } from "zod";

const userInputSourceSchema = z.union([
  z.object({ kind: z.literal("session"), sessionId: z.string() }),
  z.object({ kind: z.literal("extension"), pluginId: z.string() }),
  z.object({ kind: z.string() }),
]);

const userInputRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("userInput"),
  createdAt: z.number().optional(),
  text: z.string(),
  origin: z.string().optional(),
  source: userInputSourceSchema.optional(),
  sourceCommandId: z.string().optional(),
});

const turnHeaderRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("turnHeader"),
  createdAt: z.number().optional(),
  origin: z.string().optional(),
  originMeta: z
    .object({ backgroundSource: z.string(), workId: z.string(), title: z.string() })
    .optional(),
  state: z.string(),
  sourceCommandId: z.string().optional(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  activeMs: z.number().nonnegative().optional(),
  // ZCode's union of the turn's tool runs, which outlives the tool rows leaving the window.
  toolDurationMs: z.number().nonnegative().optional(),
  historyRoundCount: z.number().int().nonnegative().optional(),
  fileChanges: z
    .object({ additions: z.number(), deletions: z.number(), files: z.number() })
    .optional(),
});

const assistantTextRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("assistantText"),
  createdAt: z.number().optional(),
  text: z.string(),
  state: z.enum(["streaming", "complete", "interrupted", "failed"]).optional(),
});

const reasoningRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("reasoning"),
  createdAt: z.number().optional(),
  text: z.string(),
  state: z.enum(["streaming", "complete", "interrupted"]).optional(),
});

const toolCallRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("toolCall"),
  createdAt: z.number().optional(),
  toolCallId: z.string(),
  toolName: z.string(),
  status: z.enum(["inputStreaming", "pendingApproval", "running", "success", "error", "cancelled"]),
  inputText: z.string().optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  approvalInteractionId: z.string().optional(),
  display: z
    .object({
      kind: z.literal("mcp_tool"),
      serverName: z.string().min(1),
      toolName: z.string().min(1),
    })
    .optional()
    .catch(undefined),
  backgrounded: z.literal(true).optional(),
  workId: z.string().optional(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
});

const subagentRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("subagent"),
  createdAt: z.number().optional(),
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
  createdAt: z.number().optional(),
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
  createdAt: z.number().optional(),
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
export type V4CompactMarker = z.infer<typeof compactMarkerSchema>;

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
export type V4TimelineMarker = z.infer<typeof timelineMarkerPayloadSchema>;

const timelineMarkerRowSchema = z.object({
  rowId: z.number(),
  kind: z.literal("timelineMarker"),
  createdAt: z.number().optional(),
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
export type V4Row = z.infer<typeof conversationRowSchema>;
export type V4UserInputRow = z.infer<typeof userInputRowSchema>;
export type V4TurnHeaderRow = z.infer<typeof turnHeaderRowSchema>;
export type V4ToolCallRow = z.infer<typeof toolCallRowSchema>;
export type V4ArtifactRow = z.infer<typeof artifactRowSchema>;
export type V4SubagentRow = z.infer<typeof subagentRowSchema>;
export type V4HookInvocationRow = z.infer<typeof hookInvocationRowSchema>;
