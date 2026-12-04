import { describe, expect, it } from "vitest";
import { createV4SessionProjection } from "./projection";
import { completeFrame, snapshot } from "./projection-fixtures";
import { conversationRowSchema } from "./rows";
import { rowToTimelineItem } from "./timeline";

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
