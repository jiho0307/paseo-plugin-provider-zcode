import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type {
  V4ArtifactRow,
  V4CompactMarker,
  V4HookInvocationRow,
  V4Row,
  V4TimelineMarker,
  V4UserInputRow,
} from "./rows";
import { mapToolCallRow } from "./tool-calls";

export function mapCompactMarker(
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

/** When ZCode created a row, for the timestamp of the item it is replayed as. */
export function rowTime(row: V4Row): string | undefined {
  if (!("createdAt" in row) || row.createdAt === undefined) {
    return undefined;
  }
  const date = new Date(row.createdAt);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function extractCompactMarker(row: V4Row): V4CompactMarker | null {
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

function mapUserInputRow(
  row: V4UserInputRow,
  id: string,
  isSubsession: boolean,
): ProviderTimelineItem {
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
  // ZCode marks live delegated subagent prompts with origin "mailbox", while cold resume
  // reconstructs them as regular user inputs; surface both as user_message in subsessions.
  if (
    row.origin !== undefined &&
    row.origin !== "realUser" &&
    !(isSubsession && row.origin === "mailbox")
  ) {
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
  const problems: Array<{ hook: V4HookInvocationRow["executions"][number]; outcome: string }> = [];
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

export function rowToTimelineItem(
  row: V4Row,
  options?: { isSubsession?: boolean },
): ProviderTimelineItem | null {
  const id = `zcode-row-${row.rowId}`;

  if (row.kind === "userInput" && "text" in row) {
    return mapUserInputRow(row, id, options?.isSubsession ?? false);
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

  // ZCode starts a model-only turn when background work reports back (a finished command or
  // agent, a stall reminder, workflow progress) and titles it; without a marker the model's
  // reply looks unprompted.
  if (row.kind === "turnHeader" && "state" in row) {
    if (row.origin !== "backgroundResult" || !row.originMeta) {
      return null;
    }
    return {
      id,
      type: "tool_call",
      callId: `zcode-background-result-${row.rowId}`,
      name: "background_result",
      status: "completed",
      error: null,
      detail: { type: "plain_text", label: row.originMeta.title, icon: "wrench" },
      metadata: {
        backgroundSource: row.originMeta.backgroundSource,
        workId: row.originMeta.workId,
      },
    };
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
