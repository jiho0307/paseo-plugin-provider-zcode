import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";
import { familyForProviderId, type AccountProviderAuth, type CodingPlanFamily } from "./account";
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

export interface HostReverseRpcResponderOptions {
  resolveAccountAuth(providerId: string): AccountProviderAuth | null;
  resolveProjectToken(
    family: CodingPlanFamily,
    options?: ProjectTokenResolveOptions,
  ): Promise<ProjectTokenMaterial>;
  replyLanguage?: string;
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
