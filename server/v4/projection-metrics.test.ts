import { describe, expect, it } from "vitest";
import { createV4SessionProjection } from "./projection";
import { completeFrame } from "./projection-fixtures";

// The separators are escapes because the editing tools of this workspace turn the
// characters themselves into ASCII.
function tokenLine(input: string, output: string): string {
  return `${input} \u2191 \u00B7 ${output} \u2193`;
}

describe("V4 projection metrics", () => {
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
                  contextWindow: {
                    usedTokens: 100_154,
                    maxTokens: 200_000,
                    autoCompactThresholdTokens: null,
                    cache: { inputTokens: 100_000, cacheReadTokens: 70_000, cacheWriteTokens: 0 },
                  },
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
        usage: {
          inputTokens: 257_021,
          cachedInputTokens: 160_064,
          outputTokens: 154,
          contextWindowUsedTokens: 100_154,
          contextWindowMaxTokens: 200_000,
        },
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [
          { label: "Tokens", value: tokenLine("97.0K", "154") },
          { label: "Cache (last reply)", value: "70%", tone: "ok" },
        ],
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
        metrics: [{ label: "Tokens", value: tokenLine("35.0K", "60") }],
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
    ]);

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
        metrics: [{ label: "Tokens", value: tokenLine("35.5K", "69") }],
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
        metrics: [{ label: "Tokens", value: tokenLine("125", "30") }],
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

  it("reports the cache hit of every model reply, through canceled and failed turns", () => {
    const projection = createV4SessionProjection("paseo-sess-1", false, true);
    const cumulative = { inputTokens: 1000, outputTokens: 10, cacheReadTokens: 400 };
    function reply(cache?: { inputTokens: number; cacheReadTokens: number }) {
      return {
        contextWindow: {
          usedTokens: 1000,
          maxTokens: 200_000,
          autoCompactThresholdTokens: null,
          ...(cache ? { cache: { ...cache, cacheWriteTokens: 0 } } : {}),
        },
        cumulative,
      };
    }
    function sessionMetricRows(deltas: Array<Record<string, unknown>>, toSeq: number) {
      return projection
        .applyWireFrame(completeFrame("sub-1", toSeq - 1, toSeq, { kind: "deltas", deltas }))
        .flatMap((event) => (event.type === "session.metrics" ? [event.metrics] : []));
    }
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
        },
      }),
    );
    const tokens = { label: "Tokens", value: tokenLine("600", "10") };

    expect(
      sessionMetricRows(
        [
          {
            op: "row.appended",
            row: { rowId: 1, kind: "turnHeader", state: "running", sourceCommandId: "turn-1" },
          },
          { op: "state.updated", patch: { control: { phase: "running" } } },
          {
            op: "state.updated",
            patch: { usage: reply({ inputTokens: 1000, cacheReadTokens: 200 }) },
          },
          {
            op: "state.updated",
            patch: { usage: reply({ inputTokens: 1000, cacheReadTokens: 900 }) },
          },
          {
            op: "state.updated",
            patch: {
              usage: reply({ inputTokens: 1000, cacheReadTokens: 300 }),
              control: { phase: "completedInterrupted" },
            },
          },
        ],
        2,
      ),
    ).toEqual([
      [tokens, { label: "Cache (last reply)", value: "20%" }],
      [tokens, { label: "Cache (last reply)", value: "90%", tone: "ok" }],
      [tokens, { label: "Cache (last reply)", value: "30%" }],
    ]);

    expect(
      sessionMetricRows(
        [
          {
            op: "row.appended",
            row: { rowId: 2, kind: "turnHeader", state: "running", sourceCommandId: "turn-2" },
          },
          { op: "state.updated", patch: { control: { phase: "running" } } },
          {
            op: "state.updated",
            patch: {
              usage: reply({ inputTokens: 1000, cacheReadTokens: 800 }),
              control: { phase: "error", error: { message: "Model request failed" } },
            },
          },
        ],
        3,
      ),
    ).toEqual([[tokens, { label: "Cache (last reply)", value: "80%", tone: "ok" }]]);

    // A finished compaction reports the context window without the cache of a reply.
    expect(sessionMetricRows([{ op: "state.updated", patch: { usage: reply() } }], 4)).toEqual([
      [tokens],
    ]);
  });

  it("restores the cache hit of the last reply when a restarted runtime reopens the session", () => {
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
              contextWindow: {
                usedTokens: 1200,
                maxTokens: 200_000,
                autoCompactThresholdTokens: null,
                cache: { inputTokens: 1000, cacheReadTokens: 600, cacheWriteTokens: 200 },
              },
              cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
            },
            rows: { window: [] },
          },
        }),
      ),
    ).toEqual([
      {
        type: "session.usage",
        sessionId: "paseo-sess-1",
        usage: {
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          contextWindowUsedTokens: 1200,
          contextWindowMaxTokens: 200_000,
        },
      },
      {
        type: "session.metrics",
        sessionId: "paseo-sess-1",
        metrics: [{ label: "Cache (last reply)", value: "60%", tone: "ok" }],
      },
    ]);
  });
});
