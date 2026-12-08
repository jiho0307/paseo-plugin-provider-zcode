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
import type { CredentialStoreDependencies } from "./auth/credential-store";
import { installationFromEntry, type ZCodeInstallation } from "./install";
import { createZaiUsageSource, parseZaiUsage, pickZaiUsageSource } from "./usage";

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
    readKeychain: () => Promise.resolve(null),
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

  it("fetches with the keyring binding of the installation that the account names", async () => {
    const installed: Array<ZCodeInstallation | undefined> = [];
    const loaded: string[] = [];
    // A personal login finds no key to fetch with, so nothing leaves this process.
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: (env, installation) => {
        installed.push(installation);
        return storeOfInstallation(env, installation, loaded, {
          [credentialsPath]: sealedSignIn,
        });
      },
      readPersonalProviderConfigFile: () => null,
    });
    const report = await usage.fetch({
      baseDir: dataDirectory,
      personalConfigFile,
      source: "personal",
      entry,
    });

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
    expect(report).toEqual(
      unavailable({ kind: "no_quota", detail: "No Z.ai Coding Plan login was found." }),
    );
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
    const usage = createZaiUsageSource({
      createCredentialStoreDependencies: (env, installation) => {
        installed.push(installation);
        return storeOfInstallation(env, installation, loaded, {
          [credentialsPath]: sealedSignIn,
        });
      },
      readPersonalProviderConfigFile: () => null,
    });
    function input(entry: string) {
      return {
        baseDir: dataDirectory,
        personalConfigFile,
        source: "account",
        entry,
      };
    }

    const first = await usage.fetch(input(entry));
    const second = await usage.fetch(input(moved));

    // The second report comes from an account that discovery recorded after the command named
    // another installation, and its keyring has to be read through that one.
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
    expect([first, second]).toEqual([
      unavailable({ kind: "no_quota", detail: "No Z.ai Coding Plan login was found." }),
      unavailable({ kind: "no_quota", detail: "No Z.ai Coding Plan login was found." }),
    ]);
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
});
