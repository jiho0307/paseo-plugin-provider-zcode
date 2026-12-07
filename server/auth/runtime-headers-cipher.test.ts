import { describe, expect, it } from "vitest";
import type { ZCodeServerRequest } from "../transport/protocol";
import type { AccountProviderAuth } from "./account";
import type { CredentialCipherResult } from "./credential-cipher";
import type { ProjectTokenMaterial } from "./project-token";
import {
  attachHostReverseRpcResponders,
  type HostReverseRpcResponderOptions,
} from "./runtime-headers";
import { createFakeTransport, deferred, flush, type Deferred } from "./runtime-headers-fixtures";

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

    it.each<[string, (cipher: Deferred<CredentialCipherResult>) => void]>([
      ["a value", (cipher) => cipher.settle({ ok: true, value: "plain" })],
      ["a failure", (cipher) => cipher.fail(new Error("The user canceled the keychain prompt"))],
    ])("gets no cipher result after it closed, neither from %s", async (_, settle) => {
      const { transport, responses, errors, emitServerRequest } = createFakeTransport();
      const cipher = deferred<CredentialCipherResult>();
      attachHostReverseRpcResponders(transport, {
        resolveAccountAuth: async () => null,
        resolveProjectToken: unexpectedToken,
        runCredentialCipher: () => cipher.promise,
      });

      emitServerRequest({
        id: 43,
        method: "interaction/requestCredentialCipher",
        params: { requestId, operation: "decrypt", value: "enc:v2:os:abc:def" },
      });
      await transport.close();
      settle(cipher);
      await flush();

      expect(responses).toEqual([]);
      expect(errors).toEqual([]);
    });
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
