import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { hashAccountKey, unavailable } from "@getpaseo/plugin/server/usage";
import { describe, expect, it } from "vitest";
import type { AccountProviderAuth } from "./auth/account";
import {
  createDefaultCredentialStoreDependencies,
  keyringBindingPath,
  type KeyringSources,
} from "./auth/credential-keyring";
import { encryptV2EnvForTest, fakeClock } from "./auth/credential-fixtures";
import type { CredentialStoreDependencies } from "./auth/credential-store";
import { ProjectTokenError } from "./auth/project-token-request";
import { installationFromEntry, type ZCodeInstallation } from "./install";
import {
  createZaiUsageSource,
  parseZaiUsage,
  pickZaiUsageSource,
  UnknownUsageAccountError,
} from "./usage";

/** A data directory with a sign-in, below a ZCode layout that no fixed location holds. */
const directory = resolve("/zcode-elsewhere");
const entry = join(directory, "Elsewhere", "resources", "glm", "zcode.cjs");
const dataDirectory = join(directory, "data");
const credentialsPath = join(dataDirectory, ".zcode", "v2", "credentials.json");
const personalConfigFile = join(dataDirectory, ".zcode", "v2", "provider_config.json");
const launch: ProviderLaunch = {
  command: "/runtime/node",
  args: [entry, "app-server", "--stdio"],
  env: { ZCODE_DATA_BASE_DIR: dataDirectory },
};

/** The keyring of a binding that holds no key, which notes each binding it is asked to load. */
function keyringWithoutKey(loaded: string[]): KeyringSources {
  return {
    platform: process.platform,
    arch: process.arch,
    load(id) {
      if (!id.endsWith(".node")) {
        // The plugin's own package does not load under Paseo, only the binding of ZCode does.
        throw new Error("The plugin's own package does not load under Paseo");
      }
      loaded.push(id);
      return {
        AsyncEntry: class {
          getPassword() {
            return Promise.resolve(null);
          }
        },
      };
    },
    fileState: () => undefined,
    recoveryGeneration: () => "",
    readSecretFile: () => null,
    ...fakeClock().timer,
    warn() {},
  };
}

/** Reads the files named here, and answers for no other the way a file system answers. */
function filesOf(files: Record<string, string>): (filePath: string) => string {
  return function readFile(filePath) {
    const content = files[filePath];
    if (content === undefined) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return content;
  };
}

/** Dependencies whose OS keyring holds no key, which read the files named here and no others. */
function storeIn(files: Record<string, string>): CredentialStoreDependencies {
  return {
    readFile: filesOf(files),
    async loadOsKey() {
      return null;
    },
    async reloadOsKey() {
      return null;
    },
    async waitForOsKey() {
      return null;
    },
    resolvedOsKey: () => undefined,
    resolveManagedSecret: () => null,
    resolveFallbackSecret: () => "test-secret",
  };
}

/** The dependencies of the keyring an installation ships, which read the given files and no others. */
function storeOfInstallation(
  env: Readonly<Record<string, string | undefined>>,
  installation: ZCodeInstallation | undefined,
  loaded: string[],
  files: Record<string, string>,
): CredentialStoreDependencies {
  const deps = createDefaultCredentialStoreDependencies(
    env,
    installation,
    keyringWithoutKey(loaded),
    { keys: new Map() },
  );
  return { ...deps, readFile: filesOf(files) };
}

/** A sign-in that the key of the keyring sealed, which makes its reader ask for that key first. */
const sealedSignIn = JSON.stringify({
  "oauth:zai:access_token": `enc:v2:os:${"a".repeat(24)}:AAAA.BBBB.CCCC`,
});

/** The only account discovery found, which the report is asked for. */
function sole<T>(items: readonly T[]): T {
  const [only] = items;
  if (!only) {
    throw new Error("Discovery found no account");
  }
  return only;
}

/** A personal configuration holding a Coding Plan key, which is a login of its own. */
const personalConfigWithKey = {
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: "zai-api",
          templateId: "zai-api",
          config: { access: { type: "zhipu-coding-plan-api-key", apiKey: "sk-desktop" } },
        },
      ],
    },
  },
};

/** A sign-in sealed with the secret of a launch, which the store opens for that launch alone. */
function signInSealedWith(secret: string): string {
  return JSON.stringify({
    "oauth:zai:access_token": encryptV2EnvForTest("Bearer zai-jwt", secret),
  });
}

/** Answers the three requests that mint a project token from the key of one project. */
function tokenExchange(): (url: string, init: RequestInit) => Promise<unknown> {
  return async function fetchJson(url) {
    if (url.endsWith("/getCustomerInfo")) {
      return {
        code: 200,
        data: {
          organizations: [
            {
              organizationId: "org-1",
              organizationName: "默认机构",
              projects: [{ projectId: "project-1", projectName: "默认项目" }],
            },
          ],
        },
      };
    }
    if (url.endsWith("/api_keys")) {
      return { code: 200, data: [{ apiKey: "key-1", name: "zcode-api-key" }] };
    }
    return {
      code: 200,
      data: {
        accessToken: "project-token",
        tokenType: "Bearer",
        expiresIn: 3_600,
        // 2100-01-01, after the clock of any run.
        expiresAt: 4_102_444_800,
      },
    };
  };
}

/** Asks Z.ai for the quota, which answers with the authorization each request carried. */
function quotaServer(status: number, body: unknown = null) {
  const authorizations: string[] = [];
  return {
    authorizations,
    async fetch(_url: string, init: RequestInit): Promise<Response> {
      authorizations.push(new Headers(init.headers).get("Authorization") ?? "");
      return Response.json(body, { status });
    },
  };
}

describe("the Z.ai usage source", () => {
  it("records the entry of the launch in the account that discovery finds", async () => {
    const readers: Array<ZCodeInstallation | undefined> = [];
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: (_env, installation) => {
        readers.push(installation);
        return storeIn({
          [credentialsPath]: JSON.stringify({ "oauth:zai:access_token": "Bearer zai-jwt" }),
        });
      },
      readPersonalProviderConfigFile: () => null,
    });

    expect(await usage.discover({ kind: "global", launch })).toEqual([
      {
        key: hashAccountKey(credentialsPath),
        harness: "ZCode",
        input: { baseDir: dataDirectory, personalConfigFile, source: "account", entry },
      },
    ]);
    expect(readers).toEqual([installationFromEntry(entry, process.platform)]);
  });

  it("finds the logins of a directory whose store the secret of the launch seals", async () => {
    const secret = "the-secret-of-the-launch";
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: (env, installation) =>
        storeOfInstallation(env, installation, [], {
          [credentialsPath]: signInSealedWith(secret),
        }),
      readPersonalProviderConfigFile: () => null,
    });

    expect(
      await usage.discover({
        kind: "global",
        launch: { ...launch, env: { ...launch.env, ZCODE_CREDENTIAL_SECRET: secret } },
      }),
    ).toEqual([
      {
        key: hashAccountKey(credentialsPath),
        harness: "ZCode",
        input: { baseDir: dataDirectory, personalConfigFile, source: "account", entry },
      },
    ]);
  });

  it("finds and reports the account of the credentials file that the launch assigns", async () => {
    const assigned = join(directory, "server", "credentials.json");
    const quota = quotaServer(200, { code: 200, success: true, data: { limits: [] } });
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: () =>
        storeIn({
          [assigned]: JSON.stringify({ "oauth:zai:access_token": "Bearer zai-jwt" }),
        }),
      readPersonalProviderConfigFile: () => null,
      fetchJson: tokenExchange(),
      fetch: quota.fetch,
    });

    const account = sole(
      await usage.discover({
        kind: "global",
        launch: { ...launch, env: { ...launch.env, ZCODE_CREDENTIALS_FILE: assigned } },
      }),
    );
    await usage.fetch(account.input);

    expect(account).toEqual({
      key: hashAccountKey(assigned),
      harness: "ZCode",
      input: { baseDir: dataDirectory, personalConfigFile, source: "account", entry },
    });
    expect(quota.authorizations).toEqual(["project-token"]);
  });

  it("finds the logins of a data directory below the home directory for ~/", async () => {
    const homeData = join(homedir(), "zc");
    const homeCredentials = join(homeData, ".zcode", "v2", "credentials.json");
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: () =>
        storeIn({
          [homeCredentials]: JSON.stringify({ "oauth:zai:access_token": "Bearer zai-jwt" }),
        }),
      readPersonalProviderConfigFile: () => null,
    });

    expect(
      await usage.discover({
        kind: "global",
        launch: { ...launch, env: { ZCODE_DATA_BASE_DIR: "~/zc" } },
      }),
    ).toEqual([
      {
        key: hashAccountKey(homeCredentials),
        harness: "ZCode",
        input: {
          baseDir: homeData,
          personalConfigFile: join(homeData, ".zcode", "v2", "provider_config.json"),
          source: "account",
          entry,
        },
      },
    ]);
  });

  it("asks for the token of a report in the name of the Desktop app that owns the installation", async () => {
    const tokenBodies: string[] = [];
    const exchange = tokenExchange();
    const entries: Array<string | undefined> = [];
    let version = "4.2.0";
    const quota = quotaServer(200, {
      code: 200,
      success: true,
      data: { level: "max", limits: [] },
    });
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: () =>
        storeIn({
          [credentialsPath]: JSON.stringify({ "oauth:zai:access_token": "Bearer zai-jwt" }),
        }),
      readPersonalProviderConfigFile: () => null,
      desktopVersion: (installation) => {
        entries.push(installation?.entry);
        return version;
      },
      fetchJson: async (url, init) => {
        if (url.endsWith("/access_tokens")) {
          tokenBodies.push(String(init.body));
        }
        return exchange(url, init);
      },
      fetch: quota.fetch,
    });
    const account = sole(await usage.discover({ kind: "global", launch }));

    await usage.fetch(account.input);
    // Desktop updates itself without a reload of the plugin.
    version = "4.3.0";
    await usage.fetch(account.input);

    expect(entries).toEqual([entry, entry]);
    expect(tokenBodies).toEqual([
      JSON.stringify({ clientType: "zcode", clientVersion: "4.2.0" }),
      JSON.stringify({ clientType: "zcode", clientVersion: "4.3.0" }),
    ]);
  });

  it("asks for a project token once across reports, while the token lasts", async () => {
    const requested: string[] = [];
    const exchange = tokenExchange();
    const quota = quotaServer(200, { code: 200, success: true, data: { limits: [] } });
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: () =>
        storeIn({
          [credentialsPath]: JSON.stringify({ "oauth:zai:access_token": "Bearer zai-jwt" }),
        }),
      readPersonalProviderConfigFile: () => null,
      desktopVersion: () => "4.2.0",
      fetchJson: async (url, init) => {
        requested.push(new URL(url).pathname);
        return exchange(url, init);
      },
      fetch: quota.fetch,
    });
    const account = sole(await usage.discover({ kind: "global", launch }));

    await usage.fetch(account.input);
    await usage.fetch(account.input);

    expect(requested).toEqual([
      "/api/biz/customer/getCustomerInfo",
      "/api/biz/v1/organization/org-1/projects/project-1/api_keys",
      "/api/biz/v1/organization/org-1/projects/project-1/api_keys/key-1/access_tokens",
    ]);
    expect(quota.authorizations).toEqual(["project-token", "project-token"]);
  });

  it("asks for a project token again once another account signed in between reports", async () => {
    const files = {
      [credentialsPath]: JSON.stringify({ "oauth:zai:access_token": "Bearer zai-jwt" }),
    };
    const exchanges: string[] = [];
    const exchange = tokenExchange();
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: () => storeIn(files),
      readPersonalProviderConfigFile: () => null,
      fetchJson: async (url, init) => {
        if (url.endsWith("/access_tokens")) {
          exchanges.push(new Headers(init.headers).get("Authorization") ?? "");
        }
        return exchange(url, init);
      },
      fetch: quotaServer(200, { code: 200, success: true, data: { limits: [] } }).fetch,
    });
    const account = sole(await usage.discover({ kind: "global", launch }));

    await usage.fetch(account.input);
    files[credentialsPath] = JSON.stringify({ "oauth:zai:access_token": "Bearer other-jwt" });
    await usage.fetch(account.input);

    expect(exchanges).toEqual(["Bearer zai-jwt", "Bearer other-jwt"]);
  });

  it("reads a report through the environment that discovery found the account with", async () => {
    const secret = "the-secret-of-the-launch";
    const sealedLaunch: ProviderLaunch = {
      ...launch,
      env: { ...launch.env, ZCODE_CREDENTIAL_SECRET: secret },
    };
    const created: Array<Readonly<Record<string, string | undefined>>> = [];
    const quota = quotaServer(200, {
      code: 200,
      success: true,
      data: {
        level: "max",
        limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 40 }],
      },
    });
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: (env, installation) => {
        created.push(env);
        return storeOfInstallation(env, installation, [], {
          [credentialsPath]: signInSealedWith(secret),
        });
      },
      readPersonalProviderConfigFile: () => null,
      fetchJson: tokenExchange(),
      fetch: quota.fetch,
    });
    const account = sole(await usage.discover({ kind: "global", launch: sealedLaunch }));

    const report = await usage.fetch(account.input);

    expect(quota.authorizations).toEqual(["project-token"]);
    expect(report).toEqual({
      status: "available",
      planLabel: "GLM Coding Max",
      windows: [
        {
          id: "five_hour",
          label: "5-hour",
          shortLabel: "5h",
          durationSeconds: 18_000,
          usedPct: 40,
          remainingPct: 60,
          resetsAt: null,
          summary: true,
        },
      ],
    });
    // One reader serves the discovery and the report, made with the environment of the launch.
    expect(created).toEqual([sealedLaunch.env]);
  });

  it("refuses a report for an account that no discovery of this process found", async () => {
    const made: string[] = [];
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: (env) => {
        made.push(env.ZCODE_DATA_BASE_DIR ?? "");
        return storeIn({});
      },
      readPersonalProviderConfigFile: () => null,
    });

    // A reader made here would know nothing of the environment the account was found with.
    await expect(
      usage.fetch({ baseDir: dataDirectory, personalConfigFile, source: "account", entry }),
    ).rejects.toThrow(UnknownUsageAccountError);
    expect(made).toEqual([]);
  });

  it("finds an account with the keyring binding of the installation that the launch names", async () => {
    const installed: Array<ZCodeInstallation | undefined> = [];
    const loaded: string[] = [];
    // The keyring holds no key, so the sign-in it sealed yields no account login, and the
    // personal key is the login the account is found with.
    const quota = quotaServer(401);
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: (env, installation) => {
        installed.push(installation);
        return storeOfInstallation(env, installation, loaded, {
          [credentialsPath]: sealedSignIn,
        });
      },
      readPersonalProviderConfigFile: () => personalConfigWithKey,
      fetch: quota.fetch,
    });
    const accounts = await usage.discover({ kind: "global", launch });
    const report = await usage.fetch(sole(accounts).input);

    expect(accounts).toEqual([
      {
        // An account on a personal key is kept by its configuration file.
        key: hashAccountKey(personalConfigFile),
        harness: "ZCode",
        input: { baseDir: dataDirectory, personalConfigFile, source: "personal", entry },
      },
    ]);
    // The report is read through the reader that discovery made, and makes none of its own.
    expect(installed).toEqual([
      {
        root: join(directory, "Elsewhere", "resources"),
        entry,
        builtinConfigPath: join(
          directory,
          "Elsewhere",
          "resources",
          "config",
          "provider",
          "zcode-builtin.json",
        ),
        appAsarPath: join(directory, "Elsewhere", "resources", "app.asar"),
        unpackedNodeModulesDir: join(
          directory,
          "Elsewhere",
          "resources",
          "app.asar.unpacked",
          "node_modules",
        ),
      },
    ]);
    expect(loaded).toEqual([
      keyringBindingPath(
        process.platform,
        process.arch,
        join(directory, "Elsewhere", "resources", "app.asar.unpacked", "node_modules"),
      ),
    ]);
    expect(quota.authorizations).toEqual(["sk-desktop"]);
    expect(report).toEqual(unavailable({ kind: "rejected", status: 401 }));
  });

  it("reports an input that this version did not write, instead of rejecting it", async () => {
    const created: string[] = [];
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: (env) => {
        created.push(env.ZCODE_DATA_BASE_DIR ?? "");
        return storeIn({});
      },
      readPersonalProviderConfigFile: () => null,
    });
    // An account found before the entry of the launch was recorded in it names no entry.
    const report = await usage.fetch({
      baseDir: dataDirectory,
      personalConfigFile,
      source: "account",
    });

    expect(report).toEqual(
      unavailable({
        kind: "no_quota",
        detail: "The stored Z.ai account is not one this version of the plugin can read.",
      }),
    );
    // Nothing of the login is read for an account that cannot be told apart.
    expect(created).toEqual([]);
  });

  it("reads a report through the installation that its entry names after one that named another", async () => {
    const moved = join(directory, "Moved", "resources", "glm", "zcode.cjs");
    const installed: Array<ZCodeInstallation | undefined> = [];
    const loaded: string[] = [];
    const quota = quotaServer(401);
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: (env, installation) => {
        installed.push(installation);
        return storeOfInstallation(env, installation, loaded, {
          [credentialsPath]: sealedSignIn,
        });
      },
      readPersonalProviderConfigFile: () => personalConfigWithKey,
      fetch: quota.fetch,
    });
    function launchOf(entry: string): ProviderLaunch {
      return { ...launch, args: [entry, "app-server", "--stdio"] };
    }
    const rejected = unavailable({ kind: "rejected", status: 401 });

    const first = sole(await usage.discover({ kind: "global", launch: launchOf(entry) }));
    const second = sole(await usage.discover({ kind: "global", launch: launchOf(moved) }));
    const reports = [await usage.fetch(first.input), await usage.fetch(second.input)];

    // An account found under a launch that names another installation has that installation
    // read its report, and neither report makes a reader of its own.
    expect([first.input, second.input]).toEqual([
      { baseDir: dataDirectory, personalConfigFile, source: "personal", entry },
      { baseDir: dataDirectory, personalConfigFile, source: "personal", entry: moved },
    ]);
    expect(installed.map((installation) => installation?.entry)).toEqual([entry, moved]);
    expect(loaded).toEqual([
      keyringBindingPath(
        process.platform,
        process.arch,
        join(directory, "Elsewhere", "resources", "app.asar.unpacked", "node_modules"),
      ),
      keyringBindingPath(
        process.platform,
        process.arch,
        join(directory, "Moved", "resources", "app.asar.unpacked", "node_modules"),
      ),
    ]);
    expect(quota.authorizations).toEqual(["sk-desktop", "sk-desktop"]);
    expect(reports).toEqual([rejected, rejected]);
  });
});

describe("Z.ai subscription usage", () => {
  it("reports the five-hour and monthly tool quotas from their documented fields", () => {
    expect(
      parseZaiUsage({
        code: 200,
        success: true,
        data: {
          level: "max",
          limits: [
            { type: "TIME_LIMIT", unit: 5, number: 1, usage: 100, remaining: 99 },
            {
              type: "TOKENS_LIMIT",
              unit: 3,
              number: 5,
              percentage: 40,
              nextResetTime: 1_800_000_000_000,
            },
            { type: "TOKENS_LIMIT", unit: 3, number: 1, percentage: 70 },
          ],
        },
      }),
    ).toEqual({
      status: "available",
      planLabel: "GLM Coding Max",
      windows: [
        {
          id: "five_hour",
          label: "5-hour",
          shortLabel: "5h",
          durationSeconds: 18_000,
          usedPct: 40,
          remainingPct: 60,
          resetsAt: "2027-01-15T08:00:00.000Z",
          summary: true,
        },
        {
          id: "monthly_tools",
          label: "Monthly tool calls",
          shortLabel: "Tools",
          usedPct: 1,
          remainingPct: 99,
          resetsAt: null,
        },
      ],
    });
  });

  it("reports a weekly token quota when the plan returns one", () => {
    expect(
      parseZaiUsage({
        code: 200,
        data: {
          limits: [
            {
              type: "CREDIT_LIMIT",
              unit: 6,
              number: 1,
              percentage: 25,
              nextResetTime: 1_800_000_000_000,
            },
          ],
        },
      }),
    ).toEqual({
      status: "available",
      windows: [
        {
          id: "weekly",
          label: "Weekly",
          shortLabel: "wk",
          durationSeconds: 604_800,
          usedPct: 25,
          remainingPct: 75,
          resetsAt: "2027-01-15T08:00:00.000Z",
          summary: true,
        },
      ],
    });
  });

  it("picks the login that runs the session model, or the account login outside a session", () => {
    const accountAuth: AccountProviderAuth = { type: "oauth", family: "zai" };
    const both = { accountAuth, personal: { providerId: "zai-api", apiKey: "sk-desktop" } };
    const personalOnly = { accountAuth: null, personal: both.personal };

    expect(pickZaiUsageSource(both, undefined)).toBe("account");
    expect(pickZaiUsageSource(both, "account:zai-individual-coding-plan")).toBe("account");
    expect(pickZaiUsageSource(both, "zai-api")).toBe("personal");
    expect(pickZaiUsageSource(both, "account:bigmodel-individual-coding-plan")).toBe(null);
    expect(pickZaiUsageSource(personalOnly, undefined)).toBe("personal");
    expect(pickZaiUsageSource(personalOnly, "account:zai-individual-coding-plan")).toBe(null);
    expect(pickZaiUsageSource({ accountAuth: null, personal: null }, undefined)).toBe(null);
  });

  it("reuses the credential reader when unrelated launch env vars differ across discoveries", async () => {
    let readerCount = 0;
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: () => {
        readerCount += 1;
        return storeIn({
          [credentialsPath]: JSON.stringify({ "oauth:zai:access_token": "Bearer zai-jwt" }),
        });
      },
      readPersonalProviderConfigFile: () => null,
    });

    await usage.discover({
      kind: "global",
      launch: { ...launch, env: { ...launch.env, TERM: "xterm-256color" } },
    });
    await usage.discover({
      kind: "global",
      launch: { ...launch, env: { ...launch.env, TERM: "dumb", FOO: "bar" } },
    });

    expect(readerCount).toBe(1);
  });

  it("maps 401/403 from token exchange to rejected and accepts nullable quota fields", async () => {
    expect(
      parseZaiUsage({
        code: 200,
        data: {
          level: null,
          limits: [
            {
              type: "TOKENS_LIMIT",
              unit: 3,
              number: 5,
              usage: null,
              remaining: null,
              currentValue: null,
              percentage: 20,
              nextResetTime: 0,
            },
            { type: "OTHER_LIMIT", unit: null, number: null },
          ],
        },
      }),
    ).toEqual({
      status: "available",
      windows: [
        {
          id: "five_hour",
          label: "5-hour",
          shortLabel: "5h",
          durationSeconds: 18_000,
          usedPct: 20,
          remainingPct: 80,
          resetsAt: null,
          summary: true,
        },
      ],
    });

    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: () =>
        storeIn({
          [credentialsPath]: JSON.stringify({ "oauth:zai:access_token": "Bearer zai-jwt" }),
        }),
      readPersonalProviderConfigFile: () => null,
      fetchJson: async () => {
        throw new ProjectTokenError("project_token_http_error", "HTTP 401", { status: 401 });
      },
    });
    const account = sole(await usage.discover({ kind: "global", launch }));
    expect(await usage.fetch(account.input)).toEqual(
      unavailable({ kind: "rejected", status: 401 }),
    );
  });
});
