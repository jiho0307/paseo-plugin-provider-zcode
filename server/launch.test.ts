import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeTransport, flush } from "./auth/runtime-headers-fixtures";
import {
  defaultPrepareTransport,
  personalProviderConfigFilePath,
  withBuiltinProviderConfigEnv,
} from "./launch";
import { createFakeZCodeTransport, flushMicrotasks } from "./provider-fixtures";

describe("personalProviderConfigFilePath", () => {
  it("prefers the launch override over the data base directory default", () => {
    expect(personalProviderConfigFilePath({ ZCODE_DATA_BASE_DIR: "/data" })).toBe(
      join("/data", ".zcode", "v2", "provider_config.json"),
    );
    expect(
      personalProviderConfigFilePath({
        ZCODE_DATA_BASE_DIR: "/data",
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "/custom/provider_config.json",
      }),
    ).toBe("/custom/provider_config.json");
  });
});

describe("withBuiltinProviderConfigEnv", () => {
  const launch = {
    command: "/runtime/node",
    args: [],
    env: { PATH: "/usr/bin", ZCODE_DATA_BASE_DIR: "/data" },
  };

  it("passes both configuration paths and the Desktop version to app-server", () => {
    expect(
      withBuiltinProviderConfigEnv(launch, {
        path: "/builtin.json",
        revision: 47,
        appVersion: "4.1.2",
      }),
    ).toEqual({
      ...launch,
      env: {
        PATH: "/usr/bin",
        ZCODE_DATA_BASE_DIR: "/data",
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/builtin.json",
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join("/data", ".zcode", "v2", "provider_config.json"),
        ZCODE_APP_VERSION: "4.1.2",
      },
    });
  });

  it("leaves ZCODE_APP_VERSION alone when the Desktop version is unknown", () => {
    const prepared = withBuiltinProviderConfigEnv(launch, { path: "/builtin.json", revision: 47 });
    expect(prepared.env.ZCODE_APP_VERSION).toBeUndefined();
    expect(prepared.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe("/builtin.json");
  });

  it("keeps a ZCODE_APP_VERSION that the launch names over the Desktop version", () => {
    const prepared = withBuiltinProviderConfigEnv(
      { ...launch, env: { ...launch.env, ZCODE_APP_VERSION: "9.9.9" } },
      { path: "/builtin.json", revision: 47, appVersion: "4.1.2" },
    );
    expect(prepared.env.ZCODE_APP_VERSION).toBe("9.9.9");
  });
});

describe("defaultPrepareTransport", () => {
  it("finishes startup while the keyring is pending and applies the account config when it answers", async () => {
    const { transport, calls } = createFakeZCodeTransport();
    const deadline = new AbortController();
    const store = Promise.withResolvers<Record<string, string>>();
    const preparing = defaultPrepareTransport(
      transport,
      {
        command: "node",
        args: [],
        env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/builtin.json" },
      },
      {
        startupDeadline: deadline.signal,
        readStore: () => store.promise,
        readBuiltin: () => ({
          revision: 47,
          config: {
            providerConfigRules: {
              providerRules: [
                {
                  providerId: "account:zai-individual-coding-plan",
                  config: {
                    builtinModelIds: ["GLM-5.3-Flash"],
                    access: { type: "zhipu-account", accountType: "zai" },
                  },
                },
              ],
            },
          },
        }),
      },
    );

    let state = "waiting";
    void preparing.then(() => {
      state = "ready";
    });
    deadline.abort();
    await flushMicrotasks();
    expect(state).toBe("ready");
    expect(calls).toEqual([]);

    store.resolve({ "oauth:zai:access_token": "a-test-login-token" });
    await flushMicrotasks();
    expect(calls).toEqual([
      {
        method: "provider/updateAccountConfig",
        params: expect.objectContaining({
          providers: {
            "account:zai-individual-coding-plan": {
              builtinModelIds: ["GLM-5.3-Flash"],
              access: { type: "zhipu-account", entitled: true },
            },
          },
        }),
      },
    ]);
  });

  it("asks for a project token in the name of the Desktop app whose ZCode it runs", async () => {
    const { transport, emitServerRequest } = createFakeTransport();
    const tokenBodies: string[] = [];
    await defaultPrepareTransport(
      transport,
      { command: "node", args: [], env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/builtin.json" } },
      {
        readStore: async () => ({ "oauth:zai:access_token": "a-test-login-token" }),
        readBuiltin: () => null,
        resolveBuiltin: () => ({ path: "/builtin.json", revision: 47, appVersion: "4.2.0" }),
        fetchJson: async (url, init) => {
          if (url.endsWith("/getCustomerInfo")) {
            return {
              data: {
                organizations: [
                  {
                    organizationId: "org-1",
                    organizationName: "默认机构",
                    projects: [{ projectId: "proj-1", projectName: "默认项目" }],
                  },
                ],
              },
            };
          }
          if (url.endsWith("/api_keys")) {
            return { data: [{ apiKey: "key-1", name: "zcode-api-key" }] };
          }
          tokenBodies.push(String(init.body));
          return {
            code: 200,
            data: {
              accessToken: "pat-token",
              tokenType: "Bearer",
              expiresIn: 3_600,
              // 2100-01-01, after the clock of any run.
              expiresAt: 4_102_444_800,
            },
          };
        },
      },
    );

    emitServerRequest({
      id: 1,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });
    await flush();

    expect(tokenBodies).toEqual([JSON.stringify({ clientType: "zcode", clientVersion: "4.2.0" })]);
  });
});
