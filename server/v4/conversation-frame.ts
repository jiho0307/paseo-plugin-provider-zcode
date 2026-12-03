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
});

export const sessionConfigSchema = z.object({
  mode: z.string(),
  planEnabled: z.boolean().optional(),
  planTransition: z.object({ toolCallId: z.string() }).optional(),
});

export const pendingInteractionSchema = z.object({
  interactionId: z.string(),
  kind: z.string(),
  payload: z.unknown(),
});

export const sessionUsageSchema = z.object({
  contextWindow: z.object({ usedTokens: z.number(), maxTokens: z.number() }).nullable(),
  cumulative: z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number().optional(),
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
