import { describe, expect, it } from "vitest";
import { createV4SessionProjection } from "./projection";
import { completeFrame, snapshot } from "./projection-fixtures";

describe("createV4SessionProjection", () => {
  it("names the tool calls of the open turn as canceled, as ZCode does once it opens a session again", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    // The call of the earlier turn is left alone: Paseo merges an item into a card of its own
    // turn only, and a call moved to the background outlives its turn.
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: snapshot(
          1,
          [
            { rowId: 1, kind: "turnHeader", state: "completedSuccess" },
            {
              rowId: 2,
              kind: "toolCall",
              toolCallId: "tc-old",
              toolName: "Bash",
              status: "running",
              backgrounded: true,
            },
            { rowId: 3, kind: "turnHeader", state: "running" },
            { rowId: 4, kind: "toolCall", toolCallId: "tc-1", toolName: "Bash", status: "running" },
            {
              rowId: 5,
              kind: "toolCall",
              toolCallId: "tc-2",
              toolName: "Read",
              status: "pendingApproval",
            },
            { rowId: 6, kind: "toolCall", toolCallId: "tc-3", toolName: "Bash", status: "success" },
          ],
          { phase: "running" },
        ),
      }),
    );

    expect(projection.endOpenToolCalls()).toEqual([
      {
        id: "zcode-row-4",
        type: "tool_call",
        callId: "tc-1",
        name: "Bash",
        status: "canceled",
        error: null,
        detail: { type: "shell", command: "" },
        metadata: { zcodeStatus: "cancelled" },
      },
      {
        id: "zcode-row-5",
        type: "tool_call",
        callId: "tc-2",
        name: "Read",
        status: "canceled",
        error: null,
        detail: { type: "read", filePath: "" },
        metadata: { zcodeStatus: "cancelled" },
      },
    ]);

    // Once the turn ended, Paseo would show what is sent for it as a card of another turn.
    projection.applyWireFrame(
      completeFrame("sub-1", 1, 2, {
        kind: "deltas",
        deltas: [{ op: "state.updated", patch: { control: { phase: "completedSuccess" } } }],
      }),
    );
    expect(projection.endOpenToolCalls()).toEqual([]);
  });

  it("still cancels open tool calls when the active turn header scrolled out of the tail window", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: snapshot(
          1,
          [
            {
              rowId: 70,
              kind: "toolCall",
              toolCallId: "tc-tail",
              toolName: "Bash",
              status: "running",
            },
          ],
          { phase: "running" },
        ),
      }),
    );

    expect(projection.endOpenToolCalls()).toEqual([
      {
        id: "zcode-row-70",
        type: "tool_call",
        callId: "tc-tail",
        name: "Bash",
        status: "canceled",
        error: null,
        detail: { type: "shell", command: "" },
        metadata: { zcodeStatus: "cancelled" },
      },
    ]);
  });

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

  /** The timeline items of events with their time, null for none, so that both read the same. */
  function timelineItems(
    events: ReturnType<ReturnType<typeof createV4SessionProjection>["applyWireFrame"]>,
  ) {
    return events.flatMap((event) =>
      event.type === "timeline.item"
        ? [{ timestamp: event.timestamp ?? null, item: event.item }]
        : [],
    );
  }

  it("gives the items of a first replay snapshot the time ZCode created their rows at", () => {
    const projection = createV4SessionProjection("paseo-1", true, false);

    const events = projection.applyWireFrame(
      completeFrame("sub-1", 0, 2, {
        kind: "snapshot",
        snapshot: snapshot(2, [
          {
            rowId: 1,
            kind: "userInput",
            text: "Inspect the directory",
            createdAt: 1_700_000_000_000,
          },
          { rowId: 2, kind: "assistantText", text: "Looking.", createdAt: 1_700_000_000_500 },
          { rowId: 3, kind: "reasoning", text: "Where to start" },
        ]),
      }),
    );

    expect(timelineItems(events)).toEqual([
      {
        timestamp: "2023-11-14T22:13:20.000Z",
        item: { id: "zcode-row-1", type: "user_message", text: "Inspect the directory" },
      },
      {
        timestamp: "2023-11-14T22:13:20.500Z",
        item: { id: "zcode-row-2", type: "assistant_message", text: "Looking." },
      },
      { timestamp: null, item: { id: "zcode-row-3", type: "reasoning", text: "Where to start" } },
    ]);
  });

  it("gives the rows a later snapshot resends no time", () => {
    const projection = createV4SessionProjection("paseo-1", true, false);
    const row = { rowId: 1, kind: "userInput", text: "Inspect the directory" };
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, { kind: "snapshot", snapshot: snapshot(1, [row]) }),
    );

    const events = projection.applyWireFrame(
      completeFrame(
        "sub-1",
        1,
        2,
        { kind: "snapshot", snapshot: snapshot(2, [{ ...row, text: "Look again" }]) },
        "recovery",
      ),
    );

    expect(timelineItems(events)).toEqual([
      { timestamp: null, item: { id: "zcode-row-1", type: "user_message", text: "Look again" } },
    ]);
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

  describe("a recovery snapshot that ends the active turn", () => {
    function summarize(
      events: ReturnType<ReturnType<typeof createV4SessionProjection>["applyWireFrame"]>,
    ): unknown[] {
      return events.flatMap((event): unknown[] => {
        if (event.type === "session.turn") {
          return [{ turn: event.state, turnId: event.turnId, metrics: event.metrics ?? [] }];
        }
        if (event.type === "timeline.item") {
          const { item } = event;
          return [
            item.type === "tool_call"
              ? { item: item.callId, status: item.status }
              : { item: item.type },
          ];
        }
        return [];
      });
    }

    it("sends the rows the gap hid within the turn before ending it", () => {
      const projection = createV4SessionProjection("paseo-1", false, true);
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: snapshot(1, [], { phase: "draft" }),
        }),
      );
      const header = { rowId: 1, kind: "turnHeader", startedAt: 1000, sourceCommandId: "cmd-1" };
      const tool = {
        rowId: 2,
        kind: "toolCall",
        toolCallId: "tc-1",
        toolName: "Bash",
        input: { command: "echo hi" },
      };
      const agent = {
        rowId: 3,
        kind: "toolCall",
        toolCallId: "sub-call-1",
        toolName: "Agent",
        input: { description: "Find it", subagent_type: "Explore" },
      };
      const subagent = {
        rowId: 4,
        kind: "subagent",
        parentToolCallId: "sub-call-1",
        subagentType: "Explore",
        childSessionId: "child-1",
      };
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            { op: "row.appended", row: { ...header, state: "running" } },
            { op: "state.updated", patch: { revision: 2, control: { phase: "running" } } },
            { op: "row.appended", row: { ...tool, status: "running" } },
            { op: "row.appended", row: { ...agent, status: "running" } },
            { op: "row.appended", row: { ...subagent, status: "running", summaryText: "" } },
          ],
        }),
      );

      const events = projection.applyWireFrame(
        completeFrame(
          "sub-1",
          0,
          10,
          {
            kind: "snapshot",
            snapshot: snapshot(10, [
              { ...header, state: "completedSuccess", endedAt: 2500, activeMs: 1200 },
              { ...tool, status: "success", output: { text: "hi" } },
              { ...agent, status: "success" },
              { ...subagent, status: "success", summaryText: "Found answer" },
              { rowId: 5, kind: "assistantText", text: "All done!", state: "complete" },
            ]),
          },
          "recovery",
        ),
      );

      expect(summarize(events)).toEqual([
        { item: "tc-1", status: "completed" },
        { item: "sub-call-1", status: "completed" },
        { item: "assistant_message" },
        {
          turn: "completed",
          turnId: "cmd-1",
          metrics: [
            { label: "Elapsed", value: "1.5s" },
            { label: "Active", value: "1.2s" },
          ],
        },
      ]);
    });

    it("ends the turn the gap finished and starts the one it began, each with its own measures", () => {
      const projection = createV4SessionProjection("paseo-1", false, true);
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: snapshot(1, [], { phase: "draft" }),
        }),
      );
      const turnA = { rowId: 1, kind: "turnHeader", startedAt: 1000, sourceCommandId: "cmd-A" };
      const turnB = { rowId: 5, kind: "turnHeader", startedAt: 5000, sourceCommandId: "cmd-B" };
      const toolA = {
        rowId: 2,
        kind: "toolCall",
        toolCallId: "tc-A",
        toolName: "Bash",
        startedAt: 1100,
        endedAt: 1900,
      };
      const toolB = {
        rowId: 6,
        kind: "toolCall",
        toolCallId: "tc-B",
        toolName: "Bash",
        startedAt: 5100,
        endedAt: 5300,
      };
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            { op: "row.appended", row: { ...turnA, state: "running" } },
            { op: "state.updated", patch: { revision: 2, control: { phase: "running" } } },
          ],
        }),
      );

      const crossing = projection.applyWireFrame(
        completeFrame(
          "sub-1",
          0,
          10,
          {
            kind: "snapshot",
            snapshot: snapshot(
              10,
              [
                {
                  ...turnA,
                  state: "completedSuccess",
                  endedAt: 3000,
                  activeMs: 1500,
                  historyRoundCount: 3,
                },
                { ...toolA, status: "success" },
                { rowId: 3, kind: "assistantText", text: "A done", state: "complete" },
                { ...turnB, state: "running" },
                { ...toolB, status: "success" },
              ],
              { phase: "running" },
            ),
          },
          "recovery",
        ),
      );
      const finishing = projection.applyWireFrame(
        completeFrame("sub-1", 10, 11, {
          kind: "deltas",
          deltas: [
            {
              op: "row.upserted",
              row: {
                ...turnB,
                state: "completedSuccess",
                endedAt: 5500,
                activeMs: 400,
                historyRoundCount: 1,
              },
            },
            {
              op: "state.updated",
              patch: { revision: 11, control: { phase: "completedSuccess" } },
            },
          ],
        }),
      );

      expect(summarize(crossing)).toEqual([
        { item: "tc-A", status: "completed" },
        { item: "assistant_message" },
        {
          turn: "completed",
          turnId: "cmd-A",
          metrics: [
            { label: "Elapsed", value: "2.0s" },
            { label: "Active", value: "1.5s" },
            { label: "Steps", value: "3" },
            { label: "Tool time", value: "0.8s" },
          ],
        },
        { turn: "started", turnId: "cmd-B", metrics: [] },
        { item: "tc-B", status: "completed" },
      ]);
      expect(summarize(finishing)).toEqual([
        {
          turn: "completed",
          turnId: "cmd-B",
          metrics: [
            { label: "Elapsed", value: "0.5s" },
            { label: "Active", value: "0.4s" },
            { label: "Tool time", value: "0.2s" },
          ],
        },
      ]);
    });

    it("takes the tool time ZCode measured for the turn over the calls still in its window", () => {
      const projection = createV4SessionProjection("paseo-1", false, true);
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: snapshot(1, [], { phase: "draft" }),
        }),
      );
      const header = { rowId: 1, kind: "turnHeader", startedAt: 1000, sourceCommandId: "cmd-1" };
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "deltas",
          deltas: [
            { op: "row.appended", row: { ...header, state: "running" } },
            { op: "state.updated", patch: { revision: 2, control: { phase: "running" } } },
          ],
        }),
      );

      const events = projection.applyWireFrame(
        completeFrame("sub-1", 2, 3, {
          kind: "deltas",
          deltas: [
            {
              op: "row.appended",
              row: {
                rowId: 2,
                kind: "toolCall",
                toolCallId: "tc-1",
                toolName: "Bash",
                status: "success",
                startedAt: 1100,
                endedAt: 1200,
              },
            },
            {
              op: "row.upserted",
              row: { ...header, state: "completedSuccess", endedAt: 9000, toolDurationMs: 4000 },
            },
            { op: "state.updated", patch: { revision: 3, control: { phase: "completedSuccess" } } },
          ],
        }),
      );

      expect(summarize(events)).toEqual([
        { item: "tc-1", status: "completed" },
        {
          turn: "completed",
          turnId: "cmd-1",
          metrics: [
            { label: "Elapsed", value: "8.0s" },
            { label: "Tool time", value: "4.0s" },
          ],
        },
      ]);
    });
  });
});
