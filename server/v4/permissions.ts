import type {
  ProviderPermissionAction,
  ProviderPermissionRequest,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type { pendingInteractionSchema } from "./conversation-frame";
import { toJsonRecord } from "./json-value";

const permissionOptionSchema = z.object({
  optionId: z.string(),
  label: z.string(),
  kind: z.string().optional(),
});

const permissionPayloadSchema = z.object({
  kind: z.literal("permission"),
  toolCallId: z.string(),
  toolName: z.string(),
  summary: z.string(),
  detail: z.unknown().optional(),
  options: z.array(permissionOptionSchema),
});

const planApprovalPayloadSchema = z.object({
  kind: z.literal("userInput"),
  toolCallId: z.string().optional(),
  input: z.object({ plan: z.string() }).optional(),
  schema: z.object({ interaction: z.literal("plan_approval") }),
});

function isRejectOption(option: { optionId: string; kind?: string }): boolean {
  const kind = option.kind?.toLowerCase() ?? "";
  const id = option.optionId.toLowerCase();
  return (
    kind.includes("reject") || kind.includes("deny") || id.includes("reject") || id.includes("deny")
  );
}

function mapPlanApprovalInteraction(
  interaction: z.infer<typeof pendingInteractionSchema>,
): ProviderPermissionRequest | null {
  const parsed = planApprovalPayloadSchema.safeParse(interaction.payload);
  if (!parsed.success) {
    return null;
  }

  return {
    id: interaction.interactionId,
    name: "ExitPlanMode",
    kind: "plan",
    title: "Plan",
    description: "Review the proposed plan before implementation starts.",
    ...(parsed.data.input ? { input: { plan: parsed.data.input.plan } } : {}),
    actions: [
      { id: "dismiss", label: "Dismiss", behavior: "deny", variant: "danger", intent: "dismiss" },
      {
        id: "implement",
        label: "Implement",
        behavior: "allow",
        variant: "primary",
        intent: "implement",
      },
    ],
    ...(parsed.data.toolCallId ? { metadata: { toolCallId: parsed.data.toolCallId } } : {}),
  };
}

export function mapPermissionInteraction(
  interaction: z.infer<typeof pendingInteractionSchema>,
): ProviderPermissionRequest | null {
  const parsed = permissionPayloadSchema.safeParse(interaction.payload);
  if (!parsed.success) {
    return mapPlanApprovalInteraction(interaction);
  }

  const actions: ProviderPermissionAction[] = parsed.data.options.map((option) => {
    const deny = isRejectOption(option);
    return {
      id: option.optionId,
      label: option.label,
      behavior: deny ? "deny" : "allow",
      variant: deny ? "danger" : "primary",
    };
  });

  const input = toJsonRecord(parsed.data.detail);
  return {
    id: interaction.interactionId,
    name: parsed.data.toolName,
    kind: "tool",
    title: parsed.data.summary,
    ...(input ? { input } : {}),
    ...(actions.length > 0 ? { actions } : {}),
    metadata: { toolCallId: parsed.data.toolCallId },
  };
}

export interface V4ResolveInteractionPayload {
  interactionId: string;
  answer: {
    optionId?: string;
    freeText?: string;
    action: "accept" | "decline" | "cancel";
    content?: { answer: string };
  };
}

// ZCode reads a plan approval from `content.answer`: "approve" approves, and any other text is
// feedback that sends the plan back for revision.
const PLAN_APPROVAL_APPROVE = "approve";

export function mapPermissionResponseToV4Answer(
  interactionId: string,
  request: ProviderPermissionRequest | undefined,
  response: ProviderPermissionResponse,
): V4ResolveInteractionPayload {
  if (request?.kind === "plan") {
    if (response.behavior === "allow") {
      return {
        interactionId,
        answer: { action: "accept", content: { answer: PLAN_APPROVAL_APPROVE } },
      };
    }
    return {
      interactionId,
      answer: response.message
        ? { action: "accept", content: { answer: response.message } }
        : { action: "decline" },
    };
  }

  const matchingOptionId =
    response.selectedActionId ??
    request?.actions?.find((action) => action.behavior === response.behavior)?.id;

  const freeText = response.behavior === "deny" ? response.message : undefined;
  return {
    interactionId,
    answer: {
      ...(matchingOptionId ? { optionId: matchingOptionId } : {}),
      ...(freeText ? { freeText } : {}),
      action: response.behavior === "allow" ? "accept" : "decline",
    },
  };
}
