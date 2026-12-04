import { describe, expect, it } from "vitest";
import { ZCodeFrameError, type V4FrameDeliveryKind } from "./frame";
import { createV4SessionProjection } from "./projection";
import { conversationRowSchema } from "./rows";
import { rowToTimelineItem } from "./timeline";

function completeFrame(
  subscriptionId: string,
  fromSeq: number,
  toSeq: number,
  payload:
    | { kind: "snapshot"; snapshot: Record<string, unknown> }
    | { kind: "deltas"; deltas: Array<Record<string, unknown>> },
  deliveryKind: V4FrameDeliveryKind = fromSeq === 0 ? "initial" : "online",
): unknown {
  return {
    wireVersion: 3,
    kind: "complete",
    deliveryKind,
    logicalFrameId: `frame-${toSeq}`,
    logicalFrameOrdinal: toSeq,
    topic: "conversation/z-sess-1",
    subscriptionId,
    frame: {
      topic: "conversation/z-sess-1",
      subscriptionId,
      fromSeq,
      toSeq,
      sentAt: 1_700_000_000_000,
      payload,
    },
  };
}

function snapshot(
  seq: number,
  window: Array<Record<string, unknown>>,
  control: Record<string, unknown> = { phase: "completedSuccess" },
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    sessionId: "z-sess-1",
    logEpoch: "epoch-1",
    seq,
    revision: seq,
    control,
    rows: { window },
  };
}

function applyError(
  projection: ReturnType<typeof createV4SessionProjection>,
  rawFrame: unknown,
): ZCodeFrameError {
  // Capturing is the only way to assert every field of the typed error.
  try {
    projection.applyWireFrame(rawFrame);
  } catch (error) {
    if (error instanceof ZCodeFrameError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected the projection to reject the frame");
}

// The separators are escapes because the editing tools of this workspace turn the
// characters themselves into ASCII.
function tokenLine(input: string, output: string): string {
  return `${input} \u2191 \u00B7 ${output} \u2193`;
}

describe("createV4SessionProjection", () => {
  it("skips initial history while retaining rows for live updates", () => {
    const projection = createV4SessionProjection("paseo-sess-1", false);
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-1",
            logEpoch: "epoch-1",
            seq: 1,
            revision: 1,
            control: { phase: "running" },
            rows: {
              window: [{ rowId: 1, kind: "assistantText", text: "Hello", state: "streaming" }],
            },
          },
        }),
      ),
    ).toEqual([
      { type: "session.turn", sessionId: "paseo-sess-1", turnId: "zcode-turn-1", state: "started" },
    ]);
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [{ op: "row.delta", rowId: 1, path: "text", append: " again" }],
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-1", type: "assistant_message", text: "Hello again" },
      },
    ]);
  });

  it("reports usage from snapshots and replaces it on usage deltas", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    const cumulative = {
      inputTokens: 120,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
    };
    const snapshot = {
      protocolVersion: 1,
      sessionId: "z-sess-1",
      logEpoch: "epoch-1",
      seq: 1,
      revision: 1,
      control: { phase: "completedSuccess" },
      rows: { window: [] },
      usage: {
        contextWindow: { usedTokens: 175, maxTokens: 1_000_000, autoCompactThresholdTokens: null },
        cumulative,
      },
    };
    expect(
      projection.applyWireFrame(completeFrame("sub-1", 0, 1, { kind: "snapshot", snapshot })),
    ).toEqual([
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: {
          inputTokens: 120,
          cachedInputTokens: 30,
          outputTokens: 20,
          contextWindowUsedTokens: 175,
          contextWindowMaxTokens: 1_000_000,
        },
      },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            {
              op: "state.updated",
              patch: {
                usage: { contextWindow: null, cumulative: { ...cumulative, outputTokens: 25 } },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: { inputTokens: 120, cachedInputTokens: 30, outputTokens: 25 },
      },
    ]);
  });

  it("reports the finished live turn with Paseo's metric rows", () => {
    const projection = createV4SessionProjection("paseo-sess-1", false, true);
    const startedAt = 1_700_000_000_000;

    // History is skipped, so the earlier turn's tool call is kept for reference but not replayed.
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-1",
            logEpoch: "epoch-1",
            seq: 1,
            revision: 1,
            control: { phase: "completedSuccess" },
            usage: {
              contextWindow: null,
              cumulative: { inputTokens: 29_568, outputTokens: 3, cacheReadTokens: 0 },
            },
            rows: {
              window: [
                {
                  rowId: 4,
                  kind: "toolCall",
                  toolCallId: "tc-old",
                  toolName: "Bash",
                  status: "success",
                  input: { command: "make" },
                  startedAt: startedAt - 9000,
                  endedAt: startedAt - 8000,
                },
                { rowId: 5, kind: "turnHeader", state: "completedSuccess" },
              ],
            },
          },
        }),
      ),
    ).toEqual([
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: { inputTokens: 29_568, cachedInputTokens: 0, outputTokens: 3 },
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [{ label: "Tokens", value: tokenLine("29.6K", "3") }],
      },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            {
              op: "row.appended",
              row: {
                rowId: 10,
                kind: "turnHeader",
                state: "running",
                sourceCommandId: "live-turn",
                startedAt,
              },
            },
            { op: "state.updated", patch: { control: { phase: "running" } } },
          ],
        }),
      ),
    ).toEqual([
      { type: "session.turn", sessionId: "paseo-sess-1", turnId: "live-turn", state: "started" },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 2, 3, {
          kind: "deltas",
          deltas: [
            {
              op: "row.upserted",
              row: {
                rowId: 11,
                kind: "toolCall",
                toolCallId: "tc-1",
                toolName: "Bash",
                status: "error",
                input: { command: "false" },
                error: { code: "exit_1", message: "exit code 1" },
                startedAt: startedAt + 2000,
                endedAt: startedAt + 2098,
              },
            },
            {
              op: "row.upserted",
              row: {
                rowId: 12,
                kind: "toolCall",
                toolCallId: "tc-2",
                toolName: "Bash",
                status: "success",
                input: { command: "echo ok" },
                startedAt: startedAt + 2060,
                endedAt: startedAt + 2120,
              },
            },
            {
              op: "row.appended",
              row: {
                rowId: 13,
                kind: "toolCall",
                toolCallId: "tc-3",
                toolName: "Bash",
                status: "running",
                input: { command: "sleep 10" },
                startedAt: startedAt + 7000,
              },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: {
          id: "zcode-row-11",
          type: "tool_call",
          callId: "tc-1",
          name: "Bash",
          status: "failed",
          error: { code: "exit_1", message: "exit code 1" },
          detail: { type: "shell", command: "false" },
          metadata: { zcodeStatus: "error" },
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: {
          id: "zcode-row-12",
          type: "tool_call",
          callId: "tc-2",
          name: "Bash",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "echo ok" },
          metadata: { zcodeStatus: "success" },
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: {
          id: "zcode-row-13",
          type: "tool_call",
          callId: "tc-3",
          name: "Bash",
          status: "running",
          error: null,
          detail: { type: "shell", command: "sleep 10" },
          metadata: { zcodeStatus: "running" },
        },
      },
    ]);

    // Tool time merges the two overlapping calls after the header; the earlier turn's
    // call and the one still running are left out.
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 3, 4, {
          kind: "deltas",
          deltas: [
            {
              op: "row.upserted",
              row: {
                rowId: 10,
                kind: "turnHeader",
                state: "completedSuccess",
                sourceCommandId: "live-turn",
                startedAt,
                endedAt: startedAt + 9977,
                activeMs: 9987,
                outputTokens: 151,
                historyRoundCount: 3,
                fileChanges: { additions: 6, deletions: 0, files: 2, state: "active" },
              },
            },
            {
              op: "state.updated",
              patch: {
                usage: {
                  contextWindow: null,
                  cumulative: {
                    inputTokens: 257_021,
                    outputTokens: 154,
                    cacheReadTokens: 160_064,
                  },
                },
                control: { phase: "completedSuccess" },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: { inputTokens: 257_021, cachedInputTokens: 160_064, outputTokens: 154 },
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [{ label: "Tokens", value: tokenLine("97.0K", "154") }],
      },
      {
        type: "session.turn",
        sessionId: "paseo-sess-1",
        turnId: "live-turn",
        state: "completed",
        metrics: [
          { label: "Tokens", value: tokenLine("67.4K", "151") },
          { label: "Cache", value: "70%", tone: "ok" },
          { label: "Elapsed", value: "10.0s" },
          { label: "Active", value: "10.0s" },
          { label: "Steps", value: "3" },
          { label: "Tool time", value: "0.1s" },
          { label: "Files", value: "+6 -0 (2 files)" },
        ],
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [
          { label: "Tokens", value: tokenLine("97.0K", "154") },
          { label: "Cache (last turn)", value: "70%", tone: "ok" },
        ],
      },
    ]);
  });

  it("bases each turn's tokens on the totals from before it started", () => {
    const projection = createV4SessionProjection("paseo-sess-1", false, true);
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-1",
            logEpoch: "epoch-1",
            seq: 1,
            revision: 1,
            control: { phase: "completedSuccess" },
            usage: {
              contextWindow: null,
              cumulative: { inputTokens: 29_568, outputTokens: 3, cacheReadTokens: 0 },
            },
            rows: { window: [] },
          },
        }),
      ),
    ).toEqual([
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: { inputTokens: 29_568, cachedInputTokens: 0, outputTokens: 3 },
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [{ label: "Tokens", value: tokenLine("29.6K", "3") }],
      },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            {
              op: "row.appended",
              row: {
                rowId: 1,
                kind: "turnHeader",
                state: "running",
                sourceCommandId: "turn-1",
              },
            },
            { op: "state.updated", patch: { control: { phase: "running" } } },
            {
              op: "row.upserted",
              row: {
                rowId: 1,
                kind: "turnHeader",
                state: "completedSuccess",
                sourceCommandId: "turn-1",
                outputTokens: 50,
              },
            },
            {
              op: "state.updated",
              patch: {
                usage: {
                  contextWindow: null,
                  cumulative: { inputTokens: 64_568, outputTokens: 53, cacheReadTokens: 30_000 },
                },
                control: { phase: "completedSuccess" },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      { type: "session.turn", sessionId: "paseo-sess-1", turnId: "turn-1", state: "started" },
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: { inputTokens: 64_568, cachedInputTokens: 30_000, outputTokens: 53 },
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [{ label: "Tokens", value: tokenLine("34.6K", "53") }],
      },
      {
        type: "session.turn",
        sessionId: "paseo-sess-1",
        turnId: "turn-1",
        state: "completed",
        metrics: [
          { label: "Tokens", value: tokenLine("5.0K", "50") },
          { label: "Cache", value: "86%", tone: "ok" },
        ],
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [
          { label: "Tokens", value: tokenLine("34.6K", "53") },
          { label: "Cache (last turn)", value: "86%", tone: "ok" },
        ],
      },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 2, 3, {
          kind: "deltas",
          deltas: [
            {
              op: "row.appended",
              row: {
                rowId: 2,
                kind: "turnHeader",
                state: "running",
                sourceCommandId: "turn-2",
              },
            },
            { op: "state.updated", patch: { control: { phase: "running" } } },
            {
              op: "row.upserted",
              row: {
                rowId: 2,
                kind: "turnHeader",
                state: "completedSuccess",
                sourceCommandId: "turn-2",
                outputTokens: 7,
              },
            },
            {
              op: "state.updated",
              patch: {
                usage: {
                  contextWindow: null,
                  cumulative: { inputTokens: 65_400, outputTokens: 60, cacheReadTokens: 30_432 },
                },
                control: { phase: "completedSuccess" },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      { type: "session.turn", sessionId: "paseo-sess-1", turnId: "turn-2", state: "started" },
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: { inputTokens: 65_400, cachedInputTokens: 30_432, outputTokens: 60 },
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [
          { label: "Tokens", value: tokenLine("35.0K", "60") },
          { label: "Cache (last turn)", value: "86%", tone: "ok" },
        ],
      },
      {
        type: "session.turn",
        sessionId: "paseo-sess-1",
        turnId: "turn-2",
        state: "completed",
        metrics: [
          { label: "Tokens", value: tokenLine("400", "7") },
          { label: "Cache", value: "52%", tone: "ok" },
        ],
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [
          { label: "Tokens", value: tokenLine("35.0K", "60") },
          { label: "Cache (last turn)", value: "52%", tone: "ok" },
        ],
      },
    ]);

    // A canceled turn is not the last finished turn, so the session keeps turn 2's cache hit.
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 3, 4, {
          kind: "deltas",
          deltas: [
            {
              op: "row.appended",
              row: {
                rowId: 3,
                kind: "turnHeader",
                state: "running",
                sourceCommandId: "turn-3",
              },
            },
            { op: "state.updated", patch: { control: { phase: "running" } } },
            {
              op: "state.updated",
              patch: {
                usage: {
                  contextWindow: null,
                  cumulative: { inputTokens: 65_900, outputTokens: 69, cacheReadTokens: 30_432 },
                },
                control: { phase: "completedInterrupted" },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      { type: "session.turn", sessionId: "paseo-sess-1", turnId: "turn-3", state: "started" },
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: { inputTokens: 65_900, cachedInputTokens: 30_432, outputTokens: 69 },
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [
          { label: "Tokens", value: tokenLine("35.5K", "69") },
          { label: "Cache (last turn)", value: "52%", tone: "ok" },
        ],
      },
      { type: "session.turn", sessionId: "paseo-sess-1", turnId: "turn-3", state: "canceled" },
    ]);
  });

  it("leaves out the tokens of a turn that was already running when the session was subscribed", () => {
    const projection = createV4SessionProjection("paseo-sess-1", false, true);
    const startedAt = 1_700_000_000_000;
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-1",
            logEpoch: "epoch-1",
            seq: 1,
            revision: 1,
            control: { phase: "running" },
            usage: {
              contextWindow: null,
              cumulative: { inputTokens: 200_000, outputTokens: 100, cacheReadTokens: 120_000 },
            },
            rows: {
              window: [{ rowId: 1, kind: "turnHeader", state: "running", startedAt }],
            },
          },
        }),
      ),
    ).toEqual([
      { type: "session.turn", sessionId: "paseo-sess-1", turnId: "zcode-turn-1", state: "started" },
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: { inputTokens: 200_000, cachedInputTokens: 120_000, outputTokens: 100 },
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [{ label: "Tokens", value: tokenLine("80.0K", "100") }],
      },
    ]);

    // The totals at subscription already hold part of the turn, so no claim is made about its tokens.
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            {
              op: "row.upserted",
              row: {
                rowId: 1,
                kind: "turnHeader",
                state: "completedSuccess",
                startedAt,
                endedAt: startedAt + 9977,
                activeMs: 9987,
                outputTokens: 151,
                historyRoundCount: 3,
              },
            },
            {
              op: "state.updated",
              patch: {
                usage: {
                  contextWindow: null,
                  cumulative: {
                    inputTokens: 257_021,
                    outputTokens: 154,
                    cacheReadTokens: 160_064,
                  },
                },
                control: { phase: "completedSuccess" },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: { inputTokens: 257_021, cachedInputTokens: 160_064, outputTokens: 154 },
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [{ label: "Tokens", value: tokenLine("97.0K", "154") }],
      },
      {
        type: "session.turn",
        sessionId: "paseo-sess-1",
        turnId: "zcode-turn-1",
        state: "completed",
        metrics: [
          { label: "Elapsed", value: "10.0s" },
          { label: "Active", value: "10.0s" },
          { label: "Steps", value: "3" },
        ],
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [{ label: "Tokens", value: tokenLine("97.0K", "154") }],
      },
    ]);
  });

  it.each([
    { snapshotCompletesTurn: false, logEpoch: "epoch-1", keepsBaseline: true },
    { snapshotCompletesTurn: true, logEpoch: "epoch-1", keepsBaseline: true },
    { snapshotCompletesTurn: false, logEpoch: "epoch-2", keepsBaseline: false },
  ])(
    "handles a replacement snapshot during a measured turn (%j)",
    ({ snapshotCompletesTurn, logEpoch, keepsBaseline }) => {
      const projection = createV4SessionProjection("paseo-sess-1", false, true);
      const header = { rowId: 1, kind: "turnHeader", state: "running", sourceCommandId: "turn-1" };
      const completed = { ...header, state: "completedSuccess", outputTokens: 10 };
      const before = {
        contextWindow: null,
        cumulative: {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 25,
        },
      };
      const partial = {
        contextWindow: null,
        cumulative: {
          inputTokens: 170,
          outputTokens: 25,
          cacheReadTokens: 55,
        },
      };
      const after = {
        contextWindow: null,
        cumulative: {
          inputTokens: 200,
          outputTokens: 30,
          cacheReadTokens: 75,
        },
      };
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-1",
            logEpoch: "epoch-1",
            seq: 1,
            revision: 1,
            control: { phase: "completedSuccess" },
            rows: { window: [] },
            usage: before,
          },
        }),
      );
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            { op: "row.appended", row: header },
            { op: "state.updated", patch: { control: { phase: "running" }, usage: partial } },
          ],
        }),
      );
      const snapshotEvents = projection.applyWireFrame(
        completeFrame("sub-1", 2, 3, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-1",
            logEpoch,
            seq: 3,
            revision: 3,
            control: { phase: snapshotCompletesTurn ? "completedSuccess" : "running" },
            rows: { window: [snapshotCompletesTurn ? completed : header] },
            usage: snapshotCompletesTurn ? after : partial,
          },
        }),
      );
      const events = snapshotCompletesTurn
        ? snapshotEvents
        : projection.applyWireFrame(
            completeFrame("sub-1", 3, 4, {
              kind: "deltas",
              deltas: [
                { op: "row.upserted", row: completed },
                {
                  op: "state.updated",
                  patch: { control: { phase: "completedSuccess" }, usage: after },
                },
              ],
            }),
          );
      expect(events.filter((event) => event.type === "session.turn")).toEqual([
        {
          type: "session.turn",
          sessionId: "paseo-sess-1",
          turnId: "turn-1",
          state: "completed",
          ...(keepsBaseline
            ? {
                metrics: [
                  { label: "Tokens", value: tokenLine("50", "10") },
                  { label: "Cache", value: "50%", tone: "ok" },
                ],
              }
            : {}),
        },
      ]);
      expect(events.findLast((event) => event.type === "session.metrics")).toEqual({
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [
          { label: "Tokens", value: tokenLine("125", "30") },
          ...(keepsBaseline ? [{ label: "Cache (last turn)", value: "50%", tone: "ok" }] : []),
        ],
      });
    },
  );

  it("replays history without turn metrics and clears session metrics when the runtime restarts", () => {
    const projection = createV4SessionProjection("paseo-sess-1", true, true);
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-1",
            logEpoch: "epoch-2",
            seq: 1,
            revision: 1,
            control: { phase: "completedSuccess" },
            usage: {
              contextWindow: null,
              cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
            },
            rows: {
              window: [
                {
                  rowId: 1,
                  kind: "turnHeader",
                  state: "completedSuccess",
                  outputTokens: 0,
                  historyRoundCount: 3,
                  fileChanges: { additions: 6, deletions: 0, files: 2 },
                },
              ],
            },
          },
        }),
      ),
    ).toEqual([
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      },
      { type: "session.metrics", sessionId: "paseo-sess-1", metrics: [] },
    ]);
  });

  it("hydrates snapshot rows, streams assistant text deltas, and emits turn lifecycle events", () => {
    const projection = createV4SessionProjection("paseo-sess-1");

    const initialEvents = projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "z-sess-1",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          pendingInteractions: [],
          rows: {
            window: [
              { rowId: 1, kind: "userInput", text: "Hello ZCode", origin: "realUser" },
              { rowId: 2, kind: "assistantText", text: "Hi", state: "streaming" },
            ],
          },
        },
      }),
    );

    expect(initialEvents).toEqual([
      {
        type: "session.turn",
        sessionId: "paseo-sess-1",
        turnId: "zcode-turn-1",
        state: "started",
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-1", type: "user_message", text: "Hello ZCode" },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-2", type: "assistant_message", text: "Hi" },
      },
    ]);

    const deltaEvents = projection.applyWireFrame(
      completeFrame("sub-1", 1, 2, {
        kind: "deltas",
        deltas: [
          { op: "row.delta", rowId: 2, path: "text", append: " there!" },
          { op: "state.updated", patch: { revision: 2, control: { phase: "completedSuccess" } } },
        ],
      }),
    );

    expect(deltaEvents).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-2", type: "assistant_message", text: "Hi there!" },
      },
      {
        type: "session.turn",
        sessionId: "paseo-sess-1",
        turnId: "zcode-turn-1",
        state: "completed",
      },
    ]);
  });

  it("maps tool calls with ZCode metadata and emits permission request / resolution events", () => {
    const projection = createV4SessionProjection("paseo-sess-2");

    const events = projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "z-sess-2",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          pendingInteractions: [
            {
              interactionId: "int-1",
              kind: "permission",
              anchorRowId: 10,
              createdAt: 1_700_000_000_000,
              payload: {
                kind: "permission",
                toolCallId: "tc-1",
                toolName: "Bash",
                summary: "Run ls -la",
                detail: { command: "ls -la" },
                options: [
                  { optionId: "allow_once", label: "Allow once", kind: "allow_once" },
                  { optionId: "reject_once", label: "Deny", kind: "reject_once" },
                ],
              },
            },
          ],
          rows: {
            window: [
              {
                rowId: 10,
                kind: "toolCall",
                toolCallId: "tc-1",
                toolName: "Bash",
                status: "pendingApproval",
                inputText: '{"command":"ls -la"}',
                input: { command: "ls -la" },
                approvalInteractionId: "int-1",
              },
            ],
          },
        },
      }),
    );

    expect(events).toEqual([
      {
        type: "session.turn",
        sessionId: "paseo-sess-2",
        turnId: "zcode-turn-1",
        state: "started",
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-2",
        item: {
          id: "zcode-row-10",
          type: "tool_call",
          callId: "tc-1",
          name: "Bash",
          status: "running",
          error: null,
          detail: { type: "shell", command: "ls -la" },
          metadata: {
            zcodeStatus: "pendingApproval",
            approvalInteractionId: "int-1",
          },
        },
      },
      {
        type: "session.permission",
        sessionId: "paseo-sess-2",
        request: {
          id: "int-1",
          name: "Bash",
          kind: "tool",
          title: "Run ls -la",
          input: { command: "ls -la" },
          actions: [
            { id: "allow_once", label: "Allow once", behavior: "allow", variant: "primary" },
            { id: "reject_once", label: "Deny", behavior: "deny", variant: "danger" },
          ],
          metadata: { toolCallId: "tc-1" },
        },
      },
    ]);

    const resolvedEvents = projection.applyWireFrame(
      completeFrame("sub-1", 1, 2, {
        kind: "deltas",
        deltas: [
          { op: "state.updated", patch: { pendingInteractions: [] } },
          { op: "state.updated", patch: { control: { phase: "completedInterrupted" } } },
        ],
      }),
    );

    expect(resolvedEvents).toEqual([
      {
        type: "session.permission_resolved",
        sessionId: "paseo-sess-2",
        permissionId: "int-1",
      },
      {
        type: "session.turn",
        sessionId: "paseo-sess-2",
        turnId: "zcode-turn-1",
        state: "canceled",
      },
    ]);
  });

  it("maps ZCode plan approval requests to Paseo plan permissions", () => {
    const projection = createV4SessionProjection("paseo-sess-3");
    const events = projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "z-sess-3",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "completedSuccess" },
          pendingInteractions: [
            {
              interactionId: "int-plan",
              kind: "userInput",
              payload: {
                kind: "userInput",
                prompt: "Exit plan mode?",
                freeText: true,
                toolName: "ExitPlanMode",
                toolCallId: "tc-plan",
                input: { plan: "1. Edit files" },
                schema: { interaction: "plan_approval", toolName: "ExitPlanMode" },
              },
            },
            {
              interactionId: "int-question",
              kind: "userInput",
              payload: { kind: "userInput", prompt: "Which one?", freeText: true },
            },
          ],
          rows: { window: [] },
        },
      }),
    );

    expect(events).toEqual([
      {
        type: "session.permission",
        sessionId: "paseo-sess-3",
        request: {
          id: "int-plan",
          name: "ExitPlanMode",
          kind: "plan",
          title: "Plan",
          description: "Review the proposed plan before implementation starts.",
          input: { plan: "1. Edit files" },
          actions: [
            {
              id: "dismiss",
              label: "Dismiss",
              behavior: "deny",
              variant: "danger",
              intent: "dismiss",
            },
            {
              id: "implement",
              label: "Implement",
              behavior: "allow",
              variant: "primary",
              intent: "implement",
            },
          ],
          metadata: { toolCallId: "tc-plan" },
        },
      },
    ]);
  });

  it("maps ZCode AskUserQuestion requests to Paseo question permissions", () => {
    const projection = createV4SessionProjection("paseo-sess-q");
    const events = projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "z-sess-q",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "completedSuccess" },
          pendingInteractions: [
            {
              interactionId: "int-ask",
              kind: "userInput",
              payload: {
                kind: "userInput",
                prompt: "AskUserQuestion pauses execution to collect answers from the user",
                freeText: true,
                toolName: "AskUserQuestion",
                toolCallId: "tc-ask",
                schema: { toolName: "AskUserQuestion" },
                questions: [
                  {
                    question: "Which color do you prefer?",
                    header: "Color",
                    options: [
                      { value: "Red", label: "Red", description: "Warm" },
                      { value: "Blue", label: "Blue", description: "Cool", preview: "#00f" },
                    ],
                  },
                  {
                    question: "Which sizes?",
                    header: "Size",
                    options: [
                      { value: "S", label: "S" },
                      { value: "L", label: "L" },
                    ],
                    multiSelect: true,
                  },
                ],
              },
            },
          ],
          rows: { window: [] },
        },
      }),
    );

    expect(events).toEqual([
      {
        type: "session.permission",
        sessionId: "paseo-sess-q",
        request: {
          id: "int-ask",
          name: "AskUserQuestion",
          kind: "question",
          title: "Question",
          input: {
            questions: [
              {
                question: "Which color do you prefer?",
                header: "Color",
                options: [
                  { label: "Red", description: "Warm" },
                  { label: "Blue", description: "Cool", preview: "#00f" },
                ],
                multiSelect: false,
                allowOther: true,
              },
              {
                question: "Which sizes?",
                header: "Size",
                options: [{ label: "S" }, { label: "L" }],
                multiSelect: true,
                allowOther: true,
              },
            ],
          },
          metadata: { toolCallId: "tc-ask" },
        },
      },
    ]);
  });

  it("maps ZCode MCP elicitation requests to Paseo question permissions", () => {
    const projection = createV4SessionProjection("paseo-sess-e");
    const events = projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "z-sess-e",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "completedSuccess" },
          pendingInteractions: [
            {
              interactionId: "mcp-elicit-1",
              kind: "userInput",
              payload: {
                kind: "userInput",
                prompt: "Pick a deployment target",
                freeText: true,
                toolName: "McpElicitation",
                toolCallId: "tc-mcp",
                schema: {
                  interaction: "mcp_elicitation",
                  serverName: "deployer",
                  requestedSchema: { type: "object", properties: {} },
                },
                questions: [
                  {
                    header: "Region",
                    question: "Pick a deployment target\n\nRegion",
                    options: [
                      { value: "eu", label: "Europe" },
                      { value: "us", label: "United States" },
                    ],
                  },
                  {
                    header: "Replicas",
                    question: "How many replicas?",
                    options: [{ value: "__zcode_free_text__", label: "Type your answer" }],
                  },
                ],
              },
            },
          ],
          rows: { window: [] },
        },
      }),
    );

    expect(events).toEqual([
      {
        type: "session.permission",
        sessionId: "paseo-sess-e",
        request: {
          id: "mcp-elicit-1",
          name: "McpElicitation",
          kind: "question",
          title: "Question",
          description: "Requested by the deployer MCP server.",
          input: {
            questions: [
              {
                question: "Pick a deployment target\n\nRegion",
                header: "Region",
                options: [
                  { label: "Europe", value: "eu" },
                  { label: "United States", value: "us" },
                ],
                multiSelect: false,
                allowOther: false,
              },
              {
                question: "Pick a deployment target\n\nHow many replicas?",
                header: "Replicas",
                options: [],
                multiSelect: false,
                allowOther: false,
              },
            ],
          },
          metadata: { toolCallId: "tc-mcp" },
        },
      },
    ]);
  });

  it("gives questions that share a header distinct headers for Paseo", () => {
    const projection = createV4SessionProjection("paseo-sess-h");
    const question = (text: string, header: string) => ({ question: text, header, options: [] });
    const events = projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "z-sess-h",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "completedSuccess" },
          pendingInteractions: [
            {
              interactionId: "int-dup",
              kind: "userInput",
              payload: {
                kind: "userInput",
                prompt: "AskUserQuestion pauses execution to collect answers from the user",
                freeText: true,
                toolName: "AskUserQuestion",
                schema: { toolName: "AskUserQuestion" },
                questions: [
                  question("Frontend framework?", "Framework"),
                  question("Backend framework?", "Framework"),
                  question("Test framework?", "Framework (2)"),
                ],
              },
            },
          ],
          rows: { window: [] },
        },
      }),
    );

    expect(events).toEqual([
      {
        type: "session.permission",
        sessionId: "paseo-sess-h",
        request: {
          id: "int-dup",
          name: "AskUserQuestion",
          kind: "question",
          title: "Question",
          input: {
            questions: [
              {
                ...question("Frontend framework?", "Framework"),
                multiSelect: false,
                allowOther: true,
              },
              {
                ...question("Backend framework?", "Framework (2)"),
                multiSelect: false,
                allowOther: true,
              },
              {
                ...question("Test framework?", "Framework (2) (2)"),
                multiSelect: false,
                allowOther: true,
              },
            ],
          },
        },
      },
    ]);
  });

  it("reports the ZCode session mode and plan state from snapshots and config deltas", () => {
    const projection = createV4SessionProjection("paseo-sess-4");
    const config = { mode: "guarded", planEnabled: false };
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "z-sess-4",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "completedSuccess" },
          config,
          rows: { window: [] },
        },
      }),
    );
    expect(projection.getState().config).toEqual({
      mode: "guarded",
      planEnabled: false,
      planTransitionId: null,
    });

    projection.applyWireFrame(
      completeFrame("sub-1", 1, 2, {
        kind: "deltas",
        deltas: [
          {
            op: "state.updated",
            patch: {
              config: {
                ...config,
                planEnabled: true,
                planTransition: { toolCallId: "tc-enter", planEnabled: true },
              },
            },
          },
        ],
      }),
    );
    expect(projection.getState().config).toEqual({
      mode: "guarded",
      planEnabled: true,
      planTransitionId: "tc-enter",
    });
  });

  it("projects succeeded TodoWrite tool calls into todo timeline items without emitting tool_call", () => {
    const projection = createV4SessionProjection("paseo-sess-5");
    const snapshotEvents = projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "z-sess-5",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          rows: { window: [] },
        },
      }),
    );
    expect(snapshotEvents).toEqual([
      {
        type: "session.turn",
        sessionId: "paseo-sess-5",
        turnId: "zcode-turn-1",
        state: "started",
      },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            {
              op: "row.appended",
              row: {
                rowId: 10,
                kind: "toolCall",
                toolCallId: "tc-todo-1",
                toolName: "TodoWrite",
                status: "inputStreaming",
                inputText: "",
              },
            },
            {
              op: "row.upserted",
              row: {
                rowId: 10,
                kind: "toolCall",
                toolCallId: "tc-todo-1",
                toolName: "TodoWrite",
                status: "running",
                input: {
                  todos: [
                    { content: "Inspect schema", status: "completed", priority: "high" },
                    { content: "Add projection", status: "in_progress", priority: "medium" },
                  ],
                },
              },
            },
          ],
        }),
      ),
    ).toEqual([]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 2, 3, {
          kind: "deltas",
          deltas: [
            {
              op: "row.upserted",
              row: {
                rowId: 10,
                kind: "toolCall",
                toolCallId: "tc-todo-1",
                toolName: "TodoWrite",
                status: "success",
                input: {
                  todos: [
                    { content: "Inspect schema", status: "completed", priority: "high" },
                    { content: "Add projection", status: "in_progress", priority: "medium" },
                    { content: "Run tests", status: "pending", priority: "low" },
                  ],
                },
                output: { text: "{}" },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-5",
        item: {
          id: "zcode-row-10",
          type: "todo",
          items: [
            { text: "Inspect schema", status: "completed", completed: true },
            { text: "Add projection", status: "in_progress", completed: false },
            { text: "Run tests", status: "pending", completed: false },
          ],
        },
      },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 3, 4, {
          kind: "deltas",
          deltas: [
            {
              op: "row.appended",
              row: {
                rowId: 11,
                kind: "toolCall",
                toolCallId: "tc-todo-2",
                toolName: "TodoWrite",
                status: "error",
                error: { code: "invalid_input", message: "Bad todos" },
              },
            },
            {
              op: "row.appended",
              row: {
                rowId: 12,
                kind: "toolCall",
                toolCallId: "tc-todo-3",
                toolName: "todo_write",
                status: "success",
                output: {
                  text: JSON.stringify({
                    todos: [
                      { id: "t-1", content: "Ship", status: "completed", activeForm: "Shipping" },
                    ],
                  }),
                },
              },
            },
            {
              op: "row.appended",
              row: {
                rowId: 13,
                kind: "toolCall",
                toolCallId: "tc-todo-4",
                toolName: "TodoWrite",
                status: "success",
                input: { todos: [] },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-5",
        item: {
          id: "zcode-row-12",
          type: "todo",
          items: [
            {
              id: "t-1",
              text: "Ship",
              status: "completed",
              completed: true,
              activeForm: "Shipping",
            },
          ],
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-5",
        item: {
          id: "zcode-row-13",
          type: "todo",
          items: [],
        },
      },
    ]);
  });

  it("projects compact timeline markers with deduplication and terminal clearing", () => {
    const projection = createV4SessionProjection("paseo-sess-6");

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-6",
            logEpoch: "epoch-1",
            seq: 1,
            revision: 1,
            control: { phase: "completedSuccess" },
            rows: {
              window: [
                {
                  rowId: 1,
                  kind: "timelineMarker",
                  marker: {
                    type: "compact",
                    origin: "auto",
                    status: "success",
                    tokensBefore: 120_000,
                    tokensAfter: 24_000,
                  },
                },
                {
                  rowId: 2,
                  kind: "timelineMarker",
                  marker: {
                    type: "compact",
                    origin: "manual",
                    status: "failed",
                  },
                },
                {
                  rowId: 3,
                  kind: "timelineMarker",
                  marker: {
                    type: "modelChange",
                    toProvider: "zai",
                    toModel: "GLM-5.3-Flash",
                    toThought: "medium",
                  },
                },
              ],
            },
          },
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-6",
        item: {
          id: "zcode-row-1",
          type: "compaction",
          status: "completed",
          trigger: "auto",
          preTokens: 120_000,
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-6",
        item: {
          id: "zcode-row-3",
          type: "notification",
          level: "info",
          message: "Using zai/GLM-5.3-Flash",
        },
      },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            {
              op: "row.appended",
              row: {
                rowId: 4,
                kind: "timelineMarker",
                marker: { type: "compact", origin: "manual", status: "running" },
              },
            },
            {
              op: "row.upserted",
              row: {
                rowId: 4,
                kind: "timelineMarker",
                marker: { type: "compact", origin: "manual", status: "running" },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-6",
        item: {
          id: "zcode-row-4",
          type: "compaction",
          status: "loading",
          trigger: "manual",
        },
      },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 2, 3, {
          kind: "deltas",
          deltas: [
            {
              op: "row.upserted",
              row: {
                rowId: 4,
                kind: "timelineMarker",
                marker: {
                  type: "compact",
                  origin: "manual",
                  status: "success",
                  tokensBefore: 85_000,
                  tokensAfter: 18_000,
                },
              },
            },
            {
              op: "row.upserted",
              row: {
                rowId: 4,
                kind: "timelineMarker",
                marker: {
                  type: "compact",
                  origin: "manual",
                  status: "success",
                  tokensBefore: 85_000,
                  tokensAfter: 18_000,
                },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-6",
        item: {
          id: "zcode-row-4",
          type: "compaction",
          status: "completed",
          trigger: "manual",
          preTokens: 85_000,
        },
      },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 3, 4, {
          kind: "deltas",
          deltas: [
            {
              op: "row.appended",
              row: {
                rowId: 5,
                kind: "timelineMarker",
                marker: { type: "compact", origin: "auto", status: "running" },
              },
            },
            {
              op: "row.upserted",
              row: {
                rowId: 5,
                kind: "timelineMarker",
                marker: { type: "compact", origin: "auto", status: "cancelled" },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-6",
        item: {
          id: "zcode-row-5",
          type: "compaction",
          status: "loading",
          trigger: "auto",
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-6",
        item: {
          id: "zcode-row-5",
          type: "compaction",
          status: "completed",
          trigger: "auto",
        },
      },
    ]);
  });

  it("projects Agent/Task tool calls and paired subagent rows into sub_agent tool_call items", () => {
    const projection = createV4SessionProjection("paseo-sess-7");
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-1",
            logEpoch: "epoch-1",
            seq: 1,
            revision: 1,
            control: { phase: "running" },
            rows: {
              window: [
                {
                  rowId: 1,
                  kind: "toolCall",
                  toolCallId: "tc-agent-1",
                  toolName: "Agent",
                  status: "running",
                  input: { subagent_type: "Explore", description: "Inspect V4 rows" },
                },
              ],
            },
          },
        }),
      ),
    ).toEqual([
      { type: "session.turn", sessionId: "paseo-sess-7", turnId: "zcode-turn-1", state: "started" },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-7",
        item: {
          id: "zcode-row-1",
          type: "tool_call",
          callId: "tc-agent-1",
          name: "Agent",
          status: "running",
          error: null,
          detail: {
            type: "sub_agent",
            subAgentType: "Explore",
            description: "Inspect V4 rows",
            log: "",
          },
          metadata: { zcodeStatus: "running" },
        },
      },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            {
              op: "row.appended",
              row: {
                rowId: 2,
                kind: "subagent",
                parentToolCallId: "tc-agent-1",
                subagentType: "Explore",
                status: "success",
                summaryText: "Found 9 V4 row kinds",
                childSessionId: "z-child-1",
                backgrounded: true,
                workId: "work-1",
              },
            },
            {
              op: "row.upserted",
              row: {
                rowId: 1,
                kind: "toolCall",
                toolCallId: "tc-agent-1",
                toolName: "Agent",
                status: "success",
                input: { subagent_type: "Explore", description: "Inspect V4 rows" },
                output: { text: "Found 9 V4 row kinds" },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-7",
        item: {
          id: "zcode-row-2",
          type: "tool_call",
          callId: "tc-agent-1",
          name: "Agent",
          status: "completed",
          error: null,
          detail: {
            type: "sub_agent",
            subAgentType: "Explore",
            description: "Inspect V4 rows",
            childSessionId: "z-child-1",
            log: "Found 9 V4 row kinds",
          },
          metadata: {
            zcodeStatus: "success",
            backgrounded: true,
            workId: "work-1",
            zcodeChildSessionId: "z-child-1",
          },
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-7",
        item: {
          id: "zcode-row-1",
          type: "tool_call",
          callId: "tc-agent-1",
          name: "Agent",
          status: "completed",
          error: null,
          detail: {
            type: "sub_agent",
            subAgentType: "Explore",
            description: "Inspect V4 rows",
            childSessionId: "z-child-1",
            log: "Found 9 V4 row kinds",
          },
          metadata: { zcodeStatus: "success", zcodeChildSessionId: "z-child-1" },
        },
      },
    ]);

    const standaloneFailed = conversationRowSchema.parse({
      rowId: 9,
      kind: "subagent",
      entityId: "sub-ent-9",
      subagentType: "Plan",
      status: "failed",
      summaryText: "Timed out",
    });
    expect(rowToTimelineItem(standaloneFailed)).toEqual({
      id: "zcode-row-9",
      type: "tool_call",
      callId: "sub-ent-9",
      name: "Plan",
      status: "failed",
      error: "Timed out",
      detail: {
        type: "sub_agent",
        subAgentType: "Plan",
        log: "Timed out",
      },
      metadata: { zcodeStatus: "failed" },
    });
  });

  it("emits a background result once, after starting its turn", () => {
    const projection = createV4SessionProjection("paseo-sess");
    const header = {
      rowId: 2,
      kind: "turnHeader",
      origin: "backgroundResult",
      sourceCommandId: "background-turn",
      originMeta: { backgroundSource: "bash", workId: "exec_1", title: "Sleep" },
      state: "running",
    };
    const completed = { ...header, state: "completedSuccess" };
    const result = {
      type: "timeline.item",
      sessionId: "paseo-sess",
      item: {
        id: "zcode-row-2",
        type: "tool_call",
        callId: "zcode-background-result-2",
        name: "background_result",
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: "Sleep", icon: "wrench" },
        metadata: { backgroundSource: "bash", workId: "exec_1" },
      },
    };

    projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, { kind: "snapshot", snapshot: snapshot(1, []) }),
    );
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [{ op: "row.appended", row: header }],
        }),
      ),
    ).toEqual([]);
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 2, 3, {
          kind: "deltas",
          deltas: [{ op: "state.updated", patch: { control: { phase: "running" } } }],
        }),
      ),
    ).toEqual([
      {
        type: "session.turn",
        sessionId: "paseo-sess",
        turnId: "background-turn",
        state: "started",
      },
      result,
    ]);
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 3, 4, {
          kind: "deltas",
          deltas: [{ op: "row.upserted", row: completed }],
        }),
      ),
    ).toEqual([]);
    expect(
      projection.applyWireFrame(
        completeFrame(
          "sub-1",
          0,
          5,
          {
            kind: "snapshot",
            snapshot: snapshot(5, [{ ...completed, endedAt: 1000 }]),
          },
          "recovery",
        ),
      ),
    ).toEqual([
      {
        type: "session.turn",
        sessionId: "paseo-sess",
        turnId: "background-turn",
        state: "completed",
      },
    ]);
    expect(
      createV4SessionProjection("paseo-sess").applyWireFrame(
        completeFrame("sub-1", 0, 5, {
          kind: "snapshot",
          snapshot: snapshot(5, [completed]),
        }),
      ),
    ).toEqual([result]);
  });

  it("projects timeline markers, system user inputs, artifacts, and failed hooks into notification items with deduplication", () => {
    const projection = createV4SessionProjection("paseo-sess-8");
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-1",
            logEpoch: "epoch-1",
            seq: 1,
            revision: 1,
            control: { phase: "completedSuccess" },
            rows: {
              window: [
                {
                  rowId: 1,
                  kind: "timelineMarker",
                  marker: {
                    type: "modelChange",
                    fromProvider: "zhipu",
                    fromModel: "GLM-5.3-Flash",
                    toProvider: "zhipu",
                    toModel: "GLM-5.4",
                    toThought: "medium",
                  },
                },
                {
                  rowId: 2,
                  kind: "timelineMarker",
                  marker: { type: "retryNotice", attempt: 2, reasonCode: "rate_limit" },
                },
                {
                  rowId: 3,
                  kind: "timelineMarker",
                  marker: { type: "goalVerify", iteration: 1, outcome: "running" },
                },
                {
                  rowId: 4,
                  kind: "userInput",
                  text: "Background task finished",
                  origin: "backgroundResult",
                },
                {
                  rowId: 5,
                  kind: "artifact",
                  displayName: "report.pdf",
                  artifactType: "pdf",
                  sizeBytes: 2048,
                },
                {
                  rowId: 6,
                  kind: "hookInvocation",
                  hookEventName: "PreToolUse",
                  state: "completed",
                  executions: [
                    {
                      didExecute: true,
                      state: "completed",
                      outcome: "success",
                      displayName: "ok-hook",
                    },
                  ],
                },
              ],
            },
          },
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-8",
        item: {
          id: "zcode-row-1",
          type: "notification",
          level: "info",
          message: "Model switched zhipu/GLM-5.3-Flash -> zhipu/GLM-5.4",
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-8",
        item: {
          id: "zcode-row-2",
          type: "notification",
          level: "warning",
          message: "ZCode is retrying the model request (attempt 2: rate_limit).",
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-8",
        item: {
          id: "zcode-row-4",
          type: "notification",
          level: "info",
          message: "Background task finished",
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-8",
        item: {
          id: "zcode-row-5",
          type: "notification",
          level: "info",
          message: "report.pdf (pdf, 2048 bytes)",
        },
      },
    ]);

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            {
              op: "row.upserted",
              row: {
                rowId: 2,
                kind: "timelineMarker",
                marker: { type: "retryNotice", attempt: 2, reasonCode: "rate_limit" },
              },
            },
            {
              op: "row.upserted",
              row: {
                rowId: 3,
                kind: "timelineMarker",
                marker: {
                  type: "goalVerify",
                  iteration: 1,
                  outcome: "failed",
                  detail: "Tests failed",
                },
              },
            },
            {
              op: "row.appended",
              row: {
                rowId: 7,
                kind: "hookInvocation",
                hookEventName: "PreToolUse",
                state: "failed",
                executions: [
                  {
                    didExecute: true,
                    state: "failed",
                    outcome: "blocked",
                    displayName: "lint-guard",
                    blockReason: "Disallowed command",
                  },
                ],
              },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-8",
        item: {
          id: "zcode-row-3",
          type: "notification",
          level: "error",
          message: "Goal verification: failed - Tests failed",
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-8",
        item: {
          id: "zcode-row-7",
          type: "notification",
          level: "warning",
          message: "PreToolUse hook blocked: lint-guard (Disallowed command)",
        },
      },
    ]);
  });

  it("emits error timeline items when phase is error without an active turn, without duplicating turn_failed errors", () => {
    const resumed = createV4SessionProjection("paseo-sess-9");
    expect(
      resumed.applyWireFrame(
        completeFrame("sub-1", 0, 5, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-1",
            logEpoch: "epoch-1",
            seq: 5,
            revision: 2,
            control: {
              phase: "error",
              lastError: { code: "provider_error", message: "Upstream 503" },
            },
            rows: {
              window: [{ rowId: 1, kind: "userInput", text: "Hello", origin: "realUser" }],
            },
          },
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-9",
        item: { id: "zcode-row-1", type: "user_message", text: "Hello" },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-9",
        item: { id: "zcode-error-5", type: "error", message: "Upstream 503" },
      },
    ]);

    // Repeated state.updated with the same error does not duplicate the error item.
    expect(
      resumed.applyWireFrame(
        completeFrame("sub-1", 5, 6, {
          kind: "deltas",
          deltas: [
            {
              op: "state.updated",
              patch: {
                control: {
                  phase: "error",
                  lastError: { code: "provider_error", message: "Upstream 503" },
                },
              },
            },
          ],
        }),
      ),
    ).toEqual([]);

    // Active running turn failing emits session.turn failed only (Paseo adds the error item itself).
    expect(
      resumed.applyWireFrame(
        completeFrame("sub-1", 6, 7, {
          kind: "deltas",
          deltas: [
            { op: "state.updated", patch: { control: { phase: "running" } } },
            {
              op: "state.updated",
              patch: {
                control: {
                  phase: "error",
                  lastError: { code: "rate_limit", message: "Quota exceeded" },
                },
              },
            },
          ],
        }),
      ),
    ).toEqual([
      { type: "session.turn", sessionId: "paseo-sess-9", turnId: "zcode-turn-1", state: "started" },
      {
        type: "session.turn",
        sessionId: "paseo-sess-9",
        turnId: "zcode-turn-1",
        state: "failed",
        error: { code: "rate_limit", message: "Quota exceeded" },
      },
    ]);

    // history: "skip" does not emit historical snapshot errors.
    const skipped = createV4SessionProjection("paseo-sess-10", false);
    expect(
      skipped.applyWireFrame(
        completeFrame("sub-1", 0, 3, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "z-sess-1",
            logEpoch: "epoch-1",
            seq: 3,
            revision: 1,
            control: {
              phase: "error",
              lastError: { code: "provider_error", message: "Old error" },
            },
            rows: { window: [] },
          },
        }),
      ),
    ).toEqual([]);
  });

  it("tracks subagent descriptors from snapshots, deltas, and rows while preserving sticky metadata", () => {
    const projection = createV4SessionProjection("paseo-sess-11", true);
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "z-sess-1",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          subagents: {
            revision: 1,
            childSessionIds: ["child-ended-1"],
            running: [],
            ended: [
              {
                childSessionId: "child-ended-1",
                toolCallId: "tc-ended-1",
                subagentType: "Explore",
                title: "Inspect repo",
                status: "success",
              },
            ],
          },
          rows: {
            window: [
              {
                rowId: 1,
                kind: "toolCall",
                toolCallId: "tc-live-1",
                toolName: "Agent",
                status: "running",
                input: { subagent_type: "Plan", description: "Draft migration plan" },
              },
            ],
          },
        },
      }),
    );

    expect(projection.getSubagents()).toEqual([
      {
        childSessionId: "child-ended-1",
        toolCallId: "tc-ended-1",
        title: "Explore",
        description: "Inspect repo",
        status: "completed",
      },
    ]);

    projection.applyWireFrame(
      completeFrame("sub-1", 1, 2, {
        kind: "deltas",
        deltas: [
          {
            op: "row.appended",
            row: {
              rowId: 2,
              kind: "subagent",
              parentToolCallId: "tc-live-1",
              subagentType: "Plan",
              status: "running",
              summaryText: "Plan",
              childSessionId: "child-live-1",
            },
          },
          {
            op: "state.updated",
            patch: {
              subagents: {
                revision: 2,
                childSessionIds: ["child-ended-1", "child-live-1"],
                running: [
                  {
                    childSessionId: "child-live-1",
                    toolCallId: "tc-live-1",
                    subagentType: "Plan",
                    title: "Draft migration plan",
                    status: "running",
                  },
                ],
                ended: [
                  {
                    childSessionId: "child-ended-1",
                    subagentType: "Explore",
                    title: "Inspect repo",
                    status: "success",
                  },
                ],
              },
            },
          },
        ],
      }),
    );

    expect(projection.getSubagents()).toEqual([
      {
        childSessionId: "child-ended-1",
        toolCallId: "tc-ended-1",
        title: "Explore",
        description: "Inspect repo",
        status: "completed",
      },
      {
        childSessionId: "child-live-1",
        toolCallId: "tc-live-1",
        title: "Plan",
        description: "Draft migration plan",
        status: "running",
      },
    ]);

    // When ZCode moves the child to ended without repeating toolCallId, sticky metadata stays intact.
    projection.applyWireFrame(
      completeFrame("sub-1", 2, 3, {
        kind: "deltas",
        deltas: [
          {
            op: "state.updated",
            patch: {
              subagents: {
                revision: 3,
                childSessionIds: ["child-ended-1", "child-live-1"],
                running: [],
                ended: [
                  {
                    childSessionId: "child-ended-1",
                    subagentType: "Explore",
                    title: "Inspect repo",
                    status: "success",
                  },
                  {
                    childSessionId: "child-live-1",
                    subagentType: "Plan",
                    title: "Plan",
                    status: "cancelled",
                  },
                ],
              },
            },
          },
        ],
      }),
    );

    expect(projection.getSubagents()).toEqual([
      {
        childSessionId: "child-ended-1",
        toolCallId: "tc-ended-1",
        title: "Explore",
        description: "Inspect repo",
        status: "completed",
      },
      {
        childSessionId: "child-live-1",
        toolCallId: "tc-live-1",
        title: "Plan",
        description: "Draft migration plan",
        status: "canceled",
      },
    ]);
  });

  it("ignores already-ended snapshot subagents when history is skipped unless they resume", () => {
    const projection = createV4SessionProjection("paseo-sess-12", false);
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "z-sess-1",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: {
            phase: "error",
            lastError: { code: "upstream", message: "Last failure" },
          },
          subagents: {
            revision: 1,
            childSessionIds: ["child-old", "child-running"],
            running: [
              {
                childSessionId: "child-running",
                toolCallId: "tc-running",
                subagentType: "Explore",
                title: "Explore",
                status: "running",
              },
            ],
            ended: [
              {
                childSessionId: "child-old",
                toolCallId: "tc-old",
                subagentType: "Explore",
                title: "Old search",
                status: "success",
              },
            ],
          },
          rows: { window: [] },
        },
      }),
    );

    expect(projection.getState().lastErrorMessage).toBe("Last failure");
    expect(projection.getSubagents()).toEqual([
      {
        childSessionId: "child-running",
        toolCallId: "tc-running",
        title: "Explore",
        status: "running",
      },
    ]);

    // Subsequent patches repeating the historical ended child still omit it, while a new child appears.
    projection.applyWireFrame(
      completeFrame("sub-1", 1, 2, {
        kind: "deltas",
        deltas: [
          {
            op: "state.updated",
            patch: {
              subagents: {
                revision: 2,
                childSessionIds: ["child-old", "child-running", "child-new"],
                running: [
                  {
                    childSessionId: "child-running",
                    toolCallId: "tc-running",
                    subagentType: "Explore",
                    title: "Explore",
                    status: "running",
                  },
                ],
                ended: [
                  {
                    childSessionId: "child-old",
                    toolCallId: "tc-old",
                    subagentType: "Explore",
                    title: "Old search",
                    status: "success",
                  },
                  {
                    childSessionId: "child-new",
                    toolCallId: "tc-new",
                    subagentType: "General",
                    title: "Fast check",
                    status: "failed",
                  },
                ],
              },
            },
          },
        ],
      }),
    );

    expect(projection.getSubagents()).toEqual([
      {
        childSessionId: "child-running",
        toolCallId: "tc-running",
        title: "Explore",
        status: "running",
      },
      {
        childSessionId: "child-new",
        toolCallId: "tc-new",
        title: "General",
        description: "Fast check",
        status: "failed",
      },
    ]);

    // If a skipped historical child resumes running later, it becomes visible.
    projection.applyWireFrame(
      completeFrame("sub-1", 2, 3, {
        kind: "deltas",
        deltas: [
          {
            op: "state.updated",
            patch: {
              subagents: {
                revision: 3,
                childSessionIds: ["child-old", "child-running", "child-new"],
                running: [
                  {
                    childSessionId: "child-old",
                    toolCallId: "tc-old",
                    subagentType: "Explore",
                    title: "Old search",
                    status: "running",
                  },
                ],
                ended: [],
              },
            },
          },
        ],
      }),
    );

    expect(projection.getSubagents()).toEqual([
      {
        childSessionId: "child-running",
        toolCallId: "tc-running",
        title: "Explore",
        status: "running",
      },
      {
        childSessionId: "child-new",
        toolCallId: "tc-new",
        title: "General",
        description: "Fast check",
        status: "failed",
      },
      {
        childSessionId: "child-old",
        toolCallId: "tc-old",
        title: "Explore",
        description: "Old search",
        status: "running",
      },
    ]);
  });

  it("projects mailbox userInput rows as user_message in subsession projections", () => {
    const childProjection = createV4SessionProjection("child-1", true, false, true);
    expect(
      childProjection.applyWireFrame(
        completeFrame("sub-child", 0, 1, {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "child-1",
            logEpoch: "epoch-1",
            seq: 1,
            revision: 1,
            control: { phase: "running" },
            rows: {
              window: [
                {
                  rowId: 3,
                  kind: "userInput",
                  text: "Inspect the directory",
                  origin: "mailbox",
                },
              ],
            },
          },
        }),
      ),
    ).toEqual([
      {
        type: "session.turn",
        sessionId: "child-1",
        turnId: "zcode-turn-1",
        state: "started",
      },
      {
        type: "timeline.item",
        sessionId: "child-1",
        item: {
          id: "zcode-row-3",
          type: "user_message",
          text: "Inspect the directory",
        },
      },
    ]);
  });

  it("rejects a frame that passed assembly but does not match the conversation frame schema", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, { kind: "snapshot", snapshot: snapshot(1, []) }),
    );
    const error = applyError(projection, {
      wireVersion: 3,
      kind: "complete",
      deliveryKind: "online",
      logicalFrameId: "frame-2",
      logicalFrameOrdinal: 2,
      topic: "conversation/z-sess-1",
      subscriptionId: "sub-1",
      frame: {
        topic: "conversation/z-sess-1",
        subscriptionId: "sub-1",
        fromSeq: 1,
        toSeq: 2,
        sentAt: 1_700_000_000_000,
        payload: { kind: "deltbs", deltas: [] },
      },
    });
    expect(error.reason).toBe("invalidPayload");
    expect(error.deliveryKind).toBe("online");
    expect(error.logicalFrameId).toBe("frame-2");
    expect(error.logicalFrameOrdinal).toBe(2);
    expect(error.message).toContain(
      "ZCode conversation frame frame-2 (ordinal 2, online) does not match the V4 " +
        "conversation frame schema",
    );
    expect(projection.getState().seq).toBe(1);
  });

  it("rejects deltas that skip seq and keeps the applied state until a snapshot replaces it", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: snapshot(1, [{ rowId: 1, kind: "assistantText", text: "Hello" }], {
          phase: "running",
        }),
      }),
    );
    const error = applyError(
      projection,
      completeFrame("sub-1", 3, 4, {
        kind: "deltas",
        deltas: [{ op: "row.delta", rowId: 1, path: "text", append: "!" }],
      }),
    );
    expect(error).toMatchObject({
      name: "ZCodeFrameGapError",
      reason: "seqGap",
      deliveryKind: "online",
      logicalFrameId: "frame-4",
      logicalFrameOrdinal: 4,
      fromSeq: 3,
      seq: 1,
    });
    expect(error.message).toBe(
      "ZCode conversation frame frame-4 (ordinal 4, online) does not follow the applied " +
        "conversation state: its deltas start at seq 3 but the applied state ends at seq 1",
    );
    expect(projection.getState().seq).toBe(1);
    // The snapshot carries the text the lost frames held, so it extends what was emitted.
    expect(
      projection.applyWireFrame(
        completeFrame(
          "sub-1",
          0,
          5,
          {
            kind: "snapshot",
            snapshot: snapshot(5, [{ rowId: 1, kind: "assistantText", text: "Hello there" }], {
              phase: "running",
            }),
          },
          "recovery",
        ),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-1", type: "assistant_message", text: "Hello there" },
      },
    ]);
    expect(projection.getState().seq).toBe(5);
  });

  it("rejects deltas that arrive before any snapshot", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    const error = applyError(
      projection,
      completeFrame("sub-1", 0, 1, { kind: "deltas", deltas: [] }),
    );
    expect(error).toMatchObject({ reason: "seqGap", fromSeq: 0, seq: null });
    expect(error.message).toBe(
      "ZCode conversation frame frame-1 (ordinal 1, initial) does not follow the applied " +
        "conversation state: its deltas start at seq 0 but no snapshot was applied",
    );
    expect(projection.getState().seq).toBe(0);
  });

  it("drops late and duplicate deltas without reporting a gap", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 2, { kind: "snapshot", snapshot: snapshot(2, []) }),
    );
    // ZCode numbers frames independently of seq, so a late frame can carry a higher ordinal.
    const late = {
      wireVersion: 3,
      kind: "complete",
      deliveryKind: "online",
      logicalFrameId: "frame-3",
      logicalFrameOrdinal: 3,
      topic: "conversation/z-sess-1",
      subscriptionId: "sub-1",
      frame: {
        topic: "conversation/z-sess-1",
        subscriptionId: "sub-1",
        fromSeq: 1,
        toSeq: 2,
        sentAt: 1_700_000_000_000,
        payload: { kind: "deltas", deltas: [] },
      },
    };
    expect(projection.applyWireFrame(late)).toEqual([]);
    expect(projection.getState().seq).toBe(2);
  });

  it("emits only the rows that a replacement snapshot adds or changes", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    const user = { rowId: 1, kind: "userInput", text: "Hello", origin: "realUser" };
    const notice = {
      rowId: 2,
      kind: "timelineMarker",
      marker: { type: "modelChange", toProvider: "zai", toModel: "GLM-5.3-Flash" },
    };
    const compaction = {
      rowId: 3,
      kind: "timelineMarker",
      marker: { type: "compact", origin: "auto", status: "running" },
    };
    const answer = { rowId: 4, kind: "assistantText", text: "Hi", state: "complete" };
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: snapshot(1, [user, notice, compaction, answer]),
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-1", type: "user_message", text: "Hello" },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: rowToTimelineItem(conversationRowSchema.parse(notice)),
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: {
          id: "zcode-row-3",
          type: "compaction",
          status: "loading",
          trigger: "auto",
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-4", type: "assistant_message", text: "Hi" },
      },
    ]);

    const call = conversationRowSchema.parse({
      rowId: 5,
      kind: "toolCall",
      toolCallId: "call-1",
      toolName: "Read",
      status: "success",
      inputText: '{"path":"a.ts"}',
    });
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 3, {
          kind: "snapshot",
          snapshot: snapshot(3, [user, notice, compaction, { ...answer, text: "Hi there" }, call]),
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-4", type: "assistant_message", text: "Hi there" },
      },
      { type: "timeline.item", sessionId: "paseo-sess-1", item: rowToTimelineItem(call) },
    ]);
  });

  it("keeps rows of a replacement snapshot unemitted when the initial history was skipped", () => {
    const projection = createV4SessionProjection("paseo-sess-1", false);
    const user = { rowId: 1, kind: "userInput", text: "Hello", origin: "realUser" };
    const answer = { rowId: 2, kind: "assistantText", text: "Hi", state: "complete" };
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, { kind: "snapshot", snapshot: snapshot(1, [user, answer]) }),
      ),
    ).toEqual([]);
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "snapshot",
          snapshot: snapshot(2, [user, answer]),
        }),
      ),
    ).toEqual([]);
  });
});
