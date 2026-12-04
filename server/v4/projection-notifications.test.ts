import { describe, expect, it } from "vitest";
import { createV4SessionProjection } from "./projection";
import { completeFrame, snapshot } from "./projection-fixtures";

describe("V4 projection notifications", () => {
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

  it("emits a notification again when its removed row ID is reused", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    const row = {
      rowId: 1,
      kind: "timelineMarker",
      marker: { type: "modelChange", toProvider: "zai", toModel: "GLM-5.3-Flash" },
    };
    const event = {
      type: "timeline.item",
      sessionId: "paseo-sess-1",
      item: {
        id: "zcode-row-1",
        type: "notification",
        level: "info",
        message: "Using zai/GLM-5.3-Flash",
      },
    };
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, { kind: "snapshot", snapshot: snapshot(1, [row]) }),
      ),
    ).toEqual([event]);
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [{ op: "row.upserted", row }],
        }),
      ),
    ).toEqual([]);
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 2, 3, {
          kind: "deltas",
          deltas: [
            { op: "row.removed", fromRowId: 1 },
            { op: "row.appended", row },
          ],
        }),
      ),
    ).toEqual([event]);
  });
});
