import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { hashAccountKey, unavailable } from "@getpaseo/plugin/server/usage";
import { describe, expect, it } from "vitest";
import type { AccountProviderAuth } from "./auth/account";
import {
  createDefaultCredentialStoreDependencies,
  keyringBindingPath,
  type KeyringSources,
} from "./auth/credential-store";
import type { ZCodeInstallation } from "./install";
import { createZaiUsageSource, parseZaiUsage, pickZaiUsageSource } from "./usage";

/** A data directory with a sign-in, below a ZCode layout that no fixed location holds. */
function layout() {
  const directory = mkdtempSync(join(tmpdir(), "zcode-usage-"));
  const entry = join(directory, "Elsewhere", "resources", "glm", "zcode.cjs");
  const dataDirectory = join(directory, "data");
  const credentialsPath = join(dataDirectory, ".zcode", "v2", "credentials.json");
  mkdirSync(dirname(credentialsPath), { recursive: true });
  return {
    directory,
    entry,
    dataDirectory,
    credentialsPath,
    personalConfigFile: join(dataDirectory, ".zcode", "v2", "provider_config.json"),
  };
}

describe("the Z.ai usage source", () => {
  it("records the entry of the launch in the account that discovery finds", async () => {
    const { directory, entry, dataDirectory, credentialsPath, personalConfigFile } = layout();
    try {
      writeFileSync(
        credentialsPath,
        JSON.stringify({ "oauth:zai:access_token": "Bearer zai-jwt" }),
      );
      const launch: ProviderLaunch = {
        command: "/runtime/node",
        args: [entry, "app-server", "--stdio"],
        env: { ZCODE_DATA_BASE_DIR: dataDirectory },
      };

      expect(await createZaiUsageSource().discover({ kind: "global", launch })).toEqual([
        {
          key: hashAccountKey(credentialsPath),
          harness: "ZCode",
          input: { baseDir: dataDirectory, personalConfigFile, source: "account", entry },
        },
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fetches with the keyring binding of the installation that the account names", async () => {
    const { directory, entry, dataDirectory, credentialsPath, personalConfigFile } = layout();
    try {
      // A value that the key of the keyring sealed makes the reader ask for that key first.
      writeFileSync(
        credentialsPath,
        JSON.stringify({ "oauth:zai:access_token": `enc:v2:os:${"a".repeat(24)}:AAAA.BBBB.CCCC` }),
      );
      const installed: Array<ZCodeInstallation | undefined> = [];
      const loaded: string[] = [];
      const keyring: KeyringSources = {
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
        readSecretFile: () => null,
        readKeychain: () => Promise.resolve(null),
        warn() {},
      };
      // A personal login finds no key to fetch with, so nothing leaves this process.
      const usage = createZaiUsageSource({
        createCredentialStoreDependencies: (env, installation) => {
          installed.push(installation);
          return createDefaultCredentialStoreDependencies(env, installation, keyring, {
            keys: new Map(),
          });
        },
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
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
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
