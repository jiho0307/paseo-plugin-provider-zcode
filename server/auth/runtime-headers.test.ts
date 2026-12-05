import { describe, expect, it } from "vitest";
import type { AccountProviderAuth } from "./account";
import {
  attachHostReverseRpcResponders,
  type HostReverseRpcResponderOptions,
} from "./runtime-headers";
import type { ZCodeNotification, ZCodeRequestId, ZCodeServerRequest } from "../transport/protocol";
import type { ZCodeTransport } from "../transport/stdio";

/** Lets every answer that is pending settle before the test looks at what was sent. */
function flush(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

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

  it("answers runtime preferences, reply language, and provider runtime headers reverse RPCs", async () => {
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
    emitServerRequest({ id: 11, method: "session/readReplyLanguage", params: {} });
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
});

describe("credential cipher requests", () => {
  const requestId = "6d1a1f8e-3f1e-4a86-9a2b-2f0d6f3f9a10";
  // ZCode limits a plaintext to 1 MiB of UTF-8 and the sealed form to that after base64.
  const ciphertextAtLimit = "x".repeat(1_398_232);
  const plaintextAtLimit = "한".repeat(349_525);

  function optionsWithoutCipher(): HostReverseRpcResponderOptions {
    return {
      resolveAccountAuth: async () => null,
      resolveProjectToken: async () => {
        throw new Error("Unexpected project token request");
      },
    };
  }

  /** A cipher that serves every request and records what it was asked. */
  function recordingCipher() {
    const ran: Array<{ requestId: string; operation: string; value: string }> = [];
    const options: HostReverseRpcResponderOptions = {
      ...optionsWithoutCipher(),
      async runCredentialCipher(request) {
        ran.push(request);
        return { ok: true, value: "unused" };
      },
    };
    return { ran, options };
  }

  it("answers each request with the result of the cipher under the same request ID", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    const ran: unknown[] = [];
    attachHostReverseRpcResponders(transport, {
      ...optionsWithoutCipher(),
      async runCredentialCipher(request) {
        ran.push(request);
        return request.operation === "decrypt"
          ? { ok: true, value: "plain" }
          : {
              ok: false,
              error: { code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE", message: "locked" },
            };
      },
    });

    emitServerRequest({
      id: 1,
      method: "interaction/requestCredentialCipher",
      params: { requestId, operation: "decrypt", value: "enc:v2:os:abc:def" },
    });
    emitServerRequest({
      id: 2,
      method: "interaction/requestCredentialCipher",
      params: { requestId, operation: "encrypt", value: "plain" },
    });
    await flush();

    expect(ran).toEqual([
      { requestId, operation: "decrypt", value: "enc:v2:os:abc:def" },
      { requestId, operation: "encrypt", value: "plain" },
    ]);
    expect(responses).toEqual([
      { id: 1, result: { requestId, result: { ok: true, value: "plain" } } },
      {
        id: 2,
        result: {
          requestId,
          result: {
            ok: false,
            error: { code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE", message: "locked" },
          },
        },
      },
    ]);
    expect(errors).toEqual([]);
  });

  it.each([
    ["a request ID that is not a UUID", { requestId: "1", operation: "decrypt", value: "a" }],
    ["an operation outside the contract", { requestId, operation: "sign", value: "a" }],
    ["a missing value", { requestId, operation: "decrypt" }],
    [
      "a directory the request must not name",
      { requestId, operation: "decrypt", value: "a", directory: "/elsewhere" },
    ],
    [
      "a sealed value over the limit",
      { requestId, operation: "decrypt", value: `${ciphertextAtLimit}x` },
    ],
    [
      "a plaintext over the UTF-8 limit",
      { requestId, operation: "encrypt", value: `${plaintextAtLimit}한` },
    ],
  ])("rejects %s as invalid params without running the cipher", (_, params) => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    const cipher = recordingCipher();
    attachHostReverseRpcResponders(transport, cipher.options);

    emitServerRequest({ id: 7, method: "interaction/requestCredentialCipher", params });

    expect(cipher.ran).toEqual([]);
    expect(responses).toEqual([]);
    expect(errors).toEqual([{ id: 7, code: -32602, message: "Credential cipher is unavailable" }]);
  });

  it("serves a value at each limit", async () => {
    const { transport, responses, emitServerRequest } = createFakeTransport();
    const cipher = recordingCipher();
    attachHostReverseRpcResponders(transport, cipher.options);

    emitServerRequest({
      id: 1,
      method: "interaction/requestCredentialCipher",
      params: { requestId, operation: "decrypt", value: ciphertextAtLimit },
    });
    emitServerRequest({
      id: 2,
      method: "interaction/requestCredentialCipher",
      params: { requestId, operation: "encrypt", value: plaintextAtLimit },
    });
    await flush();

    expect(cipher.ran.map((request) => request.operation)).toEqual(["decrypt", "encrypt"]);
    expect(responses).toEqual([
      { id: 1, result: { requestId, result: { ok: true, value: "unused" } } },
      { id: 2, result: { requestId, result: { ok: true, value: "unused" } } },
    ]);
  });

  it("answers only after the keyring answered the cipher", async () => {
    const { transport, responses, emitServerRequest } = createFakeTransport();
    let finish: () => void = () => {};
    attachHostReverseRpcResponders(transport, {
      ...optionsWithoutCipher(),
      runCredentialCipher: () =>
        new Promise((resolve) => {
          finish = () => resolve({ ok: true, value: "plain" });
        }),
    });

    emitServerRequest({
      id: 1,
      method: "interaction/requestCredentialCipher",
      params: { requestId, operation: "decrypt", value: "enc:v2:os:abc:def" },
    });
    await flush();
    expect(responses).toEqual([]);

    finish();
    await flush();
    expect(responses).toEqual([
      { id: 1, result: { requestId, result: { ok: true, value: "plain" } } },
    ]);
  });

  it("answers a cipher that fails with an error, which app-server reports as an unavailable store", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    attachHostReverseRpcResponders(transport, {
      ...optionsWithoutCipher(),
      runCredentialCipher: async () => {
        throw new Error("The OS keyring did not answer");
      },
    });

    emitServerRequest({
      id: 1,
      method: "interaction/requestCredentialCipher",
      params: { requestId, operation: "decrypt", value: "enc:v2:os:abc:def" },
    });
    await flush();

    expect(responses).toEqual([]);
    expect(errors).toEqual([{ id: 1, code: -32603, message: "Credential cipher is unavailable" }]);
  });

  it("stays an unsupported request when no cipher is wired", () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    const warnings: string[] = [];
    attachHostReverseRpcResponders(transport, {
      ...optionsWithoutCipher(),
      warn: (message) => warnings.push(message),
    });

    emitServerRequest({
      id: 1,
      method: "interaction/requestCredentialCipher",
      params: { requestId, operation: "decrypt", value: "enc:v2:os:abc:def" },
    });

    expect(responses).toEqual([]);
    expect(errors).toEqual([
      { id: 1, code: -32601, message: "Method not found: interaction/requestCredentialCipher" },
    ]);
    expect(warnings).toEqual(["Unsupported ZCode request: interaction/requestCredentialCipher"]);
  });
});
