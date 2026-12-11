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
  response: z.object({ decision: z.string() }).optional(),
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

const askUserQuestionPayloadSchema = z.object({
  kind: z.literal("userInput"),
  toolName: z.literal("AskUserQuestion"),
  toolCallId: z.string().optional(),
  questions: z
    .array(
      z.object({
        question: z.string(),
        header: z.string(),
        options: z.array(
          z.object({
            label: z.string(),
            description: z.string().optional(),
            preview: z.string().optional(),
          }),
        ),
        multiSelect: z.boolean().optional(),
      }),
    )
    .min(1),
});

const MCP_ELICITATION_TOOL_NAME = "McpElicitation";
// ZCode gives free-text elicitation fields this placeholder option; Paseo shows a text field
// for a question without options instead.
const MCP_ELICITATION_FREE_TEXT_OPTION = "__zcode_free_text__";

const mcpElicitationPayloadSchema = z.object({
  kind: z.literal("userInput"),
  toolName: z.literal(MCP_ELICITATION_TOOL_NAME),
  toolCallId: z.string().optional(),
  prompt: z.string(),
  schema: z.object({
    interaction: z.literal("mcp_elicitation"),
    serverName: z.string().optional(),
  }),
  questions: z
    .array(
      z.object({
        question: z.string(),
        header: z.string(),
        options: z.array(z.object({ value: z.string(), label: z.string() })),
      }),
    )
    .min(1),
});

const questionRequestInputSchema = z.object({
  questions: z.array(
    z.object({
      question: z.string(),
      header: z.string(),
      options: z.array(z.object({ label: z.string(), value: z.string().optional() })).optional(),
    }),
  ),
});

export class QuestionAnswersMissingError extends Error {
  constructor(interactionId: string) {
    super(`Question response for interaction ${interactionId} has no answers record`);
    this.name = "QuestionAnswersMissingError";
  }
}

function isRejectOption(option: z.infer<typeof permissionOptionSchema>): boolean {
  const kind = option.kind?.toLowerCase() ?? "";
  const id = option.optionId.toLowerCase();
  return (
    // ZCode answers an option it does not know, such as workflow Refine, with its own response.
    option.response?.decision === "deny" ||
    kind.includes("reject") ||
    kind.includes("deny") ||
    id.includes("reject") ||
    id.includes("deny")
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

// Paseo's question card keys answers by header, so questions that share one would overwrite
// each other's answer. ZCode only requires question texts to be unique.
function uniqueHeaders(headers: readonly string[]): string[] {
  const used = new Set<string>();
  return headers.map((header) => {
    let candidate = header;
    for (let suffix = 2; used.has(candidate); suffix += 1) {
      candidate = `${header} (${suffix})`;
    }
    used.add(candidate);
    return candidate;
  });
}

function mapQuestionInteraction(
  interaction: z.infer<typeof pendingInteractionSchema>,
): ProviderPermissionRequest | null {
  const parsed = askUserQuestionPayloadSchema.safeParse(interaction.payload);
  if (!parsed.success) {
    return null;
  }

  const headers = uniqueHeaders(parsed.data.questions.map(({ header }) => header));
  return {
    id: interaction.interactionId,
    name: parsed.data.toolName,
    kind: "question",
    title: "Question",
    input: {
      questions: parsed.data.questions.map((question, index) => ({
        question: question.question,
        header: headers[index],
        options: question.options.map((option) => ({
          label: option.label,
          ...(option.description !== undefined ? { description: option.description } : {}),
          ...(option.preview !== undefined ? { preview: option.preview } : {}),
        })),
        multiSelect: question.multiSelect ?? false,
        // ZCode always lets the user type a custom answer instead of picking an option.
        allowOther: true,
      })),
    },
    ...(parsed.data.toolCallId ? { metadata: { toolCallId: parsed.data.toolCallId } } : {}),
  };
}

function mapMcpElicitationInteraction(
  interaction: z.infer<typeof pendingInteractionSchema>,
): ProviderPermissionRequest | null {
  const parsed = mcpElicitationPayloadSchema.safeParse(interaction.payload);
  if (!parsed.success) {
    return null;
  }

  const { prompt, schema } = parsed.data;
  const headers = uniqueHeaders(parsed.data.questions.map(({ header }) => header));
  return {
    id: interaction.interactionId,
    name: parsed.data.toolName,
    kind: "question",
    title: "Question",
    ...(schema.serverName
      ? { description: `Requested by the ${schema.serverName} MCP server.` }
      : {}),
    input: {
      questions: parsed.data.questions.map((question, index) => ({
        // ZCode uses a field's description as the whole question, dropping the server's message,
        // and Paseo's question card shows only the question text.
        question: question.question.startsWith(prompt)
          ? question.question
          : `${prompt}\n\n${question.question}`,
        header: headers[index],
        // Option values are kept because ZCode converts the answer by value, not by label.
        options: question.options
          .filter((option) => option.value !== MCP_ELICITATION_FREE_TEXT_OPTION)
          .map((option) => ({ label: option.label, value: option.value })),
        multiSelect: false,
        allowOther: false,
      })),
    },
    ...(parsed.data.toolCallId ? { metadata: { toolCallId: parsed.data.toolCallId } } : {}),
  };
}

export function mapPermissionInteraction(
  interaction: z.infer<typeof pendingInteractionSchema>,
): ProviderPermissionRequest | null {
  const parsed = permissionPayloadSchema.safeParse(interaction.payload);
  if (!parsed.success) {
    return (
      mapQuestionInteraction(interaction) ??
      mapMcpElicitationInteraction(interaction) ??
      mapPlanApprovalInteraction(interaction)
    );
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
    content?: Record<string, string | Record<string, string>>;
  };
}

// Paseo's question card keys answers by header and reports option labels. ZCode reads
// AskUserQuestion answers by full question text, and MCP elicitation answers by question order
// as option values that it converts to the server's requested types.
function mapQuestionAnswerContent(
  interactionId: string,
  request: ProviderPermissionRequest,
  response: Extract<ProviderPermissionResponse, { behavior: "allow" }>,
): Record<string, string | Record<string, string>> {
  const answers = toJsonRecord(response.updatedInput?.answers);
  if (!answers) {
    throw new QuestionAnswersMissingError(interactionId);
  }

  const { questions } = questionRequestInputSchema.parse(request.input);
  const isElicitation = request.name === MCP_ELICITATION_TOOL_NAME;
  const mapped: Record<string, string> = {};
  questions.forEach(({ question, header, options }, index) => {
    const answer = answers[question] ?? answers[header];
    if (typeof answer !== "string" || answer.length === 0) {
      return;
    }
    if (isElicitation) {
      mapped[`answer_${index}`] =
        options?.find((option) => option.label === answer)?.value ?? answer;
    } else {
      mapped[question] = answer;
    }
  });

  return isElicitation ? mapped : { answers: mapped };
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

  if (request?.kind === "question") {
    return {
      interactionId,
      answer:
        response.behavior === "allow"
          ? {
              action: "accept",
              content: mapQuestionAnswerContent(interactionId, request, response),
            }
          : { action: "decline" },
    };
  }

  // Paseo answers from a tool policy without naming an action, and that approves one call only.
  const actions = request?.actions ?? [];
  const matchingOptionId =
    response.selectedActionId ??
    (response.behavior === "allow" && actions.some(({ id }) => id === "allowOnce")
      ? "allowOnce"
      : actions.find((action) => action.behavior === response.behavior)?.id);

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
