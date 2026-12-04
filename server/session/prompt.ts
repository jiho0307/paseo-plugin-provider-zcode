import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type {
  ProviderEvent,
  ProviderInput,
  ProviderPrompt,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { VALID_ZCODE_MODES } from "../catalog";
import { renderPromptAttachmentAsText } from "../prompt-attachments";
import type { ZCodeTransport } from "../transport/stdio";
import { buildZCodeModelSelection } from "./configuration";
import type { ActiveSession } from "./state";

const promptAckSchema = z.object({
  status: z.enum(["accepted", "rejected", "stale", "duplicate", "noop", "failed"]),
  reasonCode: z.string().optional(),
  message: z.string().optional(),
  result: z.object({ type: z.string(), delivery: z.string().optional() }).optional(),
});

/** Local files that carry inline prompt images to ZCode, which accepts attachments only by path. */
export interface ImageStaging {
  /** Writes a base64 image to disk and returns its absolute path. */
  stage(data: string, mimeType: string): Promise<string>;
  remove(path: string): Promise<void>;
}

interface ZCodeAttachmentRef {
  ref: string;
  fileName: string;
  mime: string;
  bytes: number;
}

export const defaultImageStaging: ImageStaging = {
  async stage(data, mimeType) {
    const dir = join(tmpdir(), "paseo-zcode-attachments");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${randomUUID()}.${mimeType.split("/")[1]?.split(/[+;]/)[0] ?? "bin"}`);
    await writeFile(path, Buffer.from(data, "base64"), { flag: "wx", mode: 0o600 });
    return path;
  },
  async remove(path) {
    await rm(path, { force: true });
  },
};

async function buildPromptInput(
  prompt: ProviderPrompt,
  stageImage: (data: string, mimeType: string) => Promise<string>,
): Promise<{ text: string; attachments: ZCodeAttachmentRef[] }> {
  if (prompt.input.type === "command") {
    const args = prompt.input.arguments.trim();
    return {
      text: args.length > 0 ? `/${prompt.input.name} ${args}` : `/${prompt.input.name}`,
      attachments: [],
    };
  }

  const parts: string[] = [];
  const attachments: ZCodeAttachmentRef[] = [];
  for (const item of prompt.input.content) {
    if (item.type === "image") {
      const path = await stageImage(item.data, item.mimeType);
      attachments.push({
        ref: path,
        fileName: basename(path),
        mime: item.mimeType,
        bytes: Buffer.byteLength(item.data, "base64"),
      });
    } else if (item.type === "uploaded_file") {
      attachments.push({
        ref: item.path,
        fileName: item.fileName,
        mime: item.mimeType,
        bytes: item.size,
      });
    } else {
      parts.push(renderPromptAttachmentAsText(item));
    }
  }
  return { text: parts.join("\n\n"), attachments };
}

export async function sendPrompt(
  input: Extract<ProviderInput, { type: "session.prompt" }>,
  session: ActiveSession | undefined,
  {
    transport,
    clientId,
    emit,
    stageImage,
  }: {
    transport: ZCodeTransport;
    clientId: string;
    emit: (event: ProviderEvent) => void;
    stageImage: (turnId: string, data: string, mimeType: string) => Promise<string>;
  },
): Promise<void> {
  if (!session) {
    emit({
      type: "session.prompt_result",
      sessionId: input.sessionId,
      clientMessageId: input.prompt.clientMessageId,
      result: {
        type: "failed",
        error: { message: `Unknown session: ${input.sessionId}` },
      },
    });
    return;
  }

  try {
    const state = session.projection.getState();
    const steering = input.prompt.delivery === "steer";
    const steeredTurnId = steering ? state.activeTurnId : null;
    if (steering && !steeredTurnId) {
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "failed", error: { message: "No active ZCode turn to steer" } },
      });
      return;
    }
    const modelSelection = buildZCodeModelSelection(
      session.providerId,
      session.model,
      session.thinkingOption,
    );

    if (input.prompt.input.type === "command" && input.prompt.input.name === "compact") {
      if (input.prompt.input.arguments.trim().length > 0) {
        emit({
          type: "session.notice",
          sessionId: input.sessionId,
          notice: {
            id: "zcode-compact-instructions",
            severity: "warning",
            title: "Compaction instructions are not supported by ZCode V4",
            description: "Running /compact without custom instructions.",
          },
        });
      }
      const ack = await transport.request(
        "v4/command",
        {
          commandId: input.prompt.clientMessageId,
          clientId,
          sessionId: session.zcodeSessionId,
          ...(state.revision > 0 ? { baseRevision: state.revision } : {}),
          ...(state.logEpoch ? { baseLogEpoch: state.logEpoch } : {}),
          type: "compact",
          payload: modelSelection ? { modelSelection } : {},
          issuedAt: Date.now(),
        },
        { resultSchema: promptAckSchema, timeoutMs: 15_000 },
      );

      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result:
          ack.status === "accepted" || ack.status === "duplicate"
            ? { type: "turn", turnId: input.prompt.clientMessageId }
            : {
                type: "failed",
                error: {
                  ...(ack.reasonCode ? { code: ack.reasonCode } : {}),
                  message: ack.message ?? `ZCode compact ${ack.status}`,
                },
              },
      });
      return;
    }

    const goalArgs =
      input.prompt.input.type === "command" && input.prompt.input.name === "goal"
        ? input.prompt.input.arguments.trim()
        : undefined;
    const goalAction = goalArgs?.toLowerCase();
    if (goalAction === "show") {
      emit({
        type: "session.notice",
        sessionId: input.sessionId,
        notice: state.goal
          ? {
              id: "zcode-goal-status",
              severity: "info",
              title: `Goal (${state.goal.status})`,
              description: state.goal.objective,
            }
          : { id: "zcode-goal-status", severity: "info", title: "No ZCode goal is set" },
      });
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "completed" },
      });
      return;
    }

    if (goalAction === "pause" || goalAction === "resume") {
      const ack = await transport.request(
        "v4/command",
        {
          commandId: input.prompt.clientMessageId,
          clientId,
          sessionId: session.zcodeSessionId,
          baseRevision: state.revision,
          ...(state.logEpoch ? { baseLogEpoch: state.logEpoch } : {}),
          type: goalAction === "pause" ? "pauseGoal" : "resumeGoal",
          payload: {},
          issuedAt: Date.now(),
        },
        { resultSchema: promptAckSchema, timeoutMs: 15_000 },
      );
      const accepted = ack.status === "accepted" || ack.status === "duplicate";
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result:
          accepted || ack.status === "noop"
            ? accepted && goalAction === "resume" && state.goal?.status === "paused"
              ? { type: "turn", turnId: input.prompt.clientMessageId }
              : { type: "completed" }
            : {
                type: "failed",
                error: {
                  ...(ack.reasonCode ? { code: ack.reasonCode } : {}),
                  message: ack.message ?? `ZCode goal ${goalAction} ${ack.status}`,
                },
              },
      });
      return;
    }

    let goalObjective: string | undefined;
    if (goalArgs !== undefined) {
      goalObjective = goalArgs.replace(/^replace(?:\s+|$)/i, "");
      const unsupportedAction = /^(?:resume|pause|clear|show)(?:\s|$)/i.test(goalArgs);
      if (!goalObjective || unsupportedAction) {
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: {
            type: "failed",
            error: {
              message:
                goalAction === "clear"
                  ? "Clearing goals is not supported by ZCode V4"
                  : "Usage: /goal [replace] <objective>",
            },
          },
        });
        return;
      }
    }

    const turnId = input.prompt.clientMessageId;
    const { text, attachments } = await buildPromptInput(input.prompt, (data, mimeType) =>
      stageImage(turnId, data, mimeType),
    );
    const ack = await transport.request(
      "v4/command",
      {
        commandId: input.prompt.clientMessageId,
        clientId,
        sessionId: session.zcodeSessionId,
        ...(state.revision > 0 ? { baseRevision: state.revision } : {}),
        ...(state.logEpoch ? { baseLogEpoch: state.logEpoch } : {}),
        type: goalObjective === undefined ? "sendText" : "sendGoalCommand",
        payload: {
          ...(goalObjective === undefined
            ? {
                text: text.replace(/(^|\s)\/(skill:[^\s]+)(?=\s|$)/g, (match, prefix, name) => {
                  const mention = session.slashMentions?.get(name);
                  return mention ? prefix + mention : match;
                }),
                ...(attachments.length > 0 ? { attachments } : {}),
                ...(steering ? { requestedDelivery: "guide" } : {}),
              }
            : { text: goalObjective, displayText: text }),
          ...(modelSelection ? { modelSelection } : {}),
          ...(VALID_ZCODE_MODES.has(session.mode) ? { mode: session.mode } : {}),
          planEnabled: session.planEnabled,
        },
        issuedAt: Date.now(),
      },
      { resultSchema: promptAckSchema, timeoutMs: 15_000 },
    );

    const accepted = ack.status === "accepted" || ack.status === "duplicate";
    const queued =
      accepted && ack.result?.type === "inputAccepted" && ack.result.delivery === "queue";
    if (queued && session.queuedInputs) {
      try {
        await session.queuedInputs.record(turnId);
      } catch (error) {
        // The input was already accepted. Returning failure can cause Paseo to send it twice.
        console.warn("Failed to record queued ZCode input", error);
      }
    }
    if (queued && steeredTurnId && attachments.length > 0) {
      emit({
        type: "session.notice",
        sessionId: input.sessionId,
        notice: {
          id: "guide.attachmentsUnsupported",
          severity: "warning",
          title: "ZCode queued the message with attachments",
          description: "ZCode will process it in a separate turn.",
        },
      });
    }

    // ZCode already owns the input, including queued attachments. A different result
    // would make Paseo replace the running turn and submit the same message again.
    emit({
      type: "session.prompt_result",
      sessionId: input.sessionId,
      clientMessageId: input.prompt.clientMessageId,
      result: accepted
        ? steeredTurnId && goalObjective === undefined
          ? { type: "steer", turnId: steeredTurnId }
          : { type: "turn", turnId }
        : {
            type: "failed",
            error: {
              ...(ack.reasonCode ? { code: ack.reasonCode } : {}),
              message: ack.message ?? `ZCode prompt ${ack.status}`,
            },
          },
    });
  } catch (error) {
    emit({
      type: "session.prompt_result",
      sessionId: input.sessionId,
      clientMessageId: input.prompt.clientMessageId,
      result: {
        type: "failed",
        error: { message: error instanceof Error ? error.message : String(error) },
      },
    });
  }
}
