import { describe, expect, it } from "vitest";
import { mapPermissionResponseToV4Answer } from "./permissions";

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
});
