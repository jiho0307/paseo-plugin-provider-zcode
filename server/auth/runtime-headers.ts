import { z } from "zod";
import type { ZCodeServerRequest } from "../transport/protocol";
import { ZCodeTransportClosedError, type ZCodeTransport } from "../transport/stdio";
import { familyForProviderId, type AccountProviderAuth, type CodingPlanFamily } from "./account";
import type { CredentialCipherResult } from "./credential-cipher";
import type { OfficialMcpAuthAnswer, OfficialMcpAuthRequest } from "./official-mcp-auth";
import { officialMcpAuthRequestSchema } from "./official-mcp-auth";
import type { ProjectTokenMaterial, ProjectTokenResolveOptions } from "./project-token";
import {
  isProjectTokenTransportFailureCode,
  ProjectTokenError,
  type ProjectTokenTransportCode,
} from "./project-token-request";

const runtimeHeadersParamsSchema = z.object({
  providerId: z.string().optional(),
  modelSelection: z
    .object({
      providerId: z.string().optional(),
    })
    .optional(),
  rejectedProjectTokenFingerprint: z.string().optional(),
  expectedAccountScope: z.string().optional(),
});

// The limits ZCode puts on the cipher bridge. A sealed value carries its plaintext in base64,
// a 12-byte IV and a 16-byte tag.
const CREDENTIAL_PLAINTEXT_MAX_BYTES = 1_048_576;
const CREDENTIAL_CIPHERTEXT_MAX_CHARS = Math.ceil(CREDENTIAL_PLAINTEXT_MAX_BYTES / 3) * 4 + 128;
const credentialPlaintextSchema = z
  .string()
  .max(CREDENTIAL_PLAINTEXT_MAX_BYTES)
  .refine(
    (value) => Buffer.byteLength(value, "utf8") <= CREDENTIAL_PLAINTEXT_MAX_BYTES,
    "Credential plaintext exceeds the UTF-8 byte limit",
  );
const credentialCipherRequestSchema = z
  .object({
    requestId: z.uuid(),
    operation: z.enum(["encrypt", "decrypt"]),
    value: z.string().max(CREDENTIAL_CIPHERTEXT_MAX_CHARS),
  })
  .strict()
  .superRefine((request, ctx) => {
    if (
      request.operation === "encrypt" &&
      !credentialPlaintextSchema.safeParse(request.value).success
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message: "Credential plaintext exceeds the UTF-8 byte limit",
      });
    }
  });
export type CredentialCipherRequest = z.infer<typeof credentialCipherRequestSchema>;

export interface HostReverseRpcResponderOptions {
  /** Reads the ZCode account, which waits on the OS keyring when that has not answered yet. */
  resolveAccountAuth(providerId: string): Promise<AccountProviderAuth | null>;
  resolveProjectToken(
    family: CodingPlanFamily,
    options?: ProjectTokenResolveOptions,
  ): Promise<ProjectTokenMaterial>;
  replyLanguage?: string;
  /** Serves the credential cipher that app-server delegates to its host. */
  runCredentialCipher?(request: CredentialCipherRequest): Promise<CredentialCipherResult>;
  /**
   * Resolves the identity that an official MCP server of ZCode is told, for a destination its host
   * found trusted. It reads the ZCode account, which may wait on the OS keyring.
   */
  resolveOfficialMcpAuth?(request: OfficialMcpAuthRequest): Promise<OfficialMcpAuthAnswer>;
  /** Receives the name of each request that has no responder, once per method. */
  warn?: (message: string) => void;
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
  const unsupported = new Set<string>();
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
      // ZCode turns any language it is given into an "Always respond in <language>" reminder, so
      // one that was never set is answered with null, as a Desktop host without the setting does.
      transport.respond(request.id, { language: options.replyLanguage ?? null });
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

      // ZCode names both of a retry after the model rejected a token: the token, and the account
      // it was minted for.
      const retry = parsed.success
        ? {
            rejectedFingerprint: parsed.data.rejectedProjectTokenFingerprint,
            expectedAccountScope: parsed.data.expectedAccountScope,
          }
        : {};

      const targetProviderId = providerId;
      const targetFamily = family;
      // The OS keyring may still be waiting for a person, so nothing is answered before it did.
      // Every step reports a failure as an answer: a request left without one stalls the model
      // call that asked, and a rejection left alone ends the process.
      async function resolveRuntimeHeaders(): Promise<RuntimeHeadersAnswer> {
        let auth: AccountProviderAuth | null;
        try {
          auth = await options.resolveAccountAuth(targetProviderId);
        } catch (error) {
          return {
            headersApplied: false,
            errorMessage: failureMessage(error, "Failed to read the ZCode credential store"),
          };
        }
        if (!auth) {
          return {
            headersApplied: false,
            errorMessage: `No ZCode login found for ${targetProviderId}`,
          };
        }
        if (auth.type === "api-key") {
          return { headersApplied: true, requestAuth: { apiKey: auth.apiKey } };
        }
        try {
          const material = await options.resolveProjectToken(targetFamily, retry);
          return {
            headersApplied: true,
            requestAuth: {
              apiKey: material.token,
              apiKeyId: material.apiKeyId,
              accountScope: material.accountScope,
            },
          };
        } catch (error) {
          return tokenFailureAnswer(error);
        }
      }
      void resolveRuntimeHeaders().then((answer) =>
        answerLate(transport, () => writeAnswer(transport, request.id, answer)),
      );
      return;
    }

    if (request.method === "interaction/requestCredentialCipher" && options.runCredentialCipher) {
      const parsed = credentialCipherRequestSchema.safeParse(request.params);
      if (!parsed.success) {
        // An error makes app-server report the store as unavailable. A value never counts as
        // corrupt on the strength of a request that left the contract.
        transport.respondError(request.id, -32602, "Credential cipher is unavailable");
        return;
      }
      // A cipher that fails is answered with an error too, which app-server reports as an
      // unavailable store and never as a corrupt value.
      void options.runCredentialCipher(parsed.data).then(
        (result) =>
          answerLate(transport, () =>
            transport.respond(request.id, { requestId: parsed.data.requestId, result }),
          ),
        () =>
          answerLate(transport, () =>
            transport.respondError(request.id, -32603, "Credential cipher is unavailable"),
          ),
      );
      return;
    }

    if (
      request.method === "interaction/requestOfficialMcpAuthHeaders" &&
      options.resolveOfficialMcpAuth
    ) {
      const parsed = officialMcpAuthRequestSchema.safeParse(request.params);
      if (!parsed.success) {
        // The error the Desktop host answers, which makes the process give up on the server.
        transport.respondError(
          request.id,
          -32602,
          "Invalid interaction/requestOfficialMcpAuthHeaders params",
        );
        return;
      }
      void options.resolveOfficialMcpAuth(parsed.data).then(
        (answer) => answerLate(transport, () => transport.respond(request.id, answer)),
        // ZCode takes a failure of its host for one it cannot reach, and says so in place of it.
        () =>
          answerLate(transport, () =>
            transport.respond(request.id, { ok: false, reason: "official_auth_unavailable" }),
          ),
      );
      return;
    }

    if (
      request.method === "interaction/requestPermission" ||
      request.method === "interaction/requestUserInput"
    ) {
      // ZCode cancels the mirrored RPC on a V4 answer. An error here would end the interaction first.
      return;
    }

    // ZCode takes the error as a missing capability. Naming the method separates a responder that
    // was never written from one that fails.
    if (options.warn && !unsupported.has(request.method)) {
      unsupported.add(request.method);
      options.warn(`Unsupported ZCode request: ${request.method}`);
    }
    transport.respondError(request.id, -32601, `Method not found: ${request.method}`);
  });
}
