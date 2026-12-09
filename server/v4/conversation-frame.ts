import { z } from "zod";
import { conversationRowSchema } from "./rows";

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

export const sessionControlSchema = z.object({
  phase: sessionPhaseSchema,
  lastError: sessionErrorSchema.nullable().optional(),
  activeWorks: z.array(z.object({ kind: z.string() })).default([]),
});

export const sessionConfigSchema = z.object({
  mode: z.string(),
  planEnabled: z.boolean().optional(),
  planTransition: z.object({ toolCallId: z.string() }).optional(),
  // ZCode names the model a session runs with in the first frame of it, and empty strings until
  // one is chosen.
  model: z.string().optional(),
  thought: z.string().optional(),
});

export const pendingInteractionSchema = z.object({
  interactionId: z.string(),
  kind: z.string(),
  payload: z.unknown(),
});

/** The prompt of the last model reply. `inputTokens` includes cache reads and writes. */
export const contextWindowCacheSchema = z.object({
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number().optional(),
});

export const sessionUsageSchema = z.object({
  contextWindow: z
    .object({
      usedTokens: z.number(),
      maxTokens: z.number(),
      cache: contextWindowCacheSchema.optional(),
    })
    .nullable(),
  cumulative: z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number().optional(),
  }),
});

export const subagentSummarySchema = z.object({
  childSessionId: z.string().min(1),
  toolCallId: z.string().min(1).optional(),
  subagentType: z.string().optional(),
  title: z.string().optional(),
  summary: z.string().optional(),
  status: z.string().optional(),
});

export const subagentProjectionStateSchema = z.object({
  revision: z.number().optional(),
  childSessionIds: z.array(z.string()).optional(),
  running: z.array(subagentSummarySchema).default([]),
  ended: z.array(subagentSummarySchema).default([]),
});

const goalStateSchema = z.object({
  objective: z.string(),
  status: z.enum(["active", "paused", "verifying", "verified", "notSatisfied", "failed"]),
});
export type V4GoalState = z.infer<typeof goalStateSchema>;

const backgroundWorkSchema = z.object({
  workId: z.string(),
  kind: z.enum(["bash", "subagent", "workflow"]),
  title: z.string(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  cancellable: z.boolean().optional(),
  childSessionId: z.string().optional(),
  status: z.enum(["running", "resultPending", "failed", "cancelled"]),
  // A background subagent whose turn ended while its own background work runs: still running.
  parked: z.boolean().optional(),
});

export type V4BackgroundWork = z.infer<typeof backgroundWorkSchema>;

export const queueStateSchema = z.object({
  items: z.array(z.object({ queueItemId: z.string(), dispatch: z.object({ state: z.string() }) })),
  autoDrain: z.boolean().optional(),
  pauseReason: z.string().optional(),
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
  goal: goalStateSchema.nullable().optional(),
  backgroundWorks: z.array(backgroundWorkSchema).optional(),
  queue: queueStateSchema.optional(),
  pendingCommands: z.array(z.unknown()).optional(),
  pendingInteractions: z.array(pendingInteractionSchema).default([]),
  subagents: subagentProjectionStateSchema.optional(),
  rows: z.object({
    window: z.array(conversationRowSchema),
  }),
});

const statePatchSchema = z.object({
  revision: z.number().optional(),
  control: sessionControlSchema.optional(),
  usage: sessionUsageSchema.optional(),
  config: sessionConfigSchema.optional(),
  goal: goalStateSchema.nullable().optional(),
  backgroundWorks: z.array(backgroundWorkSchema).optional(),
  queue: queueStateSchema.optional(),
  pendingCommands: z.array(z.unknown()).optional(),
  pendingInteractions: z.array(pendingInteractionSchema).optional(),
  subagents: subagentProjectionStateSchema.optional(),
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

export const logicalConversationFrameSchema = z.object({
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
export type LogicalConversationFrame = z.infer<typeof logicalConversationFrameSchema>;
