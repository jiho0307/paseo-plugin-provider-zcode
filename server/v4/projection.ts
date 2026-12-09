import { isDeepStrictEqual } from "node:util";
import type {
  McpToolIdentity,
  ProviderEvent,
  ProviderPermissionRequest,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import type { z } from "zod";
import {
  logicalConversationFrameSchema,
  type LogicalConversationFrame,
  type V4SessionPhase,
  type V4GoalState,
  type V4BackgroundWork,
  type pendingInteractionSchema,
  type queueStateSchema,
  type sessionConfigSchema,
  type sessionControlSchema,
  type sessionUsageSchema,
  type subagentProjectionStateSchema,
} from "./conversation-frame";
import {
  createV4FrameReader,
  formatFrameIssues,
  ZCodeFrameError,
  ZCodeFrameGapError,
  type V4FrameReadResult,
} from "./frame";
import {
  sessionMetrics,
  turnMetrics,
  usageDelta,
  type MetricTokens,
  type ReplyCacheUsage,
  type RuntimeUsage,
  type TimeInterval,
} from "./metrics";
import { mapPermissionInteraction } from "./permissions";
import { createProjectionRows, isTurnHeader } from "./projection-rows";
import type { V4Row, V4TurnHeaderRow } from "./rows";
import { rowTime } from "./timeline";
import {
  descriptorFromSubagentRow,
  descriptorFromSubagentSummary,
  mergeSubagentDescriptor,
  type V4SubagentDescriptor,
} from "./subagents";
import { mcpToolOf } from "./tool-calls";

export interface V4SessionProjectionState {
  logEpoch: string | null;
  seq: number;
  revision: number;
  phase: V4SessionPhase | null;
  activeTurnId: string | null;
  lastErrorMessage: string | null;
  config: V4SessionConfig | null;
  goal: V4GoalState | null;
  // ZCode keeps running this work without a subscriber, so releasing the runtime would orphan it.
  hasPendingWork: boolean;
  hasInterruptedQueue: boolean;
  backgroundQueueTurnId: string | null;
  /** The queue item ZCode promotes next on its own, once nothing holds the queue back. */
  queueHeadId: string | null;
  /**
   * The queue head of an idle session whose goal is paused, as a stop leaves it. ZCode drains its
   * queue only while no goal is set or once it completes, so this item waits for good.
   */
  goalHeldQueueItemId: string | null;
}

export interface V4SessionConfig {
  mode: string;
  planEnabled: boolean;
  /** Changes when a ZCode tool (EnterPlanMode, ExitPlanMode) toggles plan mode. */
  planTransitionId: string | null;
}

/** A wire frame of the subscription after it passed assembly and the logical frame schema. */
export type V4ProjectionFrame =
  | (Extract<V4FrameReadResult, { status: "frame" }> & {
      frame: LogicalConversationFrame;
    })
  | { status: "pending" };

export interface V4SessionProjection {
  /**
   * Reads one wire frame. Throws `ZCodeFrameError` when the frame is corrupt, and returns
   * `pending` while its fragments are still arriving.
   */
  readWireFrame(rawFrame: unknown): V4ProjectionFrame;
  /**
   * Applies a frame that `readWireFrame` returned. Throws `ZCodeFrameGapError` when deltas
   * do not continue the applied state; the frame is not applied then.
   */
  applyLogicalFrame(read: Extract<V4ProjectionFrame, { status: "frame" }>): ProviderEvent[];
  /** `readWireFrame` followed by `applyLogicalFrame`, for callers that apply frames in order. */
  applyWireFrame(rawFrame: unknown): ProviderEvent[];
  getState(): V4SessionProjectionState;
  getRunningBackgroundWork(): readonly V4BackgroundWork[];
  getSubagents(): V4SubagentDescriptor[];
  getPermissionRequest(permissionId: string): ProviderPermissionRequest | undefined;
  getPermissionRequests(): ProviderPermissionRequest[];
  getMcpPermissionTool(request: ProviderPermissionRequest): McpToolIdentity | undefined;
  /**
   * The tool calls of the open turn that have not ended, as canceled. They are sent when the
   * process that ran them ended. Paseo merges an item into a card only within the turn the card
   * is shown in, so a call of an earlier turn, such as one moved to the background, is left as
   * it is. ZCode shows a call cut off this way as canceled once it opens the session again.
   */
  endOpenToolCalls(): ToolCallItem[];
}

type ToolCallItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;

function isRunningPhase(phase: V4SessionPhase | null): boolean {
  return phase === "running" || phase === "prewarming";
}

function elapsedMs(header: V4TurnHeaderRow): number | null {
  const { startedAt, endedAt } = header;
  return startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt
    ? endedAt - startedAt
    : null;
}

export function createV4SessionProjection(
  paseoSessionId: string,
  replayInitialSnapshot = true,
  reportSessionMetrics = false,
  isSubsession = false,
  rowProjection = createProjectionRows(isSubsession),
): V4SessionProjection {
  let isInitialSnapshot = true;
  let hasAppliedSnapshot = false;
  let logEpoch: string | null = null;
  let seq = 0;
  let revision = 0;
  let phase: V4SessionPhase | null = null;
  let activeTurnId: string | null = null;
  let activeTurnHeaderId: number | undefined;
  let backgroundTurnId: string | null = null;
  let turnCounter = 0;
  let lastErrorMessage: string | null = null;
  let lastEmittedErrorMessage: string | null = null;
  let config: V4SessionConfig | null = null;
  let goal: V4GoalState | null = null;
  let activeWorkCount = 0;
  let runningBackgroundWork: readonly V4BackgroundWork[] = [];
  let queue: z.infer<typeof queueStateSchema> | undefined;
  let pendingCommandCount = 0;
  // ZCode's totals for its current process; null until it reports them.
  let runtime: RuntimeUsage | null = null;
  // What the active turn started from; null for a turn that was already running when subscribed.
  let turnStartUsage: RuntimeUsage | null = null;
  // The prompt of the last model reply; null when ZCode reports none, as after a compaction.
  let lastReplyCache: ReplyCacheUsage | null = null;

  function applyConfig(next: z.infer<typeof sessionConfigSchema>): void {
    config = {
      mode: next.mode,
      planEnabled: next.planEnabled ?? false,
      planTransitionId: next.planTransition?.toolCallId ?? null,
    };
  }

  const { rows } = rowProjection;
  const pendingPermissions = new Map<string, ProviderPermissionRequest>();
  const subagents = new Map<string, V4SubagentDescriptor>();
  const ignoredHistoricalSubagentIds = new Set<string>();
  const readFrame = createV4FrameReader();

  function recordSubagent(descriptor: V4SubagentDescriptor, skipEnded: boolean): void {
    const id = descriptor.childSessionId;
    if (skipEnded) {
      if (descriptor.status !== "running") {
        if (!subagents.has(id)) {
          ignoredHistoricalSubagentIds.add(id);
        }
        return;
      }
      ignoredHistoricalSubagentIds.delete(id);
    } else if (ignoredHistoricalSubagentIds.has(id)) {
      if (descriptor.status !== "running") {
        return;
      }
      ignoredHistoricalSubagentIds.delete(id);
    }
    subagents.set(id, mergeSubagentDescriptor(subagents.get(id), descriptor));
  }

  function recordSubagentRow(row: V4Row, skipEnded: boolean): void {
    if (row.kind !== "subagent" || !("subagentType" in row)) {
      return;
    }
    const pairedToolCall = row.parentToolCallId
      ? rowProjection.findPairedToolCall(row.parentToolCallId)
      : undefined;
    const descriptor = descriptorFromSubagentRow(row, pairedToolCall);
    if (descriptor) {
      recordSubagent(descriptor, skipEnded);
    }
  }

  function recordSubagentState(
    state: z.infer<typeof subagentProjectionStateSchema>,
    skipEnded: boolean,
  ): void {
    for (const summary of state.ended) {
      recordSubagent(descriptorFromSubagentSummary(summary, "completed"), skipEnded);
    }
    for (const summary of state.running) {
      recordSubagent(descriptorFromSubagentSummary(summary, "running"), skipEnded);
    }
  }

  function emitUsage(
    { contextWindow, cumulative }: z.infer<typeof sessionUsageSchema>,
    events: ProviderEvent[],
  ): void {
    runtime = cumulative;
    lastReplyCache = contextWindow?.cache ?? null;
    events.push({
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
    });
    if (reportSessionMetrics) {
      events.push({
        type: "session.metrics",
        sessionId: paseoSessionId,
        metrics: sessionMetrics(runtime, lastReplyCache),
      });
    }
  }

  /**
   * Whether a control moves the session into a running phase, judged against the
   * phase before it.
   */
  function opensTurn(nextControl: z.infer<typeof sessionControlSchema>): boolean {
    return !isRunningPhase(phase) && isRunningPhase(nextControl.phase);
  }

  /**
   * Records what the turn starts from. It has to run before the usage of the same
   * patch is applied, or the turn's own tokens would be left out of its count.
   */
  function beginTurn(nextControl: z.infer<typeof sessionControlSchema>): void {
    if (opensTurn(nextControl)) {
      turnStartUsage = runtime;
    }
  }

  /**
   * The tokens of the turn that finished. Its prompt is the change in ZCode's
   * totals; ZCode reports its output on the header.
   */
  function finishedTurnTokens(header: V4TurnHeaderRow): MetricTokens | null {
    if (!turnStartUsage || !runtime || header.outputTokens === undefined) {
      return null;
    }
    const prompt = usageDelta(turnStartUsage, runtime);
    return {
      input: prompt.input,
      output: header.outputTokens,
      cacheRead: prompt.cacheRead,
      cacheWrite: prompt.cacheWrite,
    };
  }

  /**
   * When the turn's tool calls ran. ZCode numbers rows in arrival order, so the calls between
   * the header and the next one belong to this turn; a call records its end only once it finished.
   */
  function turnToolRuns(headerRowId: number): TimeInterval[] {
    const runs: TimeInterval[] = [];
    let nextHeaderRowId = Infinity;
    for (const row of rows.values()) {
      if (isTurnHeader(row) && row.rowId > headerRowId) {
        nextHeaderRowId = Math.min(nextHeaderRowId, row.rowId);
      }
    }
    for (const row of rows.values()) {
      if (
        row.kind !== "toolCall" ||
        !("toolCallId" in row) ||
        row.rowId <= headerRowId ||
        row.rowId > nextHeaderRowId
      ) {
        continue;
      }
      if (row.startedAt !== undefined && row.endedAt !== undefined) {
        runs.push([row.startedAt, row.endedAt]);
      }
    }
    return runs;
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
    const openingTurn = opensTurn(nextControl);
    phase = nextControl.phase;
    lastErrorMessage =
      nextControl.phase === "error"
        ? (nextControl.lastError?.message ?? "ZCode turn failed")
        : null;
    if (nextControl.phase !== "error") {
      lastEmittedErrorMessage = null;
    }

    if (openingTurn) {
      const header = Array.from(rows.values()).findLast(
        (row) => row.kind === "turnHeader" && "state" in row && row.state === "running",
      );
      activeTurnHeaderId = header?.rowId;
      activeTurnId =
        header && "sourceCommandId" in header && header.sourceCommandId
          ? header.sourceCommandId
          : `zcode-turn-${++turnCounter}`;
      backgroundTurnId =
        isTurnHeader(header) && header.origin === "backgroundResult" ? activeTurnId : null;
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
      const header = activeTurnHeaderId === undefined ? undefined : rows.get(activeTurnHeaderId);
      activeTurnHeaderId = undefined;
      if (nextControl.phase === "completedSuccess") {
        const finished =
          isTurnHeader(header) && header.state === "completedSuccess" ? header : undefined;
        // A turn without its completed header, or without the totals it started from, says
        // nothing about its tokens, so a partial count is never shown.
        const metrics = finished
          ? turnMetrics({
              tokens: finishedTurnTokens(finished),
              elapsedMs: elapsedMs(finished),
              activeMs: finished.activeMs ?? null,
              steps: finished.historyRoundCount ?? null,
              toolRuns: turnToolRuns(finished.rowId),
              toolMs: finished.toolDurationMs ?? null,
              fileChanges: finished.fileChanges ?? null,
            })
          : [];
        events.push({
          type: "session.turn",
          sessionId: paseoSessionId,
          turnId: finishedTurnId,
          state: "completed",
          ...(metrics.length > 0 ? { metrics } : {}),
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

  function applyFrame(frame: LogicalConversationFrame): ProviderEvent[] {
    const events: ProviderEvent[] = [];

    if (frame.payload.kind === "snapshot") {
      const snapshot = frame.payload.snapshot;
      const previousHeader =
        activeTurnHeaderId === undefined ? undefined : rows.get(activeTurnHeaderId);
      const snapshotHeader = snapshot.rows.window.find((row) => row.rowId === activeTurnHeaderId);
      const epochChanged = snapshot.logEpoch !== logEpoch;
      const sameTurn =
        !epochChanged &&
        isTurnHeader(previousHeader) &&
        isTurnHeader(snapshotHeader) &&
        snapshotHeader.startedAt === previousHeader.startedAt &&
        snapshotHeader.sourceCommandId === previousHeader.sourceCommandId &&
        snapshotHeader.state ===
          (isRunningPhase(snapshot.control.phase) ? "running" : "completedSuccess");
      // A resync can carry the final totals and the turn completion together.
      runtime = sameTurn ? (snapshot.usage?.cumulative ?? null) : null;
      if (!sameTurn) {
        turnStartUsage = null;
      }
      if (epochChanged) {
        backgroundTurnId = null;
      }
      logEpoch = snapshot.logEpoch;
      seq = snapshot.seq;
      revision = snapshot.revision;
      goal = snapshot.goal ?? null;
      activeWorkCount = snapshot.control.activeWorks.length;
      runningBackgroundWork = runningWorks(snapshot.backgroundWorks ?? []);
      queue = snapshot.queue;
      pendingCommandCount = snapshot.pendingCommands?.length ?? 0;
      const previousRows = rowProjection.replace(snapshot.rows.window, epochChanged);
      hasAppliedSnapshot = true;

      const hadActiveTurn = activeTurnId !== null;
      const prevErrorMessage = lastEmittedErrorMessage;
      const shouldReplay = replayInitialSnapshot || !isInitialSnapshot;
      const { window } = snapshot.rows;
      // A gap can end the active turn, or end it and start the next; the running header then
      // differs from the one the turn opened with.
      const nextHeader = isRunningPhase(snapshot.control.phase)
        ? window.findLast((row) => isTurnHeader(row) && row.state === "running")
        : undefined;
      const turnSwitched =
        activeTurnHeaderId !== undefined &&
        nextHeader !== undefined &&
        nextHeader.rowId !== activeTurnHeaderId;
      const turnEnds = hadActiveTurn && (!isRunningPhase(snapshot.control.phase) || turnSwitched);
      // The rows of an ending turn go out before it ends, as Paseo keeps a turn's items in it.
      const endedTurnRows = !turnEnds
        ? 0
        : turnSwitched
          ? window.findIndex((row) => row === nextHeader)
          : window.length;
      const skipEndedSubagents = !shouldReplay;
      for (const row of snapshot.rows.window) {
        recordSubagentRow(row, skipEndedSubagents);
        if (!shouldReplay && isTurnHeader(row) && row.origin === "backgroundResult") {
          rowProjection.skipBackgroundResult(row.rowId);
        }
      }
      if (snapshot.subagents) {
        recordSubagentState(snapshot.subagents, skipEndedSubagents);
      }
      function replay(replayed: readonly V4Row[]): void {
        for (const row of replayed) {
          // Paseo merges timeline items only within a turn, so a row it already has as it
          // is must not be sent again.
          if (!isTurnHeader(row) && isDeepStrictEqual(previousRows.get(row.rowId), row)) {
            continue;
          }
          const item = isTurnHeader(row)
            ? rowProjection.projectBackgroundResult(row)
            : rowProjection.projectRow(row, activeTurnId);
          if (item) {
            // Without a time Paseo shows a replayed message at the time it was replayed. Only the
            // first snapshot is history Paseo may not have; a later one resends rows it has.
            const timestamp = isInitialSnapshot ? rowTime(row) : undefined;
            events.push({
              type: "timeline.item",
              sessionId: paseoSessionId,
              item,
              ...(timestamp ? { timestamp } : {}),
            });
          }
        }
      }
      if (shouldReplay) {
        replay(window.slice(0, endedTurnRows));
      }
      if (turnSwitched) {
        const ended = activeTurnHeaderId === undefined ? undefined : rows.get(activeTurnHeaderId);
        emitPhaseTransition(
          { activeWorks: [], phase: endedPhase(isTurnHeader(ended) ? ended.state : null) },
          events,
          false,
        );
      }
      emitPhaseTransition(snapshot.control, events, false);

      if (shouldReplay) {
        replay(window.slice(endedTurnRows));
        if (!hadActiveTurn && snapshot.control.phase === "error") {
          lastEmittedErrorMessage = prevErrorMessage;
          emitStandaloneError(snapshot.control, events);
        }
      }
      const wasInitialSnapshot = isInitialSnapshot;
      isInitialSnapshot = false;

      syncPendingInteractions(snapshot.pendingInteractions, events);
      if (snapshot.config) {
        applyConfig(snapshot.config);
      }
      if (snapshot.usage) {
        emitUsage(snapshot.usage, events);
      } else {
        const hadMetrics = lastReplyCache !== null;
        runtime = null;
        lastReplyCache = null;
        if (!wasInitialSnapshot && reportSessionMetrics && hadMetrics) {
          events.push({ type: "session.metrics", sessionId: paseoSessionId, metrics: [] });
        }
      }
      return events;
    }

    seq = frame.toSeq;
    for (const delta of frame.payload.deltas) {
      if ((delta.op === "row.appended" || delta.op === "row.upserted") && "row" in delta) {
        rowProjection.set(delta.row);
        recordSubagentRow(delta.row, false);
        const item = rowProjection.projectRow(delta.row, activeTurnId);
        if (item) {
          events.push({ type: "timeline.item", sessionId: paseoSessionId, item });
        }
        continue;
      }

      if (delta.op === "row.removed" && "fromRowId" in delta) {
        rowProjection.removeFrom(delta.fromRowId);
        continue;
      }

      if (delta.op === "row.delta" && "rowId" in delta && "path" in delta && "append" in delta) {
        const item = rowProjection.append(delta.rowId, delta.path, delta.append, activeTurnId);
        if (item) {
          events.push({ type: "timeline.item", sessionId: paseoSessionId, item });
        }
        continue;
      }

      if (delta.op === "state.updated" && "patch" in delta) {
        if (delta.patch.control !== undefined) {
          beginTurn(delta.patch.control);
        }
        if (delta.patch.usage) {
          emitUsage(delta.patch.usage, events);
        }
        if (delta.patch.revision !== undefined) {
          revision = delta.patch.revision;
        }
        if (delta.patch.goal !== undefined) {
          goal = delta.patch.goal;
        }
        if (delta.patch.control !== undefined) {
          activeWorkCount = delta.patch.control.activeWorks.length;
        }
        if (delta.patch.backgroundWorks !== undefined) {
          runningBackgroundWork = runningWorks(delta.patch.backgroundWorks);
        }
        if (delta.patch.queue !== undefined) {
          queue = delta.patch.queue;
        }
        if (delta.patch.pendingCommands !== undefined) {
          pendingCommandCount = delta.patch.pendingCommands.length;
        }
        if (delta.patch.config) {
          applyConfig(delta.patch.config);
        }
        if (delta.patch.pendingInteractions !== undefined) {
          syncPendingInteractions(delta.patch.pendingInteractions, events);
        }
        if (delta.patch.subagents !== undefined) {
          recordSubagentState(delta.patch.subagents, false);
        }
        if (delta.patch.control !== undefined) {
          const openingTurn = opensTurn(delta.patch.control);
          emitPhaseTransition(delta.patch.control, events);
          if (openingTurn && activeTurnHeaderId !== undefined) {
            const header = rows.get(activeTurnHeaderId);
            const item = isTurnHeader(header)
              ? rowProjection.projectBackgroundResult(header)
              : null;
            if (item) events.push({ type: "timeline.item", sessionId: paseoSessionId, item });
          }
        }
      }
    }

    return events;
  }

  function readWireFrame(rawFrame: unknown): V4ProjectionFrame {
    const read = readFrame(rawFrame);
    if (read.status === "pending") {
      return read;
    }
    const logical = logicalConversationFrameSchema.safeParse(read.frame);
    if (!logical.success) {
      throw new ZCodeFrameError(
        "invalidPayload",
        {
          deliveryKind: read.deliveryKind,
          logicalFrameId: read.logicalFrameId,
          logicalFrameOrdinal: read.logicalFrameOrdinal,
        },
        formatFrameIssues(logical.error),
      );
    }
    return { ...read, frame: logical.data };
  }

  function applyLogicalFrame(read: Extract<V4ProjectionFrame, { status: "frame" }>) {
    const { frame } = read;
    if (frame.payload.kind === "deltas") {
      // Drop duplicate or out-of-order delta frames.
      if (frame.toSeq <= seq) {
        return [];
      }
      // Deltas describe only what changed since the last frame. Across a hole they would
      // update rows with content missing, so the state waits for a snapshot instead.
      if (!hasAppliedSnapshot || frame.fromSeq !== seq) {
        throw new ZCodeFrameGapError(read, frame.fromSeq, hasAppliedSnapshot ? seq : null);
      }
    }
    return applyFrame(frame);
  }

  function applyWireFrame(rawFrame: unknown): ProviderEvent[] {
    const read = readWireFrame(rawFrame);
    return read.status === "pending" ? [] : applyLogicalFrame(read);
  }

  return {
    readWireFrame,
    applyLogicalFrame,
    applyWireFrame,

    getState() {
      const head = queue?.autoDrain === true ? queue.items[0] : undefined;
      const queueHeadId = head?.dispatch.state === "queued" ? head.queueItemId : null;
      return {
        logEpoch,
        seq,
        revision,
        phase,
        activeTurnId,
        lastErrorMessage,
        config,
        goal,
        hasInterruptedQueue:
          phase === "completedInterrupted" &&
          queue !== undefined &&
          queue.items.length > 0 &&
          queue.autoDrain === false &&
          queue.pauseReason === "stopped",
        backgroundQueueTurnId:
          phase === "completedSuccess" && queue?.autoDrain === true && queue.items.length > 0
            ? backgroundTurnId
            : null,
        queueHeadId,
        goalHeldQueueItemId:
          phase !== null && !isRunningPhase(phase) && goal?.status === "paused"
            ? queueHeadId
            : null,
        hasPendingWork:
          activeWorkCount > 0 ||
          runningBackgroundWork.length > 0 ||
          (queue?.items.length ?? 0) > 0 ||
          pendingCommandCount > 0 ||
          goal?.status === "active" ||
          goal?.status === "verifying",
      };
    },

    getRunningBackgroundWork() {
      return runningBackgroundWork;
    },

    endOpenToolCalls(): ToolCallItem[] {
      const ended: ToolCallItem[] = [];
      if (activeTurnId === null) {
        return ended;
      }
      // If the active turn's header scrolled out of ZCode's tail window, scan after the last
      // terminal turnHeader (or from the start of the window if none remains).
      let boundaryRowId = activeTurnHeaderId;
      if (boundaryRowId === undefined) {
        for (const row of rows.values()) {
          if (isTurnHeader(row) && row.state !== "running") {
            boundaryRowId =
              boundaryRowId === undefined ? row.rowId : Math.max(boundaryRowId, row.rowId);
          }
        }
      }
      for (const row of rows.values()) {
        if (
          (boundaryRowId !== undefined && row.rowId <= boundaryRowId) ||
          row.kind !== "toolCall" ||
          !("toolCallId" in row) ||
          (row.status !== "running" &&
            row.status !== "pendingApproval" &&
            row.status !== "inputStreaming")
        ) {
          continue;
        }
        const item = rowProjection.projectRow({ ...row, status: "cancelled" }, activeTurnId);
        if (item?.type === "tool_call") {
          ended.push(item);
        }
      }
      return ended;
    },

    getSubagents() {
      return Array.from(subagents.values());
    },

    getMcpPermissionTool(request) {
      if (request.kind !== "tool") {
        return undefined;
      }
      for (const row of rows.values()) {
        if (
          row.kind === "toolCall" &&
          "toolCallId" in row &&
          row.toolCallId === request.metadata?.toolCallId &&
          row.toolName === request.name &&
          row.approvalInteractionId === request.id &&
          row.status === "pendingApproval"
        ) {
          return mcpToolOf(row);
        }
      }
      return undefined;
    },
    getPermissionRequest(permissionId) {
      return pendingPermissions.get(permissionId);
    },
    getPermissionRequests() {
      return Array.from(pendingPermissions.values());
    },
  };
}

/** The phase a turn ended in, from the state of its header; an unknown one counts as success. */
function endedPhase(headerState: string | null): V4SessionPhase {
  return headerState === "completedInterrupted"
    ? "completedInterrupted"
    : headerState === "failed"
      ? "error"
      : "completedSuccess";
}

// Results stay "resultPending" after ZCode delivers them, so only running work counts.
function runningWorks(works: V4BackgroundWork[]): V4BackgroundWork[] {
  return works.filter((work) => work.status === "running");
}
