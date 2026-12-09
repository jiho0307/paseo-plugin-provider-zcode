import { describe, expect, it } from "vitest";
import type { AccountProviderAuth } from "./account";
import type { ProjectTokenResolveOptions } from "./project-token";
import { ProjectTokenError } from "./project-token-request";
import type { OfficialMcpAuthAnswer, OfficialMcpAuthRequest } from "./official-mcp-auth";
import { attachHostReverseRpcResponders } from "./runtime-headers";
import { createFakeTransport, flush } from "./runtime-headers-fixtures";

describe("runtime-headers", () => {
  it("leaves mirrored permission and user input requests for V4 resolution", () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => null,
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
      resolveAccountAuth: async () => {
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

  it("names an unsupported method once in a warning, so a missing responder can be told from a failing one", () => {
    const { transport, emitServerRequest } = createFakeTransport();
    const warnings: string[] = [];
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => null,
      resolveProjectToken: async () => {
        throw new Error("Unexpected project token request");
      },
      warn: (message) => warnings.push(message),
    });

    emitServerRequest({ id: 1, method: "interaction/requestCredentialCipher" });
    emitServerRequest({ id: 2, method: "interaction/requestCredentialCipher" });

    expect(warnings).toEqual(["Unsupported ZCode request: interaction/requestCredentialCipher"]);
  });

  // Any language makes ZCode attach "Always respond in <language>" to the model's input.
  it.each([
    { answer: "null when none is set", replyLanguage: undefined, language: null },
    { answer: "the language that is set", replyLanguage: "Korean", language: "Korean" },
  ])("answers the reply language with $answer", ({ replyLanguage, language }) => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => {
        throw new Error("Unexpected account auth request");
      },
      resolveProjectToken: async () => {
        throw new Error("Unexpected project token request");
      },
      replyLanguage,
    });

    emitServerRequest({
      id: 11,
      method: "session/readReplyLanguage",
      params: { sessionId: "sess_1" },
    });

    expect(errors).toEqual([]);
    expect(responses).toEqual([{ id: 11, result: { language } }]);
  });

  it("answers runtime preferences and provider runtime headers reverse RPCs", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();

    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => ({ type: "oauth", family: "zai" }),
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
    emitServerRequest({
      id: 12,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });

    await flush();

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
      resolveAccountAuth: async (providerId) =>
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

    await flush();

    expect(exchanged).toEqual(["bigmodel"]);
    // The unsupported provider is answered at once. The others wait for the credential store, and
    // the OAuth one then waits for its project token.
    expect(responses).toEqual([
      {
        id: 22,
        result: {
          headersApplied: false,
          errorMessage:
            "Unsupported account provider for runtime headers: account:zai-team-coding-plan",
        },
      },
      { id: 20, result: { headersApplied: true, requestAuth: { apiKey: "sk-manual" } } },
      {
        id: 21,
        result: {
          headersApplied: true,
          requestAuth: { apiKey: "pat-bm", apiKeyId: "k", accountScope: "s" },
        },
      },
    ]);
  });

  it("hands the account a retry is made for to the token exchange, and answers its refusal", async () => {
    const { transport, responses, emitServerRequest } = createFakeTransport();
    const asked: Array<ProjectTokenResolveOptions | undefined> = [];
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => ({ type: "oauth", family: "zai" }),
      resolveProjectToken: async (_family, options) => {
        asked.push(options);
        throw new ProjectTokenError(
          "project_token_scope_invalidated",
          "project_token_scope_invalidated",
        );
      },
    });

    // ZCode names the token the model rejected and the account it was minted for.
    emitServerRequest({
      id: 30,
      method: "interaction/requestProviderRuntimeHeaders",
      params: {
        providerId: "account:zai-individual-coding-plan",
        rejectedProjectTokenFingerprint: "rejected-1",
        expectedAccountScope: "scope-1",
      },
    });

    await flush();

    expect(asked).toEqual([{ rejectedFingerprint: "rejected-1", expectedAccountScope: "scope-1" }]);
    expect(responses).toEqual([
      {
        id: 30,
        result: { headersApplied: false, errorMessage: "project_token_scope_invalidated" },
      },
    ]);
  });

  it("answers runtime headers only once the credential store was read", async () => {
    const { transport, responses, emitServerRequest } = createFakeTransport();
    let read: (auth: AccountProviderAuth | null) => void = () => {};
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: () =>
        new Promise<AccountProviderAuth | null>((resolve) => {
          read = resolve;
        }),
      resolveProjectToken: async () => {
        throw new Error("Unexpected project token request");
      },
    });

    emitServerRequest({
      id: 30,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });
    await flush();
    expect(responses).toEqual([]);

    // The OS keyring answered after a person allowed the keychain prompt.
    read({ type: "api-key", apiKey: "sk-manual" });
    await flush();
    expect(responses).toEqual([
      { id: 30, result: { headersApplied: true, requestAuth: { apiKey: "sk-manual" } } },
    ]);
  });

  it("applies no headers, and asks for no project token, when the store holds no login", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => null,
      resolveProjectToken: async () => {
        throw new Error("Unexpected project token request");
      },
    });

    emitServerRequest({
      id: 32,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });
    await flush();

    expect(responses).toEqual([
      {
        id: 32,
        result: {
          headersApplied: false,
          errorMessage: "No ZCode login found for account:zai-individual-coding-plan",
        },
      },
    ]);
    expect(errors).toEqual([]);
  });

  it("answers a project token exchange that brought no HTTP response with the code the agent of ZCode retries", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => ({ type: "oauth", family: "zai" }),
      resolveProjectToken: async () => {
        throw new ProjectTokenError("project_token_network_error", "project_token_network_error");
      },
    });

    emitServerRequest({
      id: 50,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });
    await flush();

    // Any other answer makes the agent end the turn, as it retries only this code.
    expect(responses).toEqual([]);
    expect(errors).toEqual([{ id: 50, code: -32033, message: "project_token_network_error" }]);
  });

  it("answers any other failure of a project token exchange with no headers applied", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => ({ type: "oauth", family: "zai" }),
      resolveProjectToken: async () => {
        throw new ProjectTokenError(
          "project_token_http_error",
          "ZCode token exchange failed with HTTP 403",
        );
      },
    });

    emitServerRequest({
      id: 51,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });
    await flush();

    expect(responses).toEqual([
      {
        id: 51,
        result: {
          headersApplied: false,
          errorMessage: "ZCode token exchange failed with HTTP 403",
        },
      },
    ]);
    expect(errors).toEqual([]);
  });

  it("applies no headers and names the reason when the credential store cannot be read", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => {
        throw new Error("EACCES: permission denied, open 'credentials.json'");
      },
      resolveProjectToken: async () => {
        throw new Error("Unexpected project token request");
      },
    });

    emitServerRequest({
      id: 31,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });
    await flush();

    expect(responses).toEqual([
      {
        id: 31,
        result: {
          headersApplied: false,
          errorMessage: "EACCES: permission denied, open 'credentials.json'",
        },
      },
    ]);
    expect(errors).toEqual([]);
  });

  it("answers cleanly when resolveProjectToken throws synchronously or times out", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    let mode: "sync-throw" | "timeout" = "sync-throw";
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => ({ type: "oauth", family: "zai" }),
      resolveProjectToken: () => {
        if (mode === "sync-throw") {
          throw new Error("sync failure");
        }
        return Promise.reject(
          new ProjectTokenError("project_token_timeout", "project_token_timeout"),
        );
      },
    });

    emitServerRequest({
      id: 32,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });
    await flush();

    mode = "timeout";
    emitServerRequest({
      id: 33,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });
    await flush();

    expect(responses).toEqual([
      { id: 32, result: { headersApplied: false, errorMessage: "sync failure" } },
    ]);
    expect(errors).toEqual([{ id: 33, code: -32033, message: "project_token_timeout" }]);
  });
});

describe("official MCP auth", () => {
  const request = {
    requestId: "official-mcp-auth:1",
    workspace: { workspacePath: "/work", workspaceKey: "/work" },
    pluginId: "zcode-site",
    consumer: "plugin-command",
    targetOrigin: "https://zcode.z.ai",
  };
  const headers: OfficialMcpAuthAnswer = {
    ok: true,
    headers: { Authorization: "Bearer zcode-jwt" },
  };

  it("answers with what its host resolved once that did", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    const asked: OfficialMcpAuthRequest[] = [];
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => {
        throw new Error("Unexpected account auth request");
      },
      resolveProjectToken: async () => {
        throw new Error("Unexpected project token request");
      },
      resolveOfficialMcpAuth: async (parsed) => {
        asked.push(parsed);
        return headers;
      },
    });

    emitServerRequest({
      id: "official-1",
      method: "interaction/requestOfficialMcpAuthHeaders",
      params: request,
    });
    // The OS keyring may hold the account, so nothing is answered before the host did.
    expect(responses).toEqual([]);

    await flush();

    expect(asked).toEqual([request]);
    expect(responses).toEqual([{ id: "official-1", result: headers }]);
    expect(errors).toEqual([]);
  });

  it("rejects a request outside the contract, and asks its host for nothing", () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    let asked = 0;
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => null,
      resolveProjectToken: async () => {
        throw new Error("Unexpected project token request");
      },
      resolveOfficialMcpAuth: async () => {
        asked += 1;
        return headers;
      },
    });

    emitServerRequest({
      id: "official-2",
      method: "interaction/requestOfficialMcpAuthHeaders",
      params: { ...request, mcpKey: "sites" },
    });

    expect(asked).toBe(0);
    expect(responses).toEqual([]);
    expect(errors).toEqual([
      {
        id: "official-2",
        code: -32602,
        message: "Invalid interaction/requestOfficialMcpAuthHeaders params",
      },
    ]);
  });

  it("answers that the auth is unavailable when its host fails, as ZCode does for a host that cannot resolve it", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => null,
      resolveProjectToken: async () => {
        throw new Error("Unexpected project token request");
      },
      resolveOfficialMcpAuth: async () => {
        throw new Error("EACCES: permission denied, open 'credentials.json'");
      },
    });

    emitServerRequest({
      id: "official-3",
      method: "interaction/requestOfficialMcpAuthHeaders",
      params: request,
    });
    await flush();

    expect(responses).toEqual([
      { id: "official-3", result: { ok: false, reason: "official_auth_unavailable" } },
    ]);
    expect(errors).toEqual([]);
  });
});
