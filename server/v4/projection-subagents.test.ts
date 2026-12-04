import { describe, expect, it } from "vitest";
import { createV4SessionProjection } from "./projection";
import { completeFrame } from "./projection-fixtures";

describe("V4 projection subagent state", () => {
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
});
