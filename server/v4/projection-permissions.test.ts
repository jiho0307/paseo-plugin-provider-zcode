import { describe, expect, it } from "vitest";
import { createV4SessionProjection } from "./projection";
import { completeFrame } from "./projection-fixtures";

describe("V4 projection permissions", () => {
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
});
