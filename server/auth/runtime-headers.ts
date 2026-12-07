import { z } from "zod";
import type { ZCodeServerRequest } from "../transport/protocol";
import { ZCodeTransportClosedError, type ZCodeTransport } from "../transport/stdio";
import { familyForProviderId, type AccountProviderAuth, type CodingPlanFamily } from "./account";
import {
  isProjectTokenTransportFailureCode,
  ProjectTokenError,
  type ProjectTokenMaterial,
  type ProjectTokenResolveOptions,
  type ProjectTokenTransportCode,
} from "./project-token";

const runtimeHeadersParamsSchema = z.object({
  providerId: z.string().optional(),
  modelSelection: z
    .object({
      providerId: z.string().optional(),
    })
    .optional(),
  rejectedProjectTokenFingerprint: z.string().optional(),
});

export interface HostReverseRpcResponderOptions {
  /** Reads the ZCode account, which waits on the OS keyring when that has not answered yet. */
  resolveAccountAuth(providerId: string): Promise<AccountProviderAuth | null>;
  resolveProjectToken(
    family: CodingPlanFamily,
    options?: ProjectTokenResolveOptions,
  ): Promise<ProjectTokenMaterial>;
  replyLanguage?: string;
}

// The error ZCode's host answers a project token exchange that brought no HTTP response with. Its
// agent retries that error within the budget it keeps for network failures, and ends the turn on
// any answer that applies no headers.
const PROJECT_TOKEN_NETWORK_ERROR = -32033;

type RuntimeHeadersAnswer =
  | { headersApplied: false; errorMessage: string }
  | {
      headersApplied: true;
      requestAuth: { apiKey: string; apiKeyId?: string; accountScope?: string };
    }
  | { transportFailure: ProjectTokenTransportCode };

function writeAnswer(
  transport: ZCodeTransport,
  id: ZCodeServerRequest["id"],
  answer: RuntimeHeadersAnswer,
): void {
  if ("transportFailure" in answer) {
    transport.respondError(id, PROJECT_TOKEN_NETWORK_ERROR, answer.transportFailure);
    return;
  }
  transport.respond(id, answer);
}

function failureMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** What the agent of ZCode should do about a project token exchange that failed. */
function tokenFailureAnswer(error: unknown): RuntimeHeadersAnswer {
  if (error instanceof ProjectTokenError && isProjectTokenTransportFailureCode(error.code)) {
    return { transportFailure: error.code };
  }
  return {
    headersApplied: false,
    errorMessage: failureMessage(error, "Failed to resolve ZCode runtime auth"),
  };
}

/**
 * Writes an answer that was waited for. The OS keyring can hold one until a person answers a
 * prompt, and a session may close the transport in the meantime. Nobody reads an answer then, so
 * writing it throws, and the rejection that leaves behind ends the plugin process, with every
 * session the daemon runs through it. Any other failure is still a fault to report.
 */
function answerLate(transport: ZCodeTransport, write: () => void): void {
  try {
    write();
  } catch (error) {
    if (!(error instanceof ZCodeTransportClosedError)) throw error;
  }
}

export function attachHostReverseRpcResponders(
  transport: ZCodeTransport,
  options: HostReverseRpcResponderOptions,
): () => void {
  return transport.onServerRequest((request) => {
    if (request.method === "session/requestRuntimePreferences") {
      transport.respond(request.id, {
        nativeSearchEnhancementsEnabled: false,
        memoryEnabled: false,
        askUserQuestionAutoResolutionEnabled: false,
      });
      return;
    }

    if (request.method === "session/readReplyLanguage") {
      transport.respond(request.id, { language: options.replyLanguage ?? "auto" });
      return;
    }

    if (request.method === "interaction/requestProviderRuntimeHeaders") {
      const parsed = runtimeHeadersParamsSchema.safeParse(request.params ?? {});
      const providerId = parsed.success
        ? (parsed.data.modelSelection?.providerId ?? parsed.data.providerId)
        : undefined;

      const family = familyForProviderId(providerId);
      if (!providerId || !family) {
        transport.respond(request.id, {
          headersApplied: false,
          errorMessage: `Unsupported account provider for runtime headers: ${providerId ?? "unknown"}`,
        });
        return;
      }

      const rejectedFingerprint = parsed.success
        ? parsed.data.rejectedProjectTokenFingerprint
        : undefined;

      // The OS keyring may still be waiting for a person, so nothing is answered before it did.
      // Every step reports a failure as an answer: a request left without one stalls the model
      // call that asked, and a rejection left alone ends the process.
      void options
        .resolveAccountAuth(providerId)
        .then(
          (auth): RuntimeHeadersAnswer | Promise<RuntimeHeadersAnswer> => {
            if (!auth) {
              return {
                headersApplied: false,
                errorMessage: `No ZCode login found for ${providerId}`,
              };
            }
            if (auth.type === "api-key") {
              return { headersApplied: true, requestAuth: { apiKey: auth.apiKey } };
            }
            return options.resolveProjectToken(family, { rejectedFingerprint }).then(
              (material): RuntimeHeadersAnswer => ({
                headersApplied: true,
                requestAuth: {
                  apiKey: material.token,
                  apiKeyId: material.apiKeyId,
                  accountScope: material.accountScope,
                },
              }),
              tokenFailureAnswer,
            );
          },
          (error: unknown): RuntimeHeadersAnswer => ({
            headersApplied: false,
            errorMessage: failureMessage(error, "Failed to read the ZCode credential store"),
          }),
        )
        .then((answer) => answerLate(transport, () => writeAnswer(transport, request.id, answer)));
      return;
    }

    if (
      request.method === "interaction/requestPermission" ||
      request.method === "interaction/requestUserInput"
    ) {
      // ZCode cancels the mirrored RPC on a V4 answer. An error here would end the interaction first.
      return;
    }

    transport.respondError(request.id, -32601, `Method not found: ${request.method}`);
  });
}
