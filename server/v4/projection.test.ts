import { describe, expect, it } from "vitest";
import { createV4SessionProjection, mapPermissionResponseToV4Answer } from "./projection";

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
    const actions = [
      { id: "allow_once", label: "Allow once", behavior: "allow" as const },
      { id: "reject_once", label: "Deny", behavior: "deny" as const },
    ];

    expect(
      mapPermissionResponseToV4Answer("int-1", actions, {
        behavior: "allow",
        selectedActionId: "allow_once",
      }),
    ).toEqual({
      interactionId: "int-1",
      answer: { optionId: "allow_once", action: "accept" },
    });

    expect(
      mapPermissionResponseToV4Answer("int-1", actions, {
        behavior: "deny",
        message: "Not safe",
      }),
    ).toEqual({
      interactionId: "int-1",
      answer: { optionId: "reject_once", freeText: "Not safe", action: "decline" },
    });
  });
});
