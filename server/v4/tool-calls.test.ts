import { expect, it } from "vitest";
import type { V4ToolCallRow } from "./rows";
import { mapToolCallRow } from "./tool-calls";

it("preserves Edit hunk ranges from the V4 tool output", () => {
  expect(
    mapToolCallRow(
      {
        rowId: 1,
        kind: "toolCall",
        toolCallId: "edit-1",
        toolName: "Edit",
        status: "success",
        input: { file_path: "example.ts", old_string: "before", new_string: "after" },
        output: {
          text: "Updated example.ts",
          display: {
            kind: "file_diff",
            filePath: "example.ts",
            structuredPatch: [
              {
                oldStart: 42,
                oldLines: 1,
                newStart: 42,
                newLines: 2,
                lines: ["-before", "+after", "+added"],
              },
              { oldStart: 68, oldLines: 1, newStart: 69, newLines: 1, lines: ["-old", "+new"] },
            ],
          },
        },
      },
      "zcode-row-1",
    ),
  ).toEqual({
    id: "zcode-row-1",
    type: "tool_call",
    callId: "edit-1",
    name: "Edit",
    status: "completed",
    error: null,
    detail: {
      type: "edit",
      filePath: "example.ts",
      oldString: "before",
      newString: "after",
      unifiedDiff: "@@ -42,1 +42,2 @@\n-before\n+after\n+added\n@@ -68,1 +69,1 @@\n-old\n+new",
    },
    metadata: { zcodeStatus: "success" },
  });
});

function detailOf(
  toolName: string,
  input: unknown,
  output: unknown,
  display?: V4ToolCallRow["display"],
) {
  const item = mapToolCallRow(
    {
      rowId: 1,
      kind: "toolCall",
      toolCallId: "call-1",
      toolName,
      status: "success",
      input,
      output,
      ...(display ? { display } : {}),
    },
    "zcode-row-1",
  );
  return item?.type === "tool_call" ? item.detail : null;
}

it("shows Skill calls as plain text named by the skill", () => {
  expect(detailOf("Skill", { skill: "pdf", args: "x.pdf" }, { text: "Loaded skill" })).toEqual({
    type: "plain_text",
    label: "pdf",
    text: "Loaded skill",
    icon: "sparkles",
  });
});

it("shows AskUserQuestion calls as the questions followed by ZCode's answer summary", () => {
  expect(
    detailOf(
      "AskUserQuestion",
      {
        questions: [
          { question: "Which color?", header: "Color", options: [] },
          { question: "Which size?", header: "Size", options: [] },
        ],
      },
      { text: 'User answered: "Which color?"="Blue"' },
    ),
  ).toEqual({
    type: "plain_text",
    label: "Color, Size",
    text: 'Which color?\nWhich size?\n\nUser answered: "Which color?"="Blue"',
    icon: "brain",
  });
});

it("shows TaskOutput calls with the task status and output from the display", () => {
  expect(
    detailOf(
      "TaskOutput",
      { task_id: "bg-1", block: true, timeout: 1000 },
      {
        text: "<status>completed</status>",
        display: {
          kind: "task_output",
          retrievalStatus: "success",
          taskStatus: "completed",
          output: "done",
        },
      },
    ),
  ).toEqual({
    type: "plain_text",
    label: "bg-1 (completed)",
    text: "done",
    icon: "square_terminal",
  });
  expect(
    detailOf(
      "TaskOutput",
      { task_id: "bg-2" },
      { text: "Not ready", display: { kind: "task_output", retrievalStatus: "not_ready" } },
    ),
  ).toEqual({
    type: "plain_text",
    label: "bg-2 (not_ready)",
    text: "Not ready",
    icon: "square_terminal",
  });
});

it("shows TaskStop calls with the stop message and command", () => {
  expect(
    detailOf(
      "TaskStop",
      { task_id: "bg-1" },
      {
        text: "Stopped",
        display: {
          kind: "task_stop",
          taskId: "bg-1",
          taskType: "shell",
          command: "npm run dev",
          message: "Task stopped",
        },
      },
    ),
  ).toEqual({
    type: "plain_text",
    label: "bg-1",
    text: "Task stopped\nnpm run dev",
    icon: "square_terminal",
  });
  expect(detailOf("TaskStop", { task_id: "bg-9" }, { text: "No such task" })).toEqual({
    type: "plain_text",
    label: "bg-9",
    text: "No such task",
    icon: "square_terminal",
  });
});

it("shows webReader calls as fetches", () => {
  expect(
    detailOf(
      "webReader",
      { url: "https://example.com", return_format: "markdown" },
      {
        text: "# Example",
        display: { kind: "mcp_tool", serverName: "server", toolName: "webReader" },
      },
    ),
  ).toEqual({ type: "fetch", url: "https://example.com", result: "# Example" });
});

const SERVER_UNAVAILABLE = { code: "mcp", message: "Server unavailable" };

it.each([
  [{ status: "running" }, { status: "running", error: null }],
  [
    { status: "error", error: SERVER_UNAVAILABLE },
    { status: "failed", error: SERVER_UNAVAILABLE },
  ],
] as const)("names the MCP server and tool of a $status call", (state, outcome) => {
  expect(
    mapToolCallRow(
      {
        rowId: 7,
        kind: "toolCall",
        toolCallId: "mcp-1",
        toolName: "mcp__probe_server__read_status",
        input: {},
        display: { kind: "mcp_tool", serverName: "probe.server", toolName: "read.status" },
        ...state,
      },
      "zcode-row-7",
    ),
  ).toEqual({
    id: "zcode-row-7",
    type: "tool_call",
    callId: "mcp-1",
    name: "mcp__probe_server__read_status",
    mcp: { server: "probe.server", tool: "read.status" },
    ...outcome,
    detail: { type: "unknown", input: {}, output: null },
    metadata: { zcodeStatus: state.status },
  });
});

it("shows the result of an MCP call without the envelope ZCode keeps it in", () => {
  const display: V4ToolCallRow["display"] = {
    kind: "mcp_tool",
    serverName: "probe.server",
    toolName: "read.status",
  };
  const toolName = "mcp__probe_server__read_status";
  expect(
    detailOf(
      toolName,
      { depth: 1 },
      {
        text: '{"ok":true,"depth":1}',
        display: { ...display, description: "Reads the status." },
      },
      display,
    ),
  ).toEqual({ type: "unknown", input: { depth: 1 }, output: { ok: true, depth: 1 } });
  expect(
    detailOf(
      toolName,
      { depth: 1 },
      {
        text: "pong",
        display: { ...display, description: "Reads the status." },
        truncated: { totalBytes: 70_000, ref: "tool-output/mcp-2" },
      },
      display,
    ),
  ).toEqual({ type: "unknown", input: { depth: 1 }, output: "pong" });
});

it("names no MCP server for a tool the model provider ran", () => {
  expect(
    mapToolCallRow(
      {
        rowId: 8,
        kind: "toolCall",
        toolCallId: "provider-1",
        toolName: "web_search",
        status: "success",
        input: { query: "zcode" },
        output: { text: "Results" },
        display: { kind: "mcp_tool", serverName: "server", toolName: "web_search" },
      },
      "zcode-row-8",
    ),
  ).toEqual({
    id: "zcode-row-8",
    type: "tool_call",
    callId: "provider-1",
    name: "web_search",
    status: "completed",
    error: null,
    detail: { type: "unknown", input: { query: "zcode" }, output: { text: "Results" } },
    metadata: { zcodeStatus: "success" },
  });
});

it("shows analyze_image calls as the prompt followed by the analysis", () => {
  expect(
    detailOf(
      "analyze_image",
      { imageSource: "https://example.com/shot.png", prompt: "Find the save button" },
      {
        text: "The save button is in the top right corner.",
        display: { kind: "mcp_tool", serverName: "server", toolName: "analyze_image" },
      },
    ),
  ).toEqual({
    type: "plain_text",
    label: "Find the save button",
    text: "The save button is in the top right corner.",
    icon: "eye",
  });
  expect(
    detailOf("analyze_image", { imageSource: "/tmp/shot.png" }, { text: "A red square" }),
  ).toEqual({
    type: "plain_text",
    label: "/tmp/shot.png",
    text: "A red square",
    icon: "eye",
  });
});
