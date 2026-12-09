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

  it("streams the summary ZCode appends to a subagent into its card", () => {
    const projection = createV4SessionProjection("paseo-sess-7");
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
              {
                rowId: 2,
                kind: "subagent",
                parentToolCallId: "tc-agent-1",
                subagentType: "Explore",
                status: "running",
                summaryText: "Found",
              },
            ],
          },
        },
      }),
    );

    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [{ op: "row.delta", rowId: 2, path: "summaryText", append: " 9 kinds" }],
        }),
      ),
    ).toEqual([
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
            log: "Found 9 kinds",
          },
          metadata: { zcodeStatus: "running" },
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
            childSessionId: "z-child-1",
            log: "Found 9 V4 row kinds",
          },
          metadata: { zcodeStatus: "running", zcodeChildSessionId: "z-child-1" },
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

    expect(
      projection
        .applyWireFrame(
          completeFrame("sub-1", 2, 3, {
            kind: "deltas",
            deltas: [
              { op: "state.updated", patch: { control: { phase: "completedSuccess" } } },
              {
                op: "row.appended",
                row: {
                  rowId: 3,
                  kind: "turnHeader",
                  origin: "backgroundResult",
                  originMeta: {
                    backgroundSource: "agent",
                    workId: "work-1",
                    title: "Inspect V4 rows",
                  },
                  state: "running",
                  sourceCommandId: "background-turn",
                },
              },
              { op: "state.updated", patch: { control: { phase: "running" } } },
              {
                op: "row.upserted",
                row: {
                  rowId: 2,
                  kind: "subagent",
                  parentToolCallId: "tc-agent-1",
                  subagentType: "Explore",
                  status: "success",
                  summaryText: "Found 9 V4 row kinds",
                  childSessionId: "z-child-1",
                },
              },
            ],
          }),
        )
        .map((event) => (event.type === "timeline.item" ? event.item.id : event.type)),
    ).toEqual(["session.turn", "session.turn", "zcode-row-3"]);

    const standaloneFailed = {
      rowId: 9,
      kind: "subagent",
      entityId: "sub-ent-9",
      subagentType: "Plan",
      status: "failed",
      summaryText: "Timed out",
    };
    const standalone = createV4SessionProjection("paseo-sess-12").applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "z-sess-1",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "running" },
          rows: { window: [standaloneFailed] },
        },
      }),
    );
    expect(
      standalone.flatMap((event) => (event.type === "timeline.item" ? [event.item] : [])),
    ).toEqual([
      {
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
      },
    ]);
  });
});
