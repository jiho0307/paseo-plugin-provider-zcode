import { describe, expect, it } from "vitest";
import { createV4SessionProjection } from "./projection";
import { completeFrame, tokenLine } from "./projection-fixtures";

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
