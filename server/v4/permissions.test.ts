import { describe, expect, it } from "vitest";
import {
  mapPermissionInteraction,
  mapPermissionResponseToV4Answer,
  QuestionAnswersMissingError,
} from "./permissions";

describe("mapPermissionResponseToV4Answer", () => {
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

  it("allows a tool once when the approval names no action, as a tool policy answer does", () => {
    const request = {
      id: "int-1",
      name: "mcp__probe__read",
      kind: "tool" as const,
      actions: [
        { id: "allowAlways", label: "Always", behavior: "allow" as const },
        { id: "allowOnce", label: "Once", behavior: "allow" as const },
        { id: "deny", label: "Deny", behavior: "deny" as const },
      ],
    };

    expect(mapPermissionResponseToV4Answer("int-1", request, { behavior: "allow" })).toEqual({
      interactionId: "int-1",
      answer: { optionId: "allowOnce", action: "accept" },
    });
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

  it("answers AskUserQuestion with answers keyed by full question text", () => {
    const request = {
      id: "int-ask",
      name: "AskUserQuestion",
      kind: "question" as const,
      input: {
        questions: [
          { question: "Which color do you prefer?", header: "Color", options: [] },
          { question: "Which sizes?", header: "Size", options: [] },
          { question: "Anything else?", header: "Extra", options: [] },
        ],
      },
    };

    expect(
      mapPermissionResponseToV4Answer("int-ask", request, {
        behavior: "allow",
        updatedInput: { ...request.input, answers: { Color: "Blue", "Which sizes?": "S, L" } },
      }),
    ).toEqual({
      interactionId: "int-ask",
      answer: {
        action: "accept",
        content: { answers: { "Which color do you prefer?": "Blue", "Which sizes?": "S, L" } },
      },
    });
    expect(
      mapPermissionResponseToV4Answer("int-ask", request, {
        behavior: "deny",
        message: "Dismissed by user",
      }),
    ).toEqual({ interactionId: "int-ask", answer: { action: "decline" } });
  });

  it("keeps answers apart for questions whose headers were made distinct", () => {
    const request = {
      id: "int-dup",
      name: "AskUserQuestion",
      kind: "question" as const,
      input: {
        questions: [
          { question: "Frontend framework?", header: "Framework", options: [] },
          { question: "Backend framework?", header: "Framework (2)", options: [] },
        ],
      },
    };

    expect(
      mapPermissionResponseToV4Answer("int-dup", request, {
        behavior: "allow",
        updatedInput: { answers: { Framework: "React", "Framework (2)": "Django" } },
      }),
    ).toEqual({
      interactionId: "int-dup",
      answer: {
        action: "accept",
        content: { answers: { "Frontend framework?": "React", "Backend framework?": "Django" } },
      },
    });
  });

  it("answers MCP elicitations with option values in question order", () => {
    const request = {
      id: "mcp-elicit-1",
      name: "McpElicitation",
      kind: "question" as const,
      input: {
        questions: [
          {
            question: "Pick a deployment target\n\nRegion",
            header: "Region",
            options: [
              { label: "Europe", value: "eu" },
              { label: "United States", value: "us" },
            ],
          },
          { question: "How many replicas?", header: "Replicas", options: [] },
          { question: "Confirm?", header: "Confirm", options: [] },
        ],
      },
    };

    expect(
      mapPermissionResponseToV4Answer("mcp-elicit-1", request, {
        behavior: "allow",
        updatedInput: { answers: { Region: "United States", Replicas: "3", Confirm: "" } },
      }),
    ).toEqual({
      interactionId: "mcp-elicit-1",
      answer: { action: "accept", content: { answer_0: "us", answer_1: "3" } },
    });
    expect(
      mapPermissionResponseToV4Answer("mcp-elicit-1", request, {
        behavior: "deny",
        message: "Dismissed by user",
      }),
    ).toEqual({ interactionId: "mcp-elicit-1", answer: { action: "decline" } });
  });

  it("rejects an AskUserQuestion approval without answers", () => {
    const request = {
      id: "int-ask",
      name: "AskUserQuestion",
      kind: "question" as const,
      input: { questions: [{ question: "Which color?", header: "Color", options: [] }] },
    };

    expect(() =>
      mapPermissionResponseToV4Answer("int-ask", request, { behavior: "allow" }),
    ).toThrow(QuestionAnswersMissingError);
  });
});

describe("mapPermissionInteraction", () => {
  it("shows an option ZCode answers with a denial, such as workflow Refine, as one", () => {
    const request = mapPermissionInteraction({
      interactionId: "int-wf",
      kind: "permission",
      payload: {
        kind: "permission",
        toolCallId: "call-1",
        toolName: "CreateWorkflow",
        summary: "Create the workflow",
        options: [
          {
            optionId: "allowOnce",
            label: "Allow",
            kind: "allowOnce",
            response: { decision: "allow" },
          },
          { optionId: "deny", label: "Deny", kind: "deny", response: { decision: "deny" } },
          {
            optionId: "workflowRefine",
            label: "Refine",
            kind: "custom",
            response: { decision: "deny", reason: "Denied" },
          },
        ],
      },
    });

    expect(request?.actions).toEqual([
      { id: "allowOnce", label: "Allow", behavior: "allow", variant: "primary" },
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
      { id: "workflowRefine", label: "Refine", behavior: "deny", variant: "danger" },
    ]);
    // ZCode turns the text of a Refine into feedback for the workflow.
    expect(
      mapPermissionResponseToV4Answer("int-wf", request ?? undefined, {
        behavior: "deny",
        selectedActionId: "workflowRefine",
        message: "Add a review step",
      }),
    ).toEqual({
      interactionId: "int-wf",
      answer: { optionId: "workflowRefine", freeText: "Add a review step", action: "decline" },
    });
  });
});
