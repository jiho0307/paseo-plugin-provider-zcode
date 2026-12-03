import type { z } from "zod";
import type { subagentSummarySchema } from "./conversation-frame";
import { toJsonRecord } from "./json-value";
import type { V4SubagentRow, V4ToolCallRow } from "./rows";
import { extractSubagentDescription } from "./tool-calls";

export type V4SubagentStatus = "running" | "completed" | "failed" | "canceled";

export interface V4SubagentDescriptor {
  childSessionId: string;
  toolCallId?: string;
  title?: string;
  description?: string;
  status: V4SubagentStatus;
}

function normalizeLabel(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function mapSubagentStatus(
  status: string | undefined,
  fallback: V4SubagentStatus,
): V4SubagentStatus {
  if (status === "success" || status === "completed") {
    return "completed";
  }
  if (status === "failed") {
    return "failed";
  }
  if (status === "cancelled" || status === "canceled") {
    return "canceled";
  }
  if (status === "running" || status === "waiting" || status === "blocked") {
    return "running";
  }
  return fallback;
}

function buildTitleAndDescription(
  subagentType: string | undefined,
  candidateDescription: string | undefined,
): { title?: string; description?: string } {
  const typeLabel = normalizeLabel(subagentType);
  const descLabel = normalizeLabel(candidateDescription);
  const title = typeLabel ?? descLabel;
  const description = descLabel && descLabel !== title ? descLabel : undefined;
  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
}

export function descriptorFromSubagentSummary(
  summary: z.infer<typeof subagentSummarySchema>,
  fallbackStatus: V4SubagentStatus,
): V4SubagentDescriptor {
  return {
    childSessionId: summary.childSessionId,
    ...(summary.toolCallId ? { toolCallId: summary.toolCallId } : {}),
    ...buildTitleAndDescription(summary.subagentType, summary.title),
    status: mapSubagentStatus(summary.status, fallbackStatus),
  };
}

export function descriptorFromSubagentRow(
  row: V4SubagentRow,
  pairedToolCall?: V4ToolCallRow,
): V4SubagentDescriptor | null {
  if (!row.childSessionId) {
    return null;
  }
  const inputRecord = pairedToolCall ? toJsonRecord(pairedToolCall.input) : undefined;
  const candidateDescription = extractSubagentDescription(inputRecord) ?? row.summaryText;
  return {
    childSessionId: row.childSessionId,
    ...(row.parentToolCallId ? { toolCallId: row.parentToolCallId } : {}),
    ...buildTitleAndDescription(row.subagentType, candidateDescription),
    status: mapSubagentStatus(row.status, "running"),
  };
}

export function mergeSubagentDescriptor(
  existing: V4SubagentDescriptor | undefined,
  incoming: V4SubagentDescriptor,
): V4SubagentDescriptor {
  const toolCallId = incoming.toolCallId ?? existing?.toolCallId;
  const title = incoming.title ?? existing?.title;
  const rawDescription = incoming.description ?? existing?.description;
  const description = rawDescription && rawDescription !== title ? rawDescription : undefined;
  return {
    childSessionId: incoming.childSessionId,
    ...(toolCallId ? { toolCallId } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    status: incoming.status,
  };
}
