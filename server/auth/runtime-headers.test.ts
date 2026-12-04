import { describe, expect, it } from "vitest";
import { attachHostReverseRpcResponders } from "./runtime-headers";
import type { ZCodeNotification, ZCodeRequestId, ZCodeServerRequest } from "../transport/protocol";
import type { ZCodeTransport } from "../transport/stdio";

function createFakeTransport() {
  const responses: Array<{ id: ZCodeRequestId; result: unknown }> = [];
  const errors: Array<{ id: ZCodeRequestId; code: number; message: string }> = [];
  const serverRequestListeners: Array<(req: ZCodeServerRequest) => void> = [];

  const transport: ZCodeTransport = {
    async request() {
      return {};
    },
    notify() {},
    respond(id, result) {
      responses.push({ id, result });
    },
    respondError(id, code, message) {
      errors.push({ id, code, message });
    },
    onNotification(_listener: (notification: ZCodeNotification) => void) {
      return () => {};
    },
    onServerRequest(listener) {
      serverRequestListeners.push(listener);
      return () => {
        const idx = serverRequestListeners.indexOf(listener);
        if (idx >= 0) {
          serverRequestListeners.splice(idx, 1);
        }
      };
    },
    onStderr() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    async close() {},
  };

  function emitServerRequest(request: ZCodeServerRequest): void {
    for (const listener of serverRequestListeners) {
      listener(request);
    }
  }

  return { transport, responses, errors, emitServerRequest };
}

describe("runtime-headers", () => {
  it("leaves mirrored permission and user input requests for V4 resolution", () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: () => null,
      resolveProjectToken: async () => {
        throw new Error("Unexpected project token request");
      },
    });

    emitServerRequest({ id: 1, method: "interaction/requestPermission" });
    emitServerRequest({ id: 2, method: "interaction/requestUserInput" });

    expect(errors).toEqual([]);
    expect(responses).toEqual([]);
  });

  it.each([
    { id: 1, method: "automation/checkTaskBinding" },
    { id: 2, method: "automation/list" },
    { id: 3, method: "automation/create" },
    { id: "official-auth", method: "interaction/requestOfficialMcpAuthHeaders" },
  ])("rejects $method immediately with the original request ID", (request) => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: () => {
        throw new Error("Unexpected account auth request");
      },
      resolveProjectToken: async () => {
        throw new Error("Unexpected project token request");
      },
    });

    emitServerRequest(request);

    expect(errors).toEqual([
      { id: request.id, code: -32601, message: `Method not found: ${request.method}` },
    ]);
    expect(responses).toEqual([]);
  });

  it("answers runtime preferences, reply language, and provider runtime headers reverse RPCs", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();

    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: () => ({ type: "oauth", family: "zai" }),
      resolveProjectToken: async (family) => {
        expect(family).toBe("zai");
        return {
          token: "pat-live-1",
          apiKeyId: "key-1",
          accountScope: "scope-1",
        };
      },
    });

    emitServerRequest({ id: 10, method: "session/requestRuntimePreferences", params: {} });
    emitServerRequest({ id: 11, method: "session/readReplyLanguage", params: {} });
    emitServerRequest({
      id: 12,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toEqual([]);
    expect(responses).toEqual([
      {
        id: 10,
        result: {
          nativeSearchEnhancementsEnabled: false,
          memoryEnabled: false,
          askUserQuestionAutoResolutionEnabled: false,
        },
      },
      {
        id: 11,
        result: { language: "auto" },
      },
      {
        id: 12,
        result: {
          headersApplied: true,
          requestAuth: {
            apiKey: "pat-live-1",
            apiKeyId: "key-1",
            accountScope: "scope-1",
          },
        },
      },
    ]);
  });

  it("answers runtime headers with the manual key or an OAuth project token per auth source", async () => {
    const { transport, responses, emitServerRequest } = createFakeTransport();
    const exchanged: string[] = [];

    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: (providerId) =>
        providerId === "account:zai-individual-coding-plan"
          ? { type: "api-key", apiKey: "sk-manual" }
          : providerId === "account:bigmodel-individual-coding-plan"
            ? { type: "oauth", family: "bigmodel" }
            : null,
      resolveProjectToken: async (family) => {
        exchanged.push(family);
        return { token: "pat-bm", apiKeyId: "k", accountScope: "s" };
      },
    });

    emitServerRequest({
      id: 20,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });
    emitServerRequest({
      id: 21,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:bigmodel-individual-coding-plan" },
    });
    emitServerRequest({
      id: 22,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-team-coding-plan" },
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(exchanged).toEqual(["bigmodel"]);
    expect(responses).toEqual([
      { id: 20, result: { headersApplied: true, requestAuth: { apiKey: "sk-manual" } } },
      {
        id: 22,
        result: {
          headersApplied: false,
          errorMessage:
            "Unsupported account provider for runtime headers: account:zai-team-coding-plan",
        },
      },
      {
        id: 21,
        result: {
          headersApplied: true,
          requestAuth: { apiKey: "pat-bm", apiKeyId: "k", accountScope: "s" },
        },
      },
    ]);
  });
});
