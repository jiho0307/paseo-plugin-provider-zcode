import type {
  ProviderEvent,
  ProviderInput,
  ProviderPrompt,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { VALID_ZCODE_MODES } from "../catalog";
import { renderPromptAttachmentAsText } from "../prompt-attachments";
import type { ZCodeTransport } from "../transport/stdio";
import { uploadImage, type ZCodeAttachmentRef } from "../v4/attachment-upload";
import { commandAckSchema, retryStale } from "./command";
import { buildZCodeModelSelection } from "./configuration";
import { ZCODE_CRON_TOOL_DENYLIST, type ActiveSession } from "./state";

/**
 * The slash command a prompt starts with, matching Paseo's `mapPromptInput` rule: a direct
 * command input, or a single text part starting with `/` delimited by a space or end of string.
 */
function commandAtStartOf(prompt: ProviderPrompt): string | undefined {
  if (prompt.input.type === "command") {
    return prompt.input.name;
  }
  if (prompt.input.content.length !== 1) {
    return undefined;
  }
  const [first] = prompt.input.content;
  if (first?.type !== "text" || !first.text.startsWith("/")) {
    return undefined;
  }
  const separator = first.text.indexOf(" ");
  const name = first.text.slice(1, separator === -1 ? undefined : separator);
  return name.length > 0 ? name : undefined;
}

function isTurnActiveForV3(
  session: ActiveSession,
  state: ReturnType<ActiveSession["projection"]["getState"]>,
): boolean {
  const admission = session.promptAdmission;
  return (
    (session.promptRequestsInFlight ?? 0) > 1 ||
    (admission?.logEpoch === state.logEpoch && state.revision <= admission.revision) ||
    state.phase === null ||
    state.phase === "running" ||
    state.phase === "prewarming"
  );
}

async function buildPromptInput(
  prompt: ProviderPrompt,
  attachImage: (data: string, mimeType: string) => Promise<ZCodeAttachmentRef>,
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
      attachments.push(await attachImage(item.data, item.mimeType));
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
    connectionId,
    emit,
    recoverSession,
    ensurePromptActive,
    denyPendingPermissions,
    resumeQueue,
  }: {
    transport: ZCodeTransport;
    clientId: string;
    connectionId: string;
    emit: (event: ProviderEvent) => void;
    /** Catches a session up whose conversation frames stopped applying, before ZCode is asked to run anything. */
    recoverSession(session: ActiveSession): Promise<void>;
    ensurePromptActive(): void;
    denyPendingPermissions(session: ActiveSession): Promise<void>;
    resumeQueue(session: ActiveSession): Promise<void>;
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

  session.promptRequestsInFlight = (session.promptRequestsInFlight ?? 0) + 1;

  function recordPromptAdmission(ack: z.infer<typeof commandAckSchema>, logEpoch: string | null) {
    const { revisionAtDecision } = ack;
    // ZCode stores a session as it admits a V4 input, before the input has a row or a turn. V3
    // `session/compact` answers before it stores the session, so it is not counted here.
    if (session && (ack.status === "accepted" || ack.status === "duplicate")) {
      session.storedInZCode = true;
    }
    if (ack.status === "accepted" && session?.projection.getState().logEpoch === logEpoch) {
      const previous = session.promptAdmission;
      session.promptAdmission = {
        logEpoch,
        revision: Math.max(
          revisionAtDecision,
          previous?.logEpoch === logEpoch ? previous.revision : 0,
        ),
      };
    }
  }

  try {
    // ZCode would run the prompt, but with the subscription's frames dropped none of it would
    // reach the timeline. A session that lost its frames catches up first, or the prompt stays unsent.
    await recoverSession(session);
    ensurePromptActive();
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
    // Paseo turns a command sent during a turn into the text of a steer. ZCode would give that text
    // to the model instead of running the command, so the steer is refused. Paseo then replaces the
    // running turn with the command, or reports the agent busy where the sender asked not to
    // replace it; it shows no text of a refused steer.
    const steeredCommand = steering ? commandAtStartOf(input.prompt) : undefined;
    if (steeredCommand && session.slashCommands?.has(steeredCommand)) {
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: {
          type: "failed",
          error: {
            message: `ZCode runs /${steeredCommand} only between turns. Interrupt the turn first, or send the command after it ends.`,
          },
        },
      });
      return;
    }
    const modelSelection = buildZCodeModelSelection(
      session.providerId,
      session.model,
      session.thinkingOption,
    );

    if (input.prompt.input.type === "command" && input.prompt.input.name === "compact") {
      const instructions = input.prompt.input.arguments.trim();
      if (instructions) {
        const { clientMessageId } = input.prompt;
        if (isTurnActiveForV3(session, state) || state.hasPendingWork) {
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId,
            result: {
              type: "failed",
              error: { message: "Compaction with instructions requires an idle ZCode session" },
            },
          });
          return;
        }

        // shortcut: V3 cannot atomically check V4 state, use V4 compact when it accepts instructions.
        const { compact } = await transport.request(
          "session/compact",
          { sessionId: session.zcodeSessionId, inputId: clientMessageId, instructions },
          {
            resultSchema: z.object({
              compact: z.object({ state: z.enum(["accepted", "already_running"]) }),
            }),
            timeoutMs: 15_000,
          },
        );
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId,
          result:
            compact.state === "accepted"
              ? { type: "turn", turnId: clientMessageId }
              : { type: "failed", error: { message: "ZCode compaction is already running" } },
        });
        return;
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
        { resultSchema: commandAckSchema, timeoutMs: 15_000 },
      );
      recordPromptAdmission(ack, state.logEpoch);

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
      // ZCode does not remember a stale verdict, so a resend can keep the command ID.
      const ack = await retryStale(
        (baseRevision) =>
          transport.request(
            "v4/command",
            {
              commandId: input.prompt.clientMessageId,
              clientId,
              sessionId: session.zcodeSessionId,
              baseRevision,
              ...(state.logEpoch ? { baseLogEpoch: state.logEpoch } : {}),
              type: goalAction === "pause" ? "pauseGoal" : "resumeGoal",
              payload: {},
              issuedAt: Date.now(),
            },
            { resultSchema: commandAckSchema, timeoutMs: 15_000 },
          ),
        state.revision,
      );
      const accepted = ack.status === "accepted" || ack.status === "duplicate";
      if (goalAction === "resume" && state.goal?.status === "paused") {
        recordPromptAdmission(ack, state.logEpoch);
      }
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

    if (goalAction === "clear") {
      if (!state.goal) {
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "failed", error: { message: "No ZCode goal is set" } },
        });
        return;
      }
      if (isTurnActiveForV3(session, state) || state.goal.status === "verifying") {
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: {
            type: "failed",
            error: { message: "Clearing a ZCode goal requires an idle session" },
          },
        });
        return;
      }
      // shortcut: V4 has no command that deletes a goal, so this uses the V3 RPC; ZCode's V3
      // active-turn check does not see V4 turns, so idle is enforced above. Use the V4 command
      // once ZCode adds one. See docs/decisions/0021-clear-goals-through-v3.md.
      const { response } = await transport.request(
        "session/goal",
        {
          sessionId: session.zcodeSessionId,
          inputId: input.prompt.clientMessageId,
          action: "clear",
        },
        { resultSchema: z.object({ response: z.string() }), timeoutMs: 15_000 },
      );
      const cleared = response === "Goal cleared.";
      // V3 skips the V4 queue drain that ZCode runs after a state change, so a queue the goal held
      // back would wait for the next turn.
      if (cleared && state.queueHeadId !== null) {
        await resumeQueue(session);
      }
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: cleared
          ? { type: "completed" }
          : {
              type: "failed",
              error: { message: response || "Failed to clear ZCode goal" },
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
            error: { message: "Usage: /goal [replace] <objective>" },
          },
        });
        return;
      }
    }

    const turnId = input.prompt.clientMessageId;
    const { text, attachments } = await buildPromptInput(input.prompt, (data, mimeType) =>
      uploadImage(
        transport,
        connectionId,
        session.zcodeSessionId,
        data,
        mimeType,
        ensurePromptActive,
      ),
    );
    ensurePromptActive();
    const { revision, logEpoch } = session.projection.getState();
    const ack = await transport.request(
      "v4/command",
      {
        commandId: input.prompt.clientMessageId,
        clientId,
        sessionId: session.zcodeSessionId,
        ...(revision > 0 ? { baseRevision: revision } : {}),
        ...(logEpoch ? { baseLogEpoch: logEpoch } : {}),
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
                // The session already denies the Cron tools; this turn-level copy also makes ZCode
                // wait for MCP servers before the first model request, which keeps the tool list
                // and its prompt cache stable. See docs/decisions/0007-hide-the-zcode-cron-tools.md.
                toolDisallowlist: ZCODE_CRON_TOOL_DENYLIST,
              }
            : { text: goalObjective, displayText: text }),
          ...(modelSelection ? { modelSelection } : {}),
          ...(VALID_ZCODE_MODES.has(session.mode) ? { mode: session.mode } : {}),
          planEnabled: session.planEnabled,
        },
        issuedAt: Date.now(),
      },
      { resultSchema: commandAckSchema, timeoutMs: 15_000 },
    );

    const accepted = ack.status === "accepted" || ack.status === "duplicate";
    recordPromptAdmission(ack, logEpoch);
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

    const steered = accepted && steeredTurnId !== null && goalObjective === undefined;
    // ZCode queues the guide behind a pending permission without resolving it, so the turn would
    // stay blocked on it.
    if (steered && input.prompt.clearPendingPermissions) {
      await denyPendingPermissions(session);
    }

    // ZCode already owns the input, including queued attachments. A different result
    // would make Paseo replace the running turn and submit the same message again.
    emit({
      type: "session.prompt_result",
      sessionId: input.sessionId,
      clientMessageId: input.prompt.clientMessageId,
      result: steered
        ? { type: "steer", turnId: steeredTurnId }
        : accepted
          ? { type: "turn", turnId }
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
  } finally {
    session.promptRequestsInFlight -= 1;
  }
}
