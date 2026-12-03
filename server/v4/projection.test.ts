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

  it("projects ExitPlanMode tool calls into plan tool_call items with approval outcome", () => {
    const pending = conversationRowSchema.parse({
      rowId: 30,
      kind: "toolCall",
      toolCallId: "tc-plan-1",
      toolName: "ExitPlanMode",
      status: "pendingApproval",
      input: { plan: "# Plan\n1. Add tests\n2. Implement" },
      approvalInteractionId: "int-plan-1",
    });
    const approved = conversationRowSchema.parse({
      rowId: 30,
      kind: "toolCall",
      toolCallId: "tc-plan-1",
      toolName: "ExitPlanMode",
      status: "success",
      input: { plan: "# Plan\n1. Add tests\n2. Implement" },
    });
    const rejected = conversationRowSchema.parse({
      rowId: 31,
      kind: "toolCall",
      toolCallId: "tc-plan-2",
      toolName: "ExitPlanMode",
      status: "error",
      input: { plan: "# Rejected plan" },
      error: { code: "plan_rejected", message: "Needs revision" },
    });
    const cancelled = conversationRowSchema.parse({
      rowId: 32,
      kind: "toolCall",
      toolCallId: "tc-plan-3",
      toolName: "ExitPlanMode",
      status: "cancelled",
      input: { plan: "# Canceled plan" },
    });

    expect(rowToTimelineItem(pending)).toEqual({
      id: "zcode-row-30",
      type: "tool_call",
      callId: "tc-plan-1",
      name: "ExitPlanMode",
      status: "running",
      error: null,
      detail: { type: "plan", text: "# Plan\n1. Add tests\n2. Implement" },
      metadata: { zcodeStatus: "pendingApproval", approvalInteractionId: "int-plan-1" },
    });
    expect(rowToTimelineItem(approved)).toEqual({
      id: "zcode-row-30",
      type: "tool_call",
      callId: "tc-plan-1",
      name: "plan_approval",
      status: "completed",
      error: null,
      detail: { type: "plan", text: "# Plan\n1. Add tests\n2. Implement" },
      metadata: { zcodeStatus: "success", approved: true },
    });
    expect(rowToTimelineItem(rejected)).toEqual({
      id: "zcode-row-31",
      type: "tool_call",
      callId: "tc-plan-2",
      name: "plan_approval",
      status: "completed",
      error: null,
      detail: { type: "plan", text: "# Rejected plan" },
      metadata: { zcodeStatus: "error", approved: false },
    });
    expect(rowToTimelineItem(cancelled)).toEqual({
      id: "zcode-row-32",
      type: "tool_call",
      callId: "tc-plan-3",
      name: "plan_approval",
      status: "canceled",
      error: null,
      detail: { type: "plan", text: "# Canceled plan" },
      metadata: { zcodeStatus: "cancelled" },
    });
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
});

describe("rowToTimelineItem read tool gutter normalization", () => {
  it("strips ZCode cat -n line numbers from Read output and derives offset", () => {
    const row = conversationRowSchema.parse({
      rowId: 10,
      kind: "toolCall",
      toolCallId: "call-read-1",
      toolName: "Read",
      status: "success",
      input: { file_path: "/repo/src/index.ts" },
      output: { text: "1\timport a from 'a';\n2\t\n3\tconst x = 1;" },
    });

    expect(rowToTimelineItem(row)).toEqual({
      id: "zcode-row-10",
      type: "tool_call",
      callId: "call-read-1",
      name: "Read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/repo/src/index.ts",
        content: "import a from 'a';\n\nconst x = 1;",
        offset: 1,
      },
      metadata: { zcodeStatus: "success" },
    });
  });

  it("preserves explicit offset and limit and handles padded line numbers", () => {
    const row = conversationRowSchema.parse({
      rowId: 11,
      kind: "toolCall",
      toolCallId: "call-read-2",
      toolName: "read_file",
      status: "success",
      input: { file_path: "/repo/src/index.ts", offset: 41, limit: 2 },
      output: { text: "  41\tconst y = 2;\n  42\treturn y;" },
    });

    expect(rowToTimelineItem(row)).toEqual({
      id: "zcode-row-11",
      type: "tool_call",
      callId: "call-read-2",
      name: "read_file",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/repo/src/index.ts",
        content: "const y = 2;\nreturn y;",
        offset: 41,
        limit: 2,
      },
      metadata: { zcodeStatus: "success" },
    });
  });

  it("keeps trailing non-gutter notices while stripping numbered body lines", () => {
    const row = conversationRowSchema.parse({
      rowId: 12,
      kind: "toolCall",
      toolCallId: "call-read-3",
      toolName: "Read",
      status: "success",
      input: { file_path: "/repo/src/index.ts" },
      output: { text: "10\tline one\n11\tline two\n<system-reminder>truncated</system-reminder>" },
    });

    expect(rowToTimelineItem(row)).toEqual({
      id: "zcode-row-12",
      type: "tool_call",
      callId: "call-read-3",
      name: "Read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/repo/src/index.ts",
        content: "line one\nline two\n<system-reminder>truncated</system-reminder>",
        offset: 10,
      },
      metadata: { zcodeStatus: "success" },
    });
  });

  it("leaves non-gutter or non-sequential Read outputs untouched", () => {
    const rawRow = conversationRowSchema.parse({
      rowId: 13,
      kind: "toolCall",
      toolCallId: "call-read-4",
      toolName: "Read",
      status: "success",
      input: { file_path: "/repo/src/empty.txt" },
      output: {
        text: "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
      },
    });
    expect(rowToTimelineItem(rawRow)).toEqual({
      id: "zcode-row-13",
      type: "tool_call",
      callId: "call-read-4",
      name: "Read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/repo/src/empty.txt",
        content:
          "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
      },
      metadata: { zcodeStatus: "success" },
    });

    const truncatedRow = conversationRowSchema.parse({
      rowId: 14,
      kind: "toolCall",
      toolCallId: "call-read-5",
      toolName: "Read",
      status: "success",
      input: { file_path: "/repo/src/large.ts" },
      output: { text: "1\thead line\n...\n500\ttail line" },
    });
    expect(rowToTimelineItem(truncatedRow)).toEqual({
      id: "zcode-row-14",
      type: "tool_call",
      callId: "call-read-5",
      name: "Read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/repo/src/large.ts",
        content: "1\thead line\n...\n500\ttail line",
      },
      metadata: { zcodeStatus: "success" },
    });
  });
});
