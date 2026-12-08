import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import {
  deferred,
  fakeClock,
  fakeSources,
  freshMemory,
  inDirectory,
  installation,
} from "./auth/credential-fixtures";
import {
  createDefaultCredentialStoreDependencies,
  type KeyringSources,
  type OsKeyMemory,
} from "./auth/credential-keyring";
import { OS_KEY_BUDGET_MS, waitForStoreOsKey } from "./auth/credential-store";
import { installationFromEntry } from "./install";
import {
  DEFAULT_ZCODE_MODES,
  defaultOsKeyFingerprint,
  defaultResolveCatalog,
  type CatalogSources,
} from "./catalog";

describe("DEFAULT_ZCODE_MODES", () => {
  it("offers the ZCode desktop permission modes with their desktop labels and permission tiers", () => {
    // Paseo derives the tier of a mode from its color only until 2027-06, and reads this alone after.
    expect(DEFAULT_ZCODE_MODES).toEqual([
      {
        id: "build",
        label: "Ask before changes",
        description: "Ask before file changes.",
        icon: "Shield",
        colorTier: "safe",
        permissionTier: "safe",
      },
      {
        id: "guarded",
        label: "Autonomous mode",
        description: "Ask when there's risk",
        icon: "ShieldCheck",
        colorTier: "moderate",
        permissionTier: "moderate",
      },
      {
        id: "yolo",
        label: "Full access",
        description: "Run with fewer confirmations.",
        icon: "ShieldOff",
        colorTier: "dangerous",
        permissionTier: "dangerous",
        isUnattended: true,
      },
    ]);
  });
});

/** An installation and a data directory below a directory that no fixed location holds. */
const directory = resolve("/zcode-catalog");
const entry = join(directory, "resources", "glm", "zcode.cjs");
const launch: ProviderLaunch = {
  command: "node",
  args: [entry, "app-server", "--stdio"],
  env: { ZCODE_DATA_BASE_DIR: join(directory, "data") },
};
const credentialsPath = join(directory, "data", ".zcode", "v2", "credentials.json");

/**
 * The files of the layout, with the credentials of the directory when it names any. The bundled
 * configuration offers one model of a Z.ai account and a template for a personal coding plan key,
 * and the personal configuration names such a key.
 */
function filesOf(credentials: string | undefined): Record<string, string> {
  return {
    [join(directory, "resources", "config", "provider", "zcode-builtin.json")]: JSON.stringify({
      revision: 7,
      config: {
        providerConfigRules: {
          templateRules: [
            {
              templateId: "coding-plan",
              templateNameMap: { "zh-CN": "Z.ai Coding Plan", "en-US": "Z.ai Coding Plan" },
              config: { builtinModelIds: ["glm-personal"] },
            },
          ],
          providerRules: [
            {
              providerId: "account:zai-individual-coding-plan",
              providerName: "Z.AI Individual Coding Plan",
              config: { builtinModelIds: ["glm-account"], access: { type: "zhipu-account" } },
            },
          ],
        },
        modelConfigRules: {
          modelRules: [
            {
              modelMatch: "glm-account",
              config: {
                properties: { contextWindow: 200_000 },
                optionSpecs: { reasoningLevel: { values: ["low", "high"] } },
              },
            },
          ],
        },
      },
    }),
    [join(directory, "data", ".zcode", "v2", "provider_config.json")]: JSON.stringify({
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "personal-coding-plan",
              templateId: "coding-plan",
              config: { access: { type: "zhipu-coding-plan-api-key", apiKey: "sk-personal" } },
            },
          ],
        },
      },
    }),
    ...(credentials === undefined ? {} : { [credentialsPath]: credentials }),
  };
}

/** A value the way ZCode writes a sign-in that it sealed with the key of the OS keyring. */
function sealedFor(key: Buffer, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const payload = [iv, cipher.getAuthTag(), cipherText]
    .map((part) => part.toString("base64url"))
    .join(".");
  const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 24);
  return `enc:v2:os:${fingerprint}:${payload}`;
}

interface CountingKeyring {
  readonly sources: KeyringSources;
  asked(): number;
}

/** The keyring of an installation that holds one key, which counts how often it is asked. */
function keyringHolding(key: Buffer): CountingKeyring {
  let asked = 0;
  const sources: KeyringSources = {
    platform: process.platform,
    arch: process.arch,
    load: () => ({
      AsyncEntry: class {
        getPassword(): Promise<string | null> {
          asked += 1;
          return Promise.resolve(key.toString("base64url"));
        }
      },
    }),
    fileState: () => undefined,
    recoveryGeneration: () => "",
    readSecretFile: () => null,
    readKeychain: () => Promise.resolve(null),
    ...fakeClock().timer,
    warn() {},
  };
  return { sources, asked: () => asked };
}

/** Reads a JSON file of the given files, or null for one that is not there, as the disk answers. */
function jsonOf(files: Record<string, string>): (filePath: string) => unknown {
  return function readJson(filePath) {
    const content = files[filePath];
    return content === undefined ? null : JSON.parse(content);
  };
}

/** Reads a text file of the given files, or fails for one that is not there as a file system does. */
function textOf(files: Record<string, string>): (filePath: string) => string {
  return function readFile(filePath) {
    const content = files[filePath];
    if (content === undefined) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return content;
  };
}

/** Where the catalogue reads the layout from, which keeps every file in memory. */
function sourcesOf(
  keyring: KeyringSources,
  memory: OsKeyMemory,
  credentials: string,
): CatalogSources {
  const files = filesOf(credentials);
  const installation = installationFromEntry(entry, process.platform);
  return {
    builtin: {
      platform: process.platform,
      arch: process.arch,
      read(path) {
        return files[path];
      },
      desktopVersion() {
        return undefined;
      },
    },
    readBuiltinProviderConfigFile: jsonOf(files),
    readPersonalProviderConfigFile: jsonOf(files),
    storeDependencies() {
      const deps = createDefaultCredentialStoreDependencies(
        launch.env,
        installation,
        keyring,
        memory,
      );
      return { ...deps, readFile: textOf(files) };
    },
  };
}

describe("defaultResolveCatalog", () => {
  it("lists the models of a signed-in account once the key was read for its data directory", async () => {
    const key = randomBytes(32);
    const keyring = keyringHolding(key);
    const memory: OsKeyMemory = { keys: new Map() };
    const sources = sourcesOf(
      keyring.sources,
      memory,
      JSON.stringify({ "oauth:zai:access_token": sealedFor(key, "Bearer zai-jwt") }),
    );
    // Preparing a transport reads the key before a catalog is asked for.
    await sources.storeDependencies(launch).loadOsKey(credentialsPath);
    expect(keyring.asked()).toBe(1);

    expect(defaultResolveCatalog(launch, sources)).toEqual({
      models: [
        {
          id: "glm-account",
          label: "glm-account",
          description: "Z.AI Individual Coding Plan",
          isDefault: true,
          contextWindowMaxTokens: 200_000,
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ],
          defaultThinkingOptionId: "high",
          metadata: { zcodeProviderId: "account:zai-individual-coding-plan" },
        },
        {
          id: "glm-personal",
          label: "glm-personal",
          description: "Z.ai Coding Plan",
          metadata: { zcodeProviderId: "personal-coding-plan" },
        },
      ],
      modes: DEFAULT_ZCODE_MODES,
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "high", label: "High", isDefault: true },
      ],
      defaultModel: "glm-account",
      defaultMode: "build",
      defaultThinkingOption: "high",
    });
  });

  it("leaves the models of an account out while no key was read for its data directory", () => {
    const sources = sourcesOf(
      keyringHolding(randomBytes(32)).sources,
      { keys: new Map() },
      JSON.stringify({
        "oauth:zai:access_token": sealedFor(randomBytes(32), "Bearer zai-jwt"),
      }),
    );

    expect(defaultResolveCatalog(launch, sources)).toEqual({
      models: [
        {
          id: "glm-personal",
          label: "glm-personal",
          description: "Z.ai Coding Plan",
          isDefault: true,
          metadata: { zcodeProviderId: "personal-coding-plan" },
        },
      ],
      modes: DEFAULT_ZCODE_MODES,
      defaultModel: "glm-personal",
      defaultMode: "build",
    });
  });
});

describe("defaultOsKeyFingerprint", () => {
  /** A reader of the directory of the launch, which ZCode bound to the key of the keyring. */
  function readerIn(keyring: KeyringSources, memory: OsKeyMemory) {
    const deps = createDefaultCredentialStoreDependencies(
      launch.env,
      installation,
      keyring,
      memory,
    );
    const bound = JSON.stringify({
      "oauth:zai:access_token": sealedFor(randomBytes(32), "Bearer"),
    });
    return inDirectory(deps, { [credentialsPath]: bound });
  }
  const fingerprint = (key: Buffer) => createHash("sha256").update(key).digest("hex").slice(0, 24);

  it("waits for the load of the key, and names no key once its budget was spent", async () => {
    const key = randomBytes(32);
    const read = deferred<string | null>();
    const keyring = fakeSources({ read: () => read.promise });
    const reader = readerIn(keyring.sources, freshMemory());
    const readOsKey = async () =>
      (await waitForStoreOsKey(credentialsPath, reader, OS_KEY_BUDGET_MS)) ?? null;

    const computing = defaultOsKeyFingerprint(launch, readOsKey);
    keyring.advance(OS_KEY_BUDGET_MS);
    await expect(computing).resolves.toBeNull();

    // The keyring answers after the budget was spent, which the next key finds on hand.
    read.settle(key.toString("base64url"));
    await expect(defaultOsKeyFingerprint(launch, readOsKey)).resolves.toBe(fingerprint(key));
  });

  it("names the key on hand, and another one once ZCode rotated it", async () => {
    const firstKey = randomBytes(32);
    const secondKey = randomBytes(32);
    const memory: OsKeyMemory = { keys: new Map() };
    const reader = readerIn(keyringHolding(firstKey).sources, memory);
    const readOsKey = async () =>
      (await waitForStoreOsKey(credentialsPath, reader, OS_KEY_BUDGET_MS)) ?? null;

    await expect(defaultOsKeyFingerprint(launch, readOsKey)).resolves.toBe(fingerprint(firstKey));

    const secondSources = sourcesOf(keyringHolding(secondKey).sources, memory, "{}");
    await secondSources.storeDependencies(launch).reloadOsKey(credentialsPath);
    const second = await defaultOsKeyFingerprint(launch, readOsKey);
    expect(second).toBe(fingerprint(secondKey));
    expect(second).not.toBe(fingerprint(firstKey));
  });
});
