import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";
import { familyForProviderId, type AccountProviderAuth, type CodingPlanFamily } from "./account";
import type { CredentialCipherResult } from "./credential-store";
import type { ProjectTokenMaterial, ProjectTokenResolveOptions } from "./project-token";

const runtimeHeadersParamsSchema = z.object({
  providerId: z.string().optional(),
  modelSelection: z
    .object({
      providerId: z.string().optional(),
    })
    .optional(),
  rejectedProjectTokenFingerprint: z.string().optional(),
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
  resolveAccountAuth(providerId: string): AccountProviderAuth | null;
  resolveProjectToken(
    family: CodingPlanFamily,
    options?: ProjectTokenResolveOptions,
  ): Promise<ProjectTokenMaterial>;
  replyLanguage?: string;
  /** Serves the credential cipher that app-server delegates to its host. */
  runCredentialCipher?(request: CredentialCipherRequest): CredentialCipherResult;
  /** Receives the name of each request that has no responder, once per method. */
  warn?: (message: string) => void;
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

      const auth = options.resolveAccountAuth(providerId);
      if (!auth) {
        transport.respond(request.id, {
          headersApplied: false,
          errorMessage: `No ZCode login found for ${providerId}`,
        });
        return;
      }
      if (auth.type === "api-key") {
        transport.respond(request.id, {
          headersApplied: true,
          requestAuth: { apiKey: auth.apiKey },
        });
        return;
      }

      const rejectedFingerprint = parsed.success
        ? parsed.data.rejectedProjectTokenFingerprint
        : undefined;

      void options.resolveProjectToken(family, { rejectedFingerprint }).then(
        (material) => {
          transport.respond(request.id, {
            headersApplied: true,
            requestAuth: {
              apiKey: material.token,
              apiKeyId: material.apiKeyId,
              accountScope: material.accountScope,
            },
          });
        },
        (error: unknown) => {
          const message =
            error instanceof Error ? error.message : "Failed to resolve ZCode runtime auth";
          transport.respond(request.id, {
            headersApplied: false,
            errorMessage: message,
          });
        },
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
      transport.respond(request.id, {
        requestId: parsed.data.requestId,
        result: options.runCredentialCipher(parsed.data),
      });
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
