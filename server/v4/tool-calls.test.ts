import { expect, it } from "vitest";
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
