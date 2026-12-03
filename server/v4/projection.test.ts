import { describe, expect, it } from "vitest";
import {
  conversationRowSchema,
  createV4SessionProjection,
  mapPermissionResponseToV4Answer,
  rowToTimelineItem,
} from "./projection";

function completeFrame(
  subscriptionId: string,
  fromSeq: number,
  toSeq: number,
  payload:
    | { kind: "snapshot"; snapshot: Record<string, unknown> }
    | { kind: "deltas"; deltas: Array<Record<string, unknown>> },
): unknown {
  return {
    wireVersion: 3,
    kind: "complete",
    deliveryKind: fromSeq === 0 ? "initial" : "online",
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

  it("maps Paseo permission responses to ZCode V4 resolveInteraction answers", () => {
    const request = {
      id: "int-1",
      name: "Bash",
      kind: "tool" as const,
      actions: [
        { id: "allow_once", label: "Allow once", behavior: "allow" as const },
        { id: "reject_once", label: "Deny", behavior: "deny" as const },
      ],
    };

    expect(
      mapPermissionResponseToV4Answer("int-1", request, {
        behavior: "allow",
        selectedActionId: "allow_once",
      }),
    ).toEqual({
      interactionId: "int-1",
      answer: { optionId: "allow_once", action: "accept" },
    });

    expect(
      mapPermissionResponseToV4Answer("int-1", request, {
        behavior: "deny",
        message: "Not safe",
      }),
    ).toEqual({
      interactionId: "int-1",
      answer: { optionId: "reject_once", freeText: "Not safe", action: "decline" },
    });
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

  it("answers plan approvals the way ZCode expects", () => {
    const request = { id: "int-plan", name: "ExitPlanMode", kind: "plan" as const };

    expect(
      mapPermissionResponseToV4Answer("int-plan", request, {
        behavior: "allow",
        selectedActionId: "implement",
      }),
    ).toEqual({
      interactionId: "int-plan",
      answer: { action: "accept", content: { answer: "approve" } },
    });
    expect(
      mapPermissionResponseToV4Answer("int-plan", request, {
        behavior: "deny",
        message: "Split step 1",
      }),
    ).toEqual({
      interactionId: "int-plan",
      answer: { action: "accept", content: { answer: "Split step 1" } },
    });
    expect(
      mapPermissionResponseToV4Answer("int-plan", request, {
        behavior: "deny",
        selectedActionId: "dismiss",
      }),
    ).toEqual({ interactionId: "int-plan", answer: { action: "decline" } });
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

  it("maps historical rows directly via rowToTimelineItem for older history pages", () => {
    const compactSuccess = conversationRowSchema.parse({
      rowId: 20,
      kind: "timelineMarker",
      marker: { type: "compact", origin: "manual", status: "success", tokensBefore: 64_000 },
    });
    const compactNoop = conversationRowSchema.parse({
      rowId: 21,
      kind: "timelineMarker",
      marker: { type: "compact", origin: "manual", status: "noop" },
    });
    const todoSuccess = conversationRowSchema.parse({
      rowId: 22,
      kind: "toolCall",
      toolCallId: "tc-h-1",
      toolName: "TodoWrite",
      status: "success",
      input: { todos: [{ content: "Verify history", status: "completed", priority: "high" }] },
    });

    expect(rowToTimelineItem(compactSuccess)).toEqual({
      id: "zcode-row-20",
      type: "compaction",
      status: "completed",
      trigger: "manual",
      preTokens: 64_000,
    });
    expect(rowToTimelineItem(compactNoop)).toBeNull();
    expect(rowToTimelineItem(todoSuccess)).toEqual({
      id: "zcode-row-22",
      type: "todo",
      items: [{ text: "Verify history", status: "completed", completed: true }],
    });
  });
});
