import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  credentialsFile,
  fakeHome,
  fakeSources,
  freshMemory,
  inDirectory,
  installation,
  sealedForKeyring,
  storeDependencies,
} from "./auth/credential-fixtures";
import type { CredentialStoreDependencies } from "./auth/credential-store";
import { createDefaultCredentialStoreDependencies } from "./auth/credential-keyring";
import { createFakeTransport, flush } from "./auth/runtime-headers-fixtures";
import {
  createLaunchReaders,
  defaultPrepareTransport,
  personalProviderConfigFilePath,
  withBuiltinProviderConfigEnv,
} from "./launch";
import { createFakeZCodeTransport, flushMicrotasks } from "./provider-fixtures";
import {
  ZCodeRequestTimeoutError,
  ZCodeRpcError,
  ZCodeTransportClosedError,
} from "./transport/stdio";

describe("personalProviderConfigFilePath", () => {
  it("prefers the launch override over the data base directory default", () => {
    expect(personalProviderConfigFilePath({ ZCODE_DATA_BASE_DIR: "/data" })).toBe(
      join(resolve("/data"), ".zcode", "v2", "provider_config.json"),
    );
    expect(
      personalProviderConfigFilePath({
        ZCODE_DATA_BASE_DIR: "/data",
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "/custom/provider_config.json",
      }),
    ).toBe("/custom/provider_config.json");
  });

  it("finds the file in the data directory that ZCode takes, below the home directory for ~/", () => {
    expect(personalProviderConfigFilePath({ ZCODE_DATA_BASE_DIR: "~/zc" })).toBe(
      join(homedir(), "zc", ".zcode", "v2", "provider_config.json"),
    );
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
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(
          resolve("/data"),
          ".zcode",
          "v2",
          "provider_config.json",
        ),
        ZCODE_APP_VERSION: "4.1.2",
        ZCODE_BASE_URL: "https://zcode.z.ai",
      },
    });
  });

  it("names the ZCode API for the process from the endpoint the launch names", () => {
    expect(
      withBuiltinProviderConfigEnv(
        {
          ...launch,
          env: { ...launch.env, ZCODE_ENV: "test", ZCODE_TEST_BASE_URL: "https://test.example" },
        },
        { path: "/builtin.json", revision: 47 },
      ).env,
    ).toEqual({
      PATH: "/usr/bin",
      ZCODE_DATA_BASE_DIR: "/data",
      ZCODE_ENV: "test",
      ZCODE_TEST_BASE_URL: "https://test.example",
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/builtin.json",
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(
        resolve("/data"),
        ".zcode",
        "v2",
        "provider_config.json",
      ),
      ZCODE_BASE_URL: "https://test.example",
    });
  });

  it("keeps a ZCODE_BASE_URL that the launch names as it is named", () => {
    expect(
      withBuiltinProviderConfigEnv(
        { ...launch, env: { ...launch.env, ZCODE_BASE_URL: "https://zcode.example/api" } },
        { path: "/builtin.json", revision: 47 },
      ).env.ZCODE_BASE_URL,
    ).toBe("https://zcode.example/api");
  });

  it("names no ZCode API while the launch names none that is a URL over http or https", () => {
    expect(
      withBuiltinProviderConfigEnv(
        { ...launch, env: { ...launch.env, ZCODE_ENDPOINT_ORIGIN: "ftp://zcode.example" } },
        { path: "/builtin.json", revision: 47 },
      ).env,
    ).toEqual({
      PATH: "/usr/bin",
      ZCODE_DATA_BASE_DIR: "/data",
      ZCODE_ENDPOINT_ORIGIN: "ftp://zcode.example",
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/builtin.json",
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(
        resolve("/data"),
        ".zcode",
        "v2",
        "provider_config.json",
      ),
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

describe("createLaunchReaders", () => {
  const key = randomBytes(32);
  // A launch whose data directory ZCode bound to the key of the OS keyring.
  const launch = { command: "node", args: [], env: { ZCODE_DATA_BASE_DIR: fakeHome } };
  const signedOut = {
    command: "node",
    args: [],
    env: { ZCODE_DATA_BASE_DIR: "/fake/signed-out" },
  };

  /** Readers on one fake keyring that share what they remember, which hold one bound directory. */
  function readersOn(fake: ReturnType<typeof fakeSources>) {
    const memory = freshMemory();
    const created: CredentialStoreDependencies[] = [];
    const readers = createLaunchReaders((readerLaunch) => {
      const reader = inDirectory(
        createDefaultCredentialStoreDependencies(
          readerLaunch.env,
          installation,
          fake.sources,
          memory,
        ),
        { [credentialsFile]: sealedForKeyring },
      );
      created.push(reader);
      return reader;
    });
    return { readers, created, memory };
  }

  it("names no key at once, and asks no keyring, in a directory that holds no value its key sealed", async () => {
    const fake = fakeSources({ password: () => key.toString("base64url") });
    const { readers } = readersOn(fake);

    await expect(readers.catalogueOsKey(signedOut)).resolves.toBeNull();
    expect(fake.asked.constructed).toEqual([]);
  });

  it("gives the first connection of a launch the reader the key of its catalogue waited on, and every later one its own", async () => {
    const { readers, created } = readersOn(
      fakeSources({ password: () => key.toString("base64url") }),
    );
    const otherLaunch = {
      command: "node",
      args: [],
      env: { ZCODE_DATA_BASE_DIR: "/fake/other" },
    };
    await readers.catalogueOsKey(launch);
    await readers.catalogueOsKey(otherLaunch);

    // The launch of a connection names the provider configuration files as well.
    const first = readers.connectionReader({
      ...launch,
      env: { ...launch.env, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/builtin.json" },
    });
    const second = readers.connectionReader(launch);
    const otherFirst = readers.connectionReader(otherLaunch);
    const otherSecond = readers.connectionReader(otherLaunch);

    expect(first).toBe(created[0]);
    expect(otherFirst).toBe(created[1]);
    expect(second).toBe(created[2]);
    expect(otherSecond).toBe(created[3]);
    expect(created).toHaveLength(4);
  });

  it("keeps a refusal for the connection that takes the load over, and lets a later connection ask again", async () => {
    const fake = fakeSources({ readError: new Error("The keyring is locked") });
    const { readers } = readersOn(fake);
    const { transport } = createFakeZCodeTransport();
    const prepare = (preparing: typeof launch) =>
      defaultPrepareTransport(transport, preparing, {
        storeDependencies: readers.connectionReader,
        readBuiltin: () => null,
        resolveBuiltin: () => ({ path: "/builtin.json", revision: 47 }),
      });

    // The keyring refused the load that the key of the catalogue waited on.
    await expect(readers.catalogueOsKey(launch)).resolves.toBeNull();
    await prepare(launch);
    expect(fake.asked.constructed).toHaveLength(1);
    expect(fake.warnings).toEqual([
      "Cannot read the OS keyring, so ZCode account credentials are skipped: The keyring is locked",
    ]);

    await prepare(launch);
    expect(fake.asked.constructed).toHaveLength(2);
    expect(fake.warnings).toHaveLength(2);
  });

  it("reads the key of the credentials file the launch assigns, with a reader of its own", async () => {
    const { readers, created } = readersOn(
      fakeSources({ password: () => key.toString("base64url") }),
    );
    const assigned = {
      ...signedOut,
      env: { ...signedOut.env, ZCODE_CREDENTIALS_FILE: credentialsFile },
    };

    await expect(readers.catalogueOsKey(signedOut)).resolves.toBeNull();
    await expect(readers.catalogueOsKey(assigned)).resolves.toEqual(key);
    expect(created).toHaveLength(2);
  });

  it("names the key on hand for the key of a later catalogue, and asks the keyring for nothing", async () => {
    const fake = fakeSources({ password: () => key.toString("base64url") });
    const { readers, memory } = readersOn(fake);
    await expect(readers.catalogueOsKey(launch)).resolves.toEqual(key);
    readers.connectionReader(launch);

    // ZCode reset the directory, which no key of a catalogue waits to learn.
    memory.keys.clear();
    await expect(readers.catalogueOsKey(launch)).resolves.toBeNull();
    expect(fake.asked.constructed).toHaveLength(1);
  });
});

describe("defaultPrepareTransport", () => {
  const launch = {
    command: "node",
    args: [],
    env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/builtin.json", ZCODE_DATA_BASE_DIR: fakeHome },
  };
  // A keyring that answered with a key, for the tests that do not look at the keyring, in a
  // directory bound to it.
  const answered = inDirectory(storeDependencies(randomBytes(32)).deps, {
    [credentialsFile]: sealedForKeyring,
  });
  const builtin = {
    revision: 47,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: "account:zai-individual-coding-plan",
            config: {
              builtinModelIds: ["GLM-5.3-Flash"],
              access: { type: "zhipu-account", accountType: "zai", mode: "individual-coding-plan" },
            },
          },
        ],
      },
    },
  };
  const accountConfigPush = {
    method: "provider/updateAccountConfig",
    params: expect.objectContaining({
      providers: {
        "account:zai-individual-coding-plan": {
          builtinModelIds: ["GLM-5.3-Flash"],
          access: { type: "zhipu-account", entitled: true },
        },
      },
    }),
  };

  it("asks no keyring, and waits for nothing, in a directory that holds no value its key sealed", async () => {
    const { transport } = createFakeZCodeTransport();
    const waits: string[] = [];
    await defaultPrepareTransport(
      transport,
      { ...launch, env: { ...launch.env, ZCODE_DATA_BASE_DIR: "/fake/signed-out" } },
      {
        storeDependencies: () => ({
          ...answered,
          waitForOsKey(filePath) {
            waits.push(filePath);
            return new Promise(() => {});
          },
        }),
        readBuiltin: () => null,
      },
    );

    expect(waits).toEqual([]);
  });

  it("serves once the budget of the load of the key is spent, and gets the account configuration when the keyring answers", async () => {
    const { transport, calls } = createFakeZCodeTransport();
    const store = Promise.withResolvers<Record<string, string>>();
    const key = Promise.withResolvers<Buffer | null | undefined>();
    const preparing = defaultPrepareTransport(transport, launch, {
      storeDependencies: () => ({ ...answered, waitForOsKey: () => key.promise }),
      readStore: () => store.promise,
      readBuiltin: () => builtin,
    });

    let state = "waiting";
    void preparing.then(() => {
      state = "ready";
    });
    key.resolve(undefined);
    await flushMicrotasks();
    expect(state).toBe("ready");
    expect(calls).toEqual([]);

    store.resolve({ "oauth:zai:access_token": "a-test-login-token" });
    await flushMicrotasks();
    expect(calls).toEqual([accountConfigPush]);
  });

  it("waits for the account configuration once the keyring answered within its budget", async () => {
    const { transport, calls } = createFakeZCodeTransport();
    const store = Promise.withResolvers<Record<string, string>>();
    const key = Promise.withResolvers<Buffer | null | undefined>();
    const preparing = defaultPrepareTransport(transport, launch, {
      storeDependencies: () => ({ ...answered, waitForOsKey: () => key.promise }),
      readStore: () => store.promise,
      readBuiltin: () => builtin,
    });

    let state = "waiting";
    void preparing.then(() => {
      state = "ready";
    });
    key.resolve(randomBytes(32));
    await flushMicrotasks();
    expect(state).toBe("waiting");

    store.resolve({ "oauth:zai:access_token": "a-test-login-token" });
    await flushMicrotasks();
    expect(state).toBe("ready");
    expect(calls).toEqual([accountConfigPush]);
  });

  it("still returns within the budget if account preparation stalls after the initial key answered", async () => {
    const { transport, calls } = createFakeZCodeTransport();
    const store = Promise.withResolvers<Record<string, string>>();
    await defaultPrepareTransport(transport, launch, {
      storeDependencies: () => ({ ...answered, waitForOsKey: async () => randomBytes(32) }),
      readStore: () => store.promise,
      readBuiltin: () => builtin,
      budgetMs: 10,
    });

    expect(calls).toEqual([]);
    store.resolve({ "oauth:zai:access_token": "a-test-login-token" });
    await flushMicrotasks();
    expect(calls).toEqual([accountConfigPush]);
  });

  it.each<[string, Error, string[]]>([
    [
      "warns of a push of the account configuration that ZCode did not answer",
      new ZCodeRequestTimeoutError("provider/updateAccountConfig", 10_000),
      [
        "Failed to prepare ZCode account configuration: ZCode RPC request timed out after 10000ms: provider/updateAccountConfig",
      ],
    ],
    [
      "warns of a push of the account configuration that ZCode refused",
      new ZCodeRpcError(-32602, "Invalid params"),
      ["Failed to prepare ZCode account configuration: Invalid params"],
    ],
    [
      "leaves out a push of the account configuration to a process that is gone",
      new ZCodeTransportClosedError(),
      [],
    ],
  ])("%s", async (_, failure, expected) => {
    const { transport } = createFakeTransport();
    const warnings: string[] = [];
    await defaultPrepareTransport(
      {
        ...transport,
        async request() {
          throw failure;
        },
      },
      launch,
      {
        storeDependencies: () => answered,
        readStore: async () => ({ "oauth:zai:access_token": "a-test-login-token" }),
        readBuiltin: () => builtin,
        warn: (message) => warnings.push(message),
      },
    );

    expect(warnings).toEqual(expected);
  });

  it("asks for a project token in the name of the Desktop app whose ZCode it runs", async () => {
    const { transport, emitServerRequest } = createFakeTransport();
    const tokenBodies: string[] = [];
    await defaultPrepareTransport(transport, launch, {
      storeDependencies: () => answered,
      readStore: async () => ({ "oauth:zai:access_token": "a-test-login-token" }),
      readBuiltin: () => null,
      resolveBuiltin: () => ({ path: "/builtin.json", revision: 47, appVersion: "4.2.0" }),
      fetchJson: async (url, init) => {
        if (url.endsWith("/getCustomerInfo")) {
          return {
            code: 200,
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
          return { code: 200, data: [{ apiKey: "key-1", name: "zcode-api-key" }] };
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
    });

    emitServerRequest({
      id: 1,
      method: "interaction/requestProviderRuntimeHeaders",
      params: { providerId: "account:zai-individual-coding-plan" },
    });
    await flush();

    expect(tokenBodies).toEqual([JSON.stringify({ clientType: "zcode", clientVersion: "4.2.0" })]);
  });

  describe("the identity of an official MCP server", () => {
    const account = {
      "oauth:active_provider": "zai",
      "oauth:zai:user_info": JSON.stringify({ user_id: "user-1" }),
      "oauth:zai:access_token": "zai-login-token",
      zcodejwttoken: "zcode-jwt",
    };
    const resolved = {
      ok: true,
      headers: {
        Authorization: "Bearer zcode-jwt",
        "X-Bigmodel-Authorization": "Bearer zai-login-token",
        "Bigmodel-Target-Type": "PERSONAL",
      },
    };

    it.each<{ what: string; env: Record<string, string>; origin: string }>([
      {
        what: "the ZCode API of the launch",
        env: { ZCODE_BASE_URL: "https://zcode.example" },
        origin: "https://zcode.example",
      },
      {
        what: "a ZCode API on the loopback interface that the launch lists for development",
        env: {
          ZCODE_BASE_URL: "http://127.0.0.1:3999",
          ZCODE_OFFICIAL_MCP_DEV_TRUSTED_ORIGINS: "http://127.0.0.1:3999",
        },
        origin: "http://127.0.0.1:3999",
      },
    ])(
      "answers a server that names $what with the account and its Coding Plan",
      async ({ env, origin }) => {
        const { transport, responses, emitServerRequest } = createFakeTransport();
        await defaultPrepareTransport(
          transport,
          { ...launch, env: { ...launch.env, ...env } },
          {
            storeDependencies: () => answered,
            readStore: async () => account,
            readBuiltin: () => builtin,
          },
        );

        emitServerRequest({
          id: 1,
          method: "interaction/requestOfficialMcpAuthHeaders",
          params: {
            requestId: "official-mcp-auth:1",
            workspace: { workspacePath: "/work", workspaceKey: "/work" },
            pluginId: "image-search",
            mcpKey: "image_search",
            targetOrigin: origin,
          },
        });
        await flush();

        expect(responses).toEqual([{ id: 1, result: resolved }]);
      },
    );

    it("refuses a server of another origin before it reads the account", async () => {
      const { transport, responses, emitServerRequest } = createFakeTransport();
      let reads = 0;
      await defaultPrepareTransport(transport, launch, {
        storeDependencies: () => answered,
        readStore: async () => {
          reads += 1;
          return account;
        },
        readBuiltin: () => builtin,
      });
      // The account configuration of the connection read the account first.
      expect(reads).toBe(1);

      emitServerRequest({
        id: 1,
        method: "interaction/requestOfficialMcpAuthHeaders",
        params: {
          requestId: "official-mcp-auth:1",
          workspace: { workspacePath: "/work", workspaceKey: "/work" },
          pluginId: "image-search",
          mcpKey: "image_search",
          targetOrigin: "https://other.example",
        },
      });
      await flush();

      expect(responses).toEqual([
        { id: 1, result: { ok: false, reason: "official_mcp_origin_untrusted" } },
      ]);
      expect(reads).toBe(1);
    });
  });
});
