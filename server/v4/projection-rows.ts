import { isDeepStrictEqual } from "node:util";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { V4Row, V4SubagentRow, V4ToolCallRow, V4TurnHeaderRow } from "./rows";
import { extractCompactMarker, mapCompactMarker, rowToTimelineItem } from "./timeline";
import { isSubagentToolName, mapSubagentRow, mapToolCallRow } from "./tool-calls";

export function isTurnHeader(row: V4Row | undefined): row is V4TurnHeaderRow {
  return row?.kind === "turnHeader" && "state" in row;
}

export function createProjectionRows(isSubsession: boolean) {
  const rows = new Map<number, V4Row>();
  const compactionState = new Map<number, "loading" | "completed">();
  const emittedNotifications = new Map<number, string>();
  const emittedBackgroundResults = new Set<number>();
  const subagentCalls = new Map<
    string,
    { turnId: string | null; rowId: number; item: ProviderTimelineItem }
  >();

  function replace(window: readonly V4Row[], epochChanged: boolean): ReadonlyMap<number, V4Row> {
    const previousRows = new Map(rows);
    if (epochChanged) {
      emittedBackgroundResults.clear();
      subagentCalls.clear();
    }
    rows.clear();
    for (const row of window) {
      rows.set(row.rowId, row);
    }
    // Rows that left the window take their emission state along. The rest keeps theirs, so a
    // row the snapshot carries unchanged is neither emitted again nor forgotten.
    for (const rowId of compactionState.keys()) {
      if (!rows.has(rowId)) {
        compactionState.delete(rowId);
      }
    }
    for (const rowId of emittedNotifications.keys()) {
      if (!rows.has(rowId)) {
        emittedNotifications.delete(rowId);
      }
    }
    for (const rowId of emittedBackgroundResults) {
      if (!rows.has(rowId)) emittedBackgroundResults.delete(rowId);
    }
    return previousRows;
  }

  function removeFrom(fromRowId: number): void {
    for (const [callId, call] of subagentCalls) {
      if (call.rowId >= fromRowId) subagentCalls.delete(callId);
    }
    for (const rowId of rows.keys()) {
      if (rowId >= fromRowId) {
        rows.delete(rowId);
        compactionState.delete(rowId);
        emittedNotifications.delete(rowId);
        emittedBackgroundResults.delete(rowId);
      }
    }
  }

  function append(
    rowId: number,
    path: string,
    text: string,
    turnId: string | null,
  ): ProviderTimelineItem | null {
    const existing = rows.get(rowId);
    if (!existing) {
      return null;
    }
    if (
      path === "text" &&
      (existing.kind === "assistantText" || existing.kind === "reasoning") &&
      "text" in existing
    ) {
      const updated: V4Row = { ...existing, text: existing.text + text };
      rows.set(rowId, updated);
      return rowToTimelineItem(updated);
    } else if (path === "inputText" && existing.kind === "toolCall" && "toolCallId" in existing) {
      const updated: V4Row = {
        ...existing,
        inputText: (existing.inputText ?? "") + text,
      };
      rows.set(rowId, updated);
    } else if (
      path === "summaryText" &&
      existing.kind === "subagent" &&
      "subagentType" in existing
    ) {
      const updated: V4Row = { ...existing, summaryText: existing.summaryText + text };
      rows.set(rowId, updated);
      return projectSubagentCall(updated, turnId);
    }
    return null;
  }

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

  function projectBackgroundResult(row: V4TurnHeaderRow): ProviderTimelineItem | null {
    if (emittedBackgroundResults.has(row.rowId)) return null;
    const item = rowToTimelineItem(row);
    if (item) emittedBackgroundResults.add(row.rowId);
    return item;
  }

  function projectSubagentCall(row: V4SubagentRow | V4ToolCallRow, turnId: string | null) {
    const tool =
      row.kind === "toolCall"
        ? row
        : row.parentToolCallId
          ? findPairedToolCall(row.parentToolCallId)
          : undefined;
    const item =
      tool && isSubagentToolName(tool.toolName)
        ? mapToolCallRow(
            tool,
            `zcode-row-${tool.rowId}`,
            row.kind === "subagent" ? row : findPairedSubagent(tool.toolCallId),
          )
        : row.kind === "subagent"
          ? mapSubagentRow(row, `zcode-row-${row.rowId}`)
          : null;
    if (item?.type !== "tool_call") return null;

    const previous = subagentCalls.get(item.callId);
    // Paseo associates tool updates with the current turn and cannot update an earlier card.
    if (previous && (previous.turnId !== turnId || isDeepStrictEqual(previous.item, item)))
      return null;
    subagentCalls.set(item.callId, { turnId, rowId: tool?.rowId ?? row.rowId, item });
    return item;
  }

  function projectRow(row: V4Row, turnId: string | null = null): ProviderTimelineItem | null {
    // ZCode appends the header before it reports the running phase. Paseo needs
    // the turn-start event first so it can attach the result card to that turn.
    if (isTurnHeader(row)) return null;
    const id = `zcode-row-${row.rowId}`;

    if (
      (row.kind === "subagent" && "subagentType" in row) ||
      (row.kind === "toolCall" && "toolCallId" in row && isSubagentToolName(row.toolName))
    ) {
      return projectSubagentCall(row, turnId);
    }

    const compactMarker = extractCompactMarker(row);
    if (!compactMarker) {
      const item = rowToTimelineItem(row, { isSubsession });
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

  const view: ReadonlyMap<number, V4Row> = rows;
  return {
    rows: view,
    replace,
    removeFrom,
    append,
    findPairedToolCall,
    projectRow,
    projectSubagentCall,
    projectBackgroundResult,
    set(row: V4Row) {
      rows.set(row.rowId, row);
    },
    skipBackgroundResult(rowId: number) {
      emittedBackgroundResults.add(rowId);
    },
  };
}
