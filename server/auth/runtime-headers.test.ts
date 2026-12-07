import { describe, expect, it } from "vitest";
import type { AccountProviderAuth } from "./account";
import type { ProjectTokenMaterial } from "./project-token";
import { ProjectTokenError } from "./project-token";
import { attachHostReverseRpcResponders } from "./runtime-headers";
import type { ZCodeNotification, ZCodeRequestId, ZCodeServerRequest } from "../transport/protocol";
import { ZCodeTransportClosedError, type ZCodeTransport } from "../transport/stdio";

/** Lets every answer that is pending settle before the test looks at what was sent. */
function flush(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  settle(value: T): void;
  fail(error: Error): void;
}

/** A promise the test settles or fails by hand, the way a person answers a keychain prompt. */
function deferred<T>(): Deferred<T> {
  let settle: (value: T) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    settle = resolvePromise;
    fail = rejectPromise;
  });
  return { promise, settle: (value) => settle(value), fail: (error) => fail(error) };
}

function createFakeTransport() {
  const responses: Array<{ id: ZCodeRequestId; result: unknown }> = [];
  const errors: Array<{ id: ZCodeRequestId; code: number; message: string }> = [];
  const serverRequestListeners: Array<(req: ZCodeServerRequest) => void> = [];
  let closed = false;

  const transport: ZCodeTransport = {
    async request() {
      return {};
    },
    notify() {},
    respond(id, result) {
      // The real transport throws once it closed, because nobody is left to read an answer.
      if (closed) throw new ZCodeTransportClosedError();
      responses.push({ id, result });
    },
    respondError(id, code, message) {
      if (closed) throw new ZCodeTransportClosedError();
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
    async close() {
      closed = true;
    },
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
});

// The OS keyring may hold an answer until a person answers a prompt. A session that closes in
// the meantime closes the transport, and an answer written to it throws.
describe("a transport that closed while an answer was pending", () => {
  function headersRequest(id: number): ZCodeServerRequest {
    return {
      id,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    };
  }

  async function unexpectedToken(): Promise<ProjectTokenMaterial> {
    throw new Error("Unexpected project token request");
  }

  it("gets no runtime headers after the credential store answered", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    const store = deferred<AccountProviderAuth | null>();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: () => store.promise,
      resolveProjectToken: unexpectedToken,
    });

    emitServerRequest(headersRequest(40));
    await transport.close();
    store.settle({ type: "api-key", apiKey: "sk-manual" });
    await flush();

    expect(responses).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("gets no answer to a credential store that failed after it closed", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    const store = deferred<AccountProviderAuth | null>();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: () => store.promise,
      resolveProjectToken: unexpectedToken,
    });

    emitServerRequest(headersRequest(41));
    await transport.close();
    store.fail(new Error("The user canceled the keychain prompt"));
    await flush();

    expect(responses).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("gets no project token that arrived after it closed", async () => {
    const { transport, responses, errors, emitServerRequest } = createFakeTransport();
    const token = deferred<ProjectTokenMaterial>();
    attachHostReverseRpcResponders(transport, {
      resolveAccountAuth: async () => ({ type: "oauth", family: "zai" }),
      resolveProjectToken: () => token.promise,
    });

    emitServerRequest(headersRequest(42));
    await transport.close();
    token.settle({ token: "project-token", apiKeyId: "k", accountScope: "s" });
    await flush();

    expect(responses).toEqual([]);
    expect(errors).toEqual([]);
  });
});
