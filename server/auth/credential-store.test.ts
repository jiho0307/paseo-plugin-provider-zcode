import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { installationFromEntry, type ZCodeInstallation } from "../install";
import {
  createCredentialCipher,
  createDefaultCredentialStoreDependencies,
  CredentialDecryptError,
  decryptV2OsValue,
  keyringBindingPath,
  readCredentialStore,
  readCredentialStoreWithOsKey,
  secretFromFile,
  type CredentialCipherResult,
  type CredentialStoreDependencies,
  type KeyringModule,
  type KeyringSources,
  type ManagedSecret,
  type OsKeyMemory,
  type PrivateSecretFile,
} from "./credential-store";

/** The key ZCode makes of its managed secret, which seals `enc:v2:env:` values. */
function keyOfSecret(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

function sealV2ForTest(plaintext: string, key: Buffer, source: "os" | "env"): string {
  const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v2:${source}:${fingerprint}:${iv.toString("base64url")}.${tag.toString("base64url")}.${cipherText.toString("base64url")}`;
}

function encryptV2OsForTest(plaintext: string, key: Buffer): string {
  return sealV2ForTest(plaintext, key, "os");
}

function encryptV2EnvForTest(plaintext: string, secret: string): string {
  return sealV2ForTest(plaintext, keyOfSecret(secret), "env");
}

function encryptV1ForTest(plaintext: string, secret: string): string {
  const key = createHash("sha256").update(secret).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("base64url")}.${tag.toString("base64url")}.${cipherText.toString("base64url")}`;
}

/** A promise the test settles or fails by hand. */
function deferred<T>() {
  let settle: (value: T) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    settle = resolvePromise;
    fail = rejectPromise;
  });
  return {
    promise,
    settle: (value: T) => settle(value),
    fail: (error: Error) => fail(error),
  };
}

/** Dependencies whose OS keyring is one variable, recording which files they were asked about. */
function storeDependencies(osKey: Buffer | null) {
  const asked = { loaded: [] as string[], reloaded: 0 };
  const deps: CredentialStoreDependencies = {
    readFile() {
      throw new Error("Unexpected read of the credentials file");
    },
    async loadOsKey(filePath) {
      asked.loaded.push(filePath);
      return osKey;
    },
    async reloadOsKey(filePath) {
      asked.loaded.push(filePath);
      asked.reloaded += 1;
      return osKey;
    },
    resolvedOsKey: () => undefined,
    resolveManagedSecret: () => null,
    resolveFallbackSecret: () => "test-secret",
  };
  return { deps, asked };
}

/** The same dependencies with ZCode's managed secret set the way the test needs it. */
function withManagedSecret(deps: CredentialStoreDependencies, managed: ManagedSecret | null) {
  return { ...deps, resolveManagedSecret: () => managed };
}

/** The secret of a private file ZCode may have written next to a credentials file. */
const fileSecret = "f".repeat(64);
const discoveredSecret: ManagedSecret = { secret: fileSecret, configured: false };

const credentialsFile = resolve("/fake/home", ".zcode", "v2", "credentials.json");

describe("readCredentialStore", () => {
  it("decrypts plaintext, enc:v1, and enc:v2:os entries while skipping unknown enc prefixes", async () => {
    const osKey = randomBytes(32);
    const fallbackSecret = "test-secret";
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v1Key: encryptV1ForTest("v1-secret", fallbackSecret),
      v2Key: encryptV2OsForTest("v2-os-secret", osKey),
      unknownEnc: "enc:v9:future:abc.def.ghi",
    });
    const { deps, asked } = storeDependencies(osKey);
    deps.readFile = (filePath) => {
      expect(filePath).toBe(credentialsFile);
      return rawFile;
    };

    expect(await readCredentialStore(credentialsFile, deps)).toEqual({
      plainKey: "plain-value",
      v1Key: "v1-secret",
      v2Key: "v2-os-secret",
    });
    expect(asked.loaded).toEqual([credentialsFile]);
  });

  it("skips enc:v2:os entries and keeps the rest when the keyring holds no key", async () => {
    const fallbackSecret = "test-secret";
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v1Key: encryptV1ForTest("v1-secret", fallbackSecret),
      v2Key: encryptV2OsForTest("v2-os-secret", randomBytes(32)),
    });
    const { deps } = storeDependencies(null);
    deps.readFile = () => rawFile;

    expect(await readCredentialStore(credentialsFile, deps)).toEqual({
      plainKey: "plain-value",
      v1Key: "v1-secret",
    });
  });

  it("returns an empty record when the credentials file does not exist", async () => {
    const notFound = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const { deps, asked } = storeDependencies(null);
    deps.readFile = () => {
      throw notFound;
    };

    expect(await readCredentialStore("/missing/credentials.json", deps)).toEqual({});
    expect(asked.loaded).toEqual([]);
  });

  it("does not ask the keyring for an entry whose format it cannot read", async () => {
    const rawFile = JSON.stringify({ broken: "enc:v2:os:not-a-fingerprint:AAAA.BBBB.CCCC" });
    const { deps, asked } = storeDependencies(randomBytes(32));
    deps.readFile = () => rawFile;

    expect(await readCredentialStore(credentialsFile, deps)).toEqual({});
    expect(asked.loaded).toEqual([]);
  });

  it("reads the key again when an entry was sealed with a key other than the one loaded", async () => {
    const sealingKey = randomBytes(32);
    const rawFile = JSON.stringify({
      first: encryptV2OsForTest("first-value", sealingKey),
      second: encryptV2OsForTest("second-value", sealingKey),
    });
    const { deps, asked } = storeDependencies(randomBytes(32));
    deps.readFile = () => rawFile;
    deps.reloadOsKey = async () => {
      asked.reloaded += 1;
      return sealingKey;
    };

    expect(await readCredentialStore(credentialsFile, deps)).toEqual({
      first: "first-value",
      second: "second-value",
    });
    // Both entries name the same key, so the keyring is asked for it once.
    expect(asked.reloaded).toBe(1);
  });

  it("leaves out an entry that the key it read again does not open", async () => {
    const sealingKey = randomBytes(32);
    const loadedKey = randomBytes(32);
    const rawFile = JSON.stringify({
      kept: encryptV2OsForTest("kept-value", loadedKey),
      foreign: encryptV2OsForTest("foreign-value", sealingKey),
    });
    const { deps, asked } = storeDependencies(loadedKey);
    deps.readFile = () => rawFile;

    expect(await readCredentialStore(credentialsFile, deps)).toEqual({ kept: "kept-value" });
    expect(asked.reloaded).toBe(1);
  });

  it("decrypts enc:v2:env entries with the managed secret and never asks the keyring for them", async () => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v2Key: encryptV2EnvForTest("v2-env-secret", fileSecret),
    });
    const { deps, asked } = storeDependencies(null);
    deps.readFile = () => rawFile;

    expect(
      await readCredentialStore(credentialsFile, withManagedSecret(deps, discoveredSecret)),
    ).toEqual({ plainKey: "plain-value", v2Key: "v2-env-secret" });
    expect(asked.loaded).toEqual([]);
  });

  it.each([
    ["no managed secret resolves", null],
    [
      "another secret sealed the entry",
      { secret: "0".repeat(64), configured: false } satisfies ManagedSecret,
    ],
  ])("leaves enc:v2:env entries out when %s", async (_, managed) => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v2Key: encryptV2EnvForTest("v2-env-secret", fileSecret),
    });
    const { deps } = storeDependencies(null);
    deps.readFile = () => rawFile;

    expect(await readCredentialStore(credentialsFile, withManagedSecret(deps, managed))).toEqual({
      plainKey: "plain-value",
    });
  });
});

describe("secretFromFile", () => {
  const secretFile = (mode: number, content = fileSecret): PrivateSecretFile => ({
    isFile: true,
    mode,
    content,
  });

  it("takes the secret of a private regular file that ZCode discovered", () => {
    expect(secretFromFile(secretFile(0o100600), false, "linux")).toBe(fileSecret);
    expect(secretFromFile(secretFile(0o100400), false, "linux")).toBe(fileSecret);
  });

  it.each([
    ["group may read it", 0o100640],
    ["others may read it", 0o100604],
    ["anyone may write it", 0o100646],
  ])("takes no secret from a discovered file that %s", (_, mode) => {
    expect(secretFromFile(secretFile(mode), false, "linux")).toBeNull();
    expect(secretFromFile(secretFile(mode), false, "darwin")).toBeNull();
  });

  it("asks no private mode on Windows, where ZCode asks none either", () => {
    expect(secretFromFile(secretFile(0o100666), false, "win32")).toBe(fileSecret);
  });

  it("takes a file the launch named as it is", () => {
    expect(secretFromFile(secretFile(0o100644), true, "linux")).toBe(fileSecret);
  });

  it("takes nothing from what is not a regular file, or from no file at all", () => {
    expect(
      secretFromFile({ isFile: false, mode: 0o100600, content: fileSecret }, false, "linux"),
    ).toBeNull();
    expect(secretFromFile(null, false, "linux")).toBeNull();
    expect(secretFromFile(null, true, "linux")).toBeNull();
  });

  it.each([
    ["31 bytes", "x".repeat(31)],
    ["4097 bytes", "x".repeat(4097)],
    ["30 bytes written as ten three-byte characters", "한".repeat(10)],
  ])("takes no secret of %s", (_, content) => {
    expect(secretFromFile(secretFile(0o100600, content), false, "linux")).toBeNull();
  });

  it.each([
    ["32 bytes", "x".repeat(32)],
    ["4096 bytes", "x".repeat(4096)],
    ["33 bytes written as eleven three-byte characters", "한".repeat(11)],
  ])("takes a secret of %s", (_, content) => {
    expect(secretFromFile(secretFile(0o100600, content), false, "linux")).toBe(content);
  });
});

describe("readCredentialStoreWithOsKey", () => {
  const osKey = randomBytes(32);

  it("decrypts with the key it is given and never asks the keyring", () => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v1Key: encryptV1ForTest("v1-secret", "test-secret"),
      v2Key: encryptV2OsForTest("v2-os-secret", osKey),
    });
    const { deps, asked } = storeDependencies(osKey);
    deps.readFile = () => rawFile;

    expect(readCredentialStoreWithOsKey(credentialsFile, deps, osKey)).toEqual({
      plainKey: "plain-value",
      v1Key: "v1-secret",
      v2Key: "v2-os-secret",
    });
    expect(asked.loaded).toEqual([]);
  });

  it("leaves enc:v2:os entries out when no key was loaded", () => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v2Key: encryptV2OsForTest("v2-os-secret", osKey),
    });
    const { deps } = storeDependencies(osKey);
    deps.readFile = () => rawFile;

    expect(readCredentialStoreWithOsKey(credentialsFile, deps, null)).toEqual({
      plainKey: "plain-value",
    });
  });

  it("returns an empty record when the credentials file does not exist", () => {
    const notFound = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const { deps } = storeDependencies(osKey);
    deps.readFile = () => {
      throw notFound;
    };

    expect(readCredentialStoreWithOsKey("/missing/credentials.json", deps, osKey)).toEqual({});
  });

  it("decrypts enc:v2:env entries with the managed secret and never asks the keyring", () => {
    const rawFile = JSON.stringify({
      v2OsKey: encryptV2OsForTest("v2-os-secret", osKey),
      v2EnvKey: encryptV2EnvForTest("v2-env-secret", fileSecret),
    });
    const { deps, asked } = storeDependencies(osKey);
    deps.readFile = () => rawFile;

    expect(
      readCredentialStoreWithOsKey(
        credentialsFile,
        withManagedSecret(deps, discoveredSecret),
        osKey,
      ),
    ).toEqual({ v2OsKey: "v2-os-secret", v2EnvKey: "v2-env-secret" });
    expect(asked.loaded).toEqual([]);
  });
});

describe("decryptV2OsValue", () => {
  it("decrypts enc:v2:os entries using the OS keyring key", () => {
    const key = randomBytes(32);
    const encrypted = encryptV2OsForTest("secret-token-value", key);

    expect(decryptV2OsValue(encrypted, key)).toBe("secret-token-value");
  });

  it("throws CredentialDecryptError when the enc:v2:os fingerprint does not match", () => {
    const key = randomBytes(32);
    const wrongKey = randomBytes(32);
    const encrypted = encryptV2OsForTest("secret-token-value", key);

    expect(() => decryptV2OsValue(encrypted, wrongKey)).toThrow(CredentialDecryptError);
  });
});

describe("keyringBindingPath", () => {
  it("names the only binding ZCode ships for each platform and architecture", () => {
    const directory = "/opt/ZCode/resources/app.asar.unpacked/node_modules";
    expect(keyringBindingPath("darwin", "arm64", directory)).toBe(
      join(directory, "@napi-rs", "keyring-darwin-arm64", "keyring.darwin-arm64.node"),
    );
    expect(keyringBindingPath("win32", "x64", directory)).toBe(
      join(directory, "@napi-rs", "keyring-win32-x64-msvc", "keyring.win32-x64-msvc.node"),
    );
    expect(keyringBindingPath("linux", "arm64", directory)).toBe(
      join(directory, "@napi-rs", "keyring-linux-arm64-gnu", "keyring.linux-arm64-gnu.node"),
    );
  });

  it("returns undefined where ZCode ships no binding", () => {
    expect(keyringBindingPath("freebsd", "x64", "/dir")).toBeUndefined();
    expect(keyringBindingPath("linux", "ia32", "/dir")).toBeUndefined();
  });
});

const installation = installationFromEntry("/opt/ZCode/resources/glm/zcode.cjs", "linux");
const packageName = "@napi-rs/keyring";

interface FakeSourcesOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  /** Leaves ZCode Desktop unfound, so that there is no installation to load a binding from. */
  withoutInstallation?: boolean;
  /** Lets the plugin's own keyring package load as well. */
  ownPackage?: boolean;
  /** Makes loading ZCode's binding throw. */
  bindingError?: Error;
  /** The password the binding answers with. */
  password?: () => string | null;
  /** Makes constructing an entry throw, the way a store that is missing does. */
  constructError?: Error;
  /** Makes reading an entry fail. */
  readError?: Error;
  /** Replaces the read of the binding with a promise the test settles. */
  read?: () => Promise<string | null>;
  /** The password the macOS keychain tool answers with. */
  keychain?: (account: string) => Promise<string | null>;
  /** What the credentials file currently looks like to the file system. */
  fileState?: () => string | undefined;
  /** The private file ZCode falls back to, when the machine has one. */
  secretFile?: PrivateSecretFile;
}

/** Sources whose keyring, keychain, and file state are variables, recording what they were asked. */
function fakeSources(options: FakeSourcesOptions = {}) {
  const platform = options.platform ?? "linux";
  const arch = options.arch ?? "x64";
  const binding = options.withoutInstallation
    ? undefined
    : keyringBindingPath(platform, arch, installation.unpackedNodeModulesDir);
  const asked = {
    loaded: [] as string[],
    constructed: [] as unknown[][],
    keychain: [] as string[],
    secretFiles: [] as string[],
  };
  const warnings: string[] = [];
  const keyring: KeyringModule = {
    AsyncEntry: class {
      constructor(...args: unknown[]) {
        asked.constructed.push(args);
        if (options.constructError) throw options.constructError;
      }
      getPassword() {
        if (options.read) return options.read();
        if (options.readError) return Promise.reject(options.readError);
        return Promise.resolve(options.password ? options.password() : null);
      }
    },
  };
  const sources: KeyringSources = {
    platform,
    arch,
    load(id) {
      asked.loaded.push(id);
      if (id === packageName) {
        if (options.ownPackage) return keyring;
        throw new Error("The bundle does not carry the package");
      }
      if (binding === undefined || id !== binding) throw new Error(`Unexpected module: ${id}`);
      if (options.bindingError) throw options.bindingError;
      return keyring;
    },
    fileState: () => options.fileState?.(),
    readSecretFile(secretPath) {
      asked.secretFiles.push(secretPath);
      return options.secretFile ?? null;
    },
    async readKeychain(_service, account) {
      asked.keychain.push(account);
      return options.keychain ? options.keychain(account) : null;
    },
    warn: (message) => warnings.push(message),
  };
  return { sources, asked, warnings };
}

function freshMemory(): OsKeyMemory {
  return { keys: new Map() };
}

/**
 * Dependencies on the fake sources that remember nothing from another test. `null` in place of an
 * installation stands for a machine where ZCode Desktop was not found.
 */
function dependencies(
  fake: ReturnType<typeof fakeSources>,
  found: ZCodeInstallation | null = installation,
  env: Readonly<Record<string, string | undefined>> = {},
) {
  return createDefaultCredentialStoreDependencies(
    env,
    found ?? undefined,
    fake.sources,
    freshMemory(),
  );
}

describe("createDefaultCredentialStoreDependencies", () => {
  const filePath = resolve("/fake/home", ".zcode", "v2", "credentials.json");
  // ZCode's key owner hashes the absolute path, which carries a drive letter on Windows.
  const account = createHash("sha256").update(filePath).digest("hex");
  const key = randomBytes(32);

  it.each<[NodeJS.Platform, string, string]>([
    ["darwin", "x64", "darwin-x64"],
    ["darwin", "arm64", "darwin-arm64"],
    ["linux", "x64", "linux-x64-gnu"],
    ["linux", "arm64", "linux-arm64-gnu"],
    ["win32", "x64", "win32-x64-msvc"],
    ["win32", "arm64", "win32-arm64-msvc"],
  ])(
    "loads ZCode's %s-%s binding and requires Secret Service on Linux",
    async (platform, arch, suffix) => {
      const fake = fakeSources({ platform, arch, password: () => key.toString("base64url") });
      const deps = dependencies(fake);

      expect(await deps.loadOsKey(filePath)).toEqual(key);
      expect(fake.asked.loaded).toEqual([
        packageName,
        join(
          installation.unpackedNodeModulesDir,
          "@napi-rs",
          `keyring-${suffix}`,
          `keyring.${suffix}.node`,
        ),
      ]);
      expect(fake.asked.constructed).toEqual([
        ["ZCode Credential Encryption", account, { linux: { store: "secret-service" } }],
      ]);
      expect(fake.warnings).toEqual([]);
    },
  );

  it("prefers the keyring package of the plugin when it can be loaded", async () => {
    const fake = fakeSources({
      ownPackage: true,
      password: () => key.toString("base64url"),
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(fake.asked.loaded).toEqual([packageName]);
  });

  it("returns no key and warns once when ZCode ships no binding for the platform", async () => {
    const fake = fakeSources({ platform: "freebsd", arch: "x64" });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.loaded).toEqual([packageName]);
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (ZCode ships none for freebsd-x64), so ZCode account credentials are skipped.",
    ]);
  });

  it("returns no key and warns once when there is no Desktop installation to load the binding from", async () => {
    const fake = fakeSources({ withoutInstallation: true });
    const deps = dependencies(fake, null);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.loaded).toEqual([packageName]);
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (ZCode Desktop was not found to load it from), so ZCode account credentials are skipped.",
    ]);
  });

  it("returns no key and warns once with the reason when the binding cannot be loaded", async () => {
    const fake = fakeSources({ bindingError: new Error("dlopen failed: code signature") });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (cannot be loaded: dlopen failed: code signature), so ZCode account credentials are skipped.",
    ]);
  });

  it("skips the key and warns once when the required store is unavailable", async () => {
    const fake = fakeSources({ constructError: new Error("Secret Service is not available") });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.warnings).toEqual([
      "Cannot read the OS keyring, so ZCode account credentials are skipped: Secret Service is not available",
    ]);
    expect(fake.asked.constructed).toHaveLength(1);

    // The next connection asks again, because the store may have been unlocked since.
    const next = dependencies(fake);
    expect(await next.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("reads the macOS keychain with the security tool when the binding cannot be loaded", async () => {
    const fake = fakeSources({
      platform: "darwin",
      arch: "arm64",
      bindingError: new Error("dlopen failed: code signature"),
      keychain: () => Promise.resolve(key.toString("base64url")),
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(fake.asked.keychain).toEqual([account]);
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (cannot be loaded: dlopen failed: code signature). The macOS keychain is read with the security tool instead, which macOS may ask to allow.",
    ]);
  });

  it("returns no key when the macOS keychain holds no such item", async () => {
    const fake = fakeSources({
      platform: "darwin",
      arch: "arm64",
      bindingError: new Error("dlopen failed: code signature"),
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.keychain).toEqual([account]);
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (cannot be loaded: dlopen failed: code signature). The macOS keychain is read with the security tool instead, which macOS may ask to allow.",
    ]);
  });

  it("does not ask the macOS keychain again in the same connection after it refused", async () => {
    let refusals = 0;
    const fake = fakeSources({
      platform: "darwin",
      arch: "arm64",
      bindingError: new Error("dlopen failed: code signature"),
      keychain: () => {
        refusals += 1;
        return refusals === 1
          ? Promise.reject(new Error("security: user interaction is not allowed"))
          : Promise.resolve(key.toString("base64url"));
      },
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.keychain).toEqual([account]);
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (cannot be loaded: dlopen failed: code signature). The macOS keychain is read with the security tool instead, which macOS may ask to allow.",
      "Cannot read the OS keyring, so ZCode account credentials are skipped: security: user interaction is not allowed",
    ]);

    const next = dependencies(fake);
    expect(await next.loadOsKey(filePath)).toEqual(key);
    expect(fake.asked.keychain).toEqual([account, account]);
  });

  it("keeps to the binding and never asks the keychain when the binding loads but the keyring refuses", async () => {
    const fake = fakeSources({
      platform: "darwin",
      arch: "arm64",
      readError: new Error("The user canceled the keychain prompt"),
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.keychain).toEqual([]);
    expect(fake.warnings).toEqual([
      "Cannot read the OS keyring, so ZCode account credentials are skipped: The user canceled the keychain prompt",
    ]);
  });

  it("never asks the keychain on a platform that has no security tool", async () => {
    const fake = fakeSources({
      keychain: () => Promise.resolve(key.toString("base64url")),
      readError: new Error("Secret Service is not available"),
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.keychain).toEqual([]);
  });

  it("remembers a key for every other reader in the process", async () => {
    const fake = fakeSources({ password: () => key.toString("base64url") });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    expect(await first.loadOsKey(filePath)).toEqual(key);
    expect(await second.loadOsKey(filePath)).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(1);
    expect(first.resolvedOsKey(filePath)).toEqual(key);
    expect(second.resolvedOsKey(filePath)).toEqual(key);
    expect(
      second.resolvedOsKey(resolve("/other/home", ".zcode", "v2", "credentials.json")),
    ).toBeUndefined();
  });

  it("resolves no key before one was read", () => {
    const fake = fakeSources({ password: () => key.toString("base64url") });
    const deps = dependencies(fake);

    expect(deps.resolvedOsKey(filePath)).toBeUndefined();
    expect(fake.asked.loaded).toEqual([]);
  });

  it("asks again once the credentials file changed after the keyring held no key", async () => {
    let fileState = "size-0";
    let password: string | null = null;
    const fake = fakeSources({ password: () => password, fileState: () => fileState });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    expect(await first.loadOsKey(filePath)).toBeNull();

    // ZCode Desktop writes the file when an account signs in.
    fileState = "size-512";
    password = key.toString("base64url");
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    expect(await second.loadOsKey(filePath)).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("does not ask the keyring again while the file is unchanged after it held no key", async () => {
    const fake = fakeSources({ password: () => null, fileState: () => "size-512" });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    expect(await first.loadOsKey(filePath)).toBeNull();
    expect(await first.loadOsKey(filePath)).toBeNull();
    expect(await second.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.constructed).toHaveLength(1);
    expect(second.resolvedOsKey(filePath)).toBeUndefined();
  });

  it("joins a read of the keyring that is already running", async () => {
    const read = deferred<string | null>();
    const fake = fakeSources({ read: () => read.promise });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    const firstKey = first.loadOsKey(filePath);
    const secondKey = second.loadOsKey(filePath);
    read.settle(key.toString("base64url"));

    expect(await firstKey).toEqual(key);
    expect(await secondKey).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(1);
  });

  it("keeps a refusal for the readers that joined the read, and asks again for the next one", async () => {
    const reads: Array<ReturnType<typeof deferred<string | null>>> = [];
    const fake = fakeSources({
      read: () => {
        const read = deferred<string | null>();
        reads.push(read);
        return read.promise;
      },
    });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    const firstKey = first.loadOsKey(filePath);
    const secondKey = second.loadOsKey(filePath);
    reads[0]?.fail(new Error("Secret Service is not available"));

    expect(await firstKey).toBeNull();
    expect(await secondKey).toBeNull();
    expect(await first.loadOsKey(filePath)).toBeNull();
    expect(await second.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.constructed).toHaveLength(1);
    expect(first.resolvedOsKey(filePath)).toBeUndefined();

    const next = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const nextKey = next.loadOsKey(filePath);
    reads[1]?.settle(key.toString("base64url"));
    expect(await nextKey).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("reads the key again, once per file state, when asked to", async () => {
    let fileState = "size-512";
    const fake = fakeSources({
      password: () => key.toString("base64url"),
      fileState: () => fileState,
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(await deps.reloadOsKey(filePath)).toEqual(key);
    expect(await deps.reloadOsKey(filePath)).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(2);

    fileState = "size-1024";
    expect(await deps.reloadOsKey(filePath)).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(3);
  });

  it("keeps the key it had when reading again fails", async () => {
    let failing = false;
    const fake = fakeSources({
      read: () =>
        failing
          ? Promise.reject(new Error("The user canceled the keychain prompt"))
          : Promise.resolve(key.toString("base64url")),
    });
    const deps = dependencies(fake);
    expect(await deps.loadOsKey(filePath)).toEqual(key);

    failing = true;
    expect(await deps.reloadOsKey(filePath)).toBeNull();
    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(deps.resolvedOsKey(filePath)).toEqual(key);
  });

  it("resolves the managed secret from the private file next to the credentials file", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100600, content: fileSecret } });

    expect(dependencies(fake).resolveManagedSecret(filePath)).toEqual(discoveredSecret);
    expect(fake.asked.secretFiles).toEqual([join(dirname(filePath), "credential-secret")]);
  });

  it("resolves no managed secret when there is no file and the launch names none", () => {
    const fake = fakeSources();

    expect(dependencies(fake).resolveManagedSecret(filePath)).toBeNull();
    expect(fake.asked.secretFiles).toEqual([join(dirname(filePath), "credential-secret")]);
  });

  it("takes no managed secret from a discovered file that others may read", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100644, content: fileSecret } });

    expect(dependencies(fake).resolveManagedSecret(filePath)).toBeNull();
  });

  it("puts a secret the launch names before the file, and reads no file for it", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100600, content: fileSecret } });

    expect(
      dependencies(fake, installation, {
        ZCODE_CREDENTIAL_SECRET: "configured-secret",
      }).resolveManagedSecret(filePath),
    ).toEqual({ secret: "configured-secret", configured: true });
    expect(fake.asked.secretFiles).toEqual([]);
  });

  it("reads the file the launch names at its path, without asking for a private mode", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100644, content: fileSecret } });

    expect(
      dependencies(fake, installation, {
        ZCODE_CREDENTIAL_SECRET_FILE: "/etc/zcode/secret",
      }).resolveManagedSecret(filePath),
    ).toEqual({ secret: fileSecret, configured: true });
    expect(fake.asked.secretFiles).toEqual(["/etc/zcode/secret"]);
  });

  it("resolves no managed secret when the launch names it both ways, as ZCode refuses that", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100600, content: fileSecret } });

    expect(
      dependencies(fake, installation, {
        ZCODE_CREDENTIAL_SECRET: "configured-secret",
        ZCODE_CREDENTIAL_SECRET_FILE: "/etc/zcode/secret",
      }).resolveManagedSecret(filePath),
    ).toBeNull();
    expect(fake.asked.secretFiles).toEqual([]);
  });
});

const storageUnavailable: CredentialCipherResult = {
  ok: false,
  error: {
    code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
    message:
      "System credential storage is unavailable. Unlock the OS credential store and restart the application or CLI to retry.",
  },
};
const decryptFailed: CredentialCipherResult = {
  ok: false,
  error: {
    code: "ZCODE_CREDENTIAL_DECRYPT_FAILED",
    message: "凭据解密失败:Invalid encrypted credential",
  },
};

function fingerprintOf(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

/** What a value sealed for `key` under one enc:v2 source looks like. */
function sealingOf(source: "os" | "env", key: Buffer) {
  return expect.stringMatching(
    new RegExp(
      `^enc:v2:${source}:${fingerprintOf(key)}:[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$`,
    ),
  );
}

describe("createCredentialCipher", () => {
  it("opens an enc:v2:os value that the keyring key sealed", async () => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(key).deps);

    expect(await cipher.run("decrypt", encryptV2OsForTest("secret-token-value", key))).toEqual({
      ok: true,
      value: "secret-token-value",
    });
  });

  it("seals a value as enc:v2:os that the same key opens again", async () => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(key).deps);
    const sealed = await cipher.run("encrypt", "secret-token-value");

    expect(sealed.ok && sealed.value).toMatch(
      new RegExp(
        `^enc:v2:os:${fingerprintOf(key)}:[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]+$`,
        "u",
      ),
    );
    const value = sealed.ok ? sealed.value : "";
    expect(decryptV2OsValue(value, key)).toBe("secret-token-value");
    expect(await cipher.run("decrypt", value)).toEqual({ ok: true, value: "secret-token-value" });
  });

  it("opens a value sealed with the key the keyring holds once that key was read again", async () => {
    const loadedKey = randomBytes(32);
    const currentKey = randomBytes(32);
    const { deps, asked } = storeDependencies(loadedKey);
    deps.reloadOsKey = async () => {
      asked.reloaded += 1;
      return currentKey;
    };
    const cipher = createCredentialCipher(credentialsFile, deps);

    expect(
      await cipher.run("decrypt", encryptV2OsForTest("secret-token-value", currentKey)),
    ).toEqual({ ok: true, value: "secret-token-value" });
    expect(asked.reloaded).toBe(1);
  });

  it("opens legacy values with the fallback secret and returns plain values", async () => {
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(randomBytes(32)).deps);

    expect(await cipher.run("decrypt", encryptV1ForTest("v1-secret", "test-secret"))).toEqual({
      ok: true,
      value: "v1-secret",
    });
    expect(await cipher.run("decrypt", "plain-value")).toEqual({ ok: true, value: "plain-value" });
  });

  it.each([
    ["a value under an enc prefix this cipher does not know", "enc:v9:future:abc.def.ghi"],
    ["a fingerprint that is not 24 hex digits", "enc:v2:os:not-a-fingerprint:AAAA.BBBB.CCCC"],
    ["a payload of fewer than three parts", "enc:v2:os:%fingerprint%:AAAA"],
    ["a payload the key does not open", "enc:v2:os:%fingerprint%:AAAA.BBBB.CCCC"],
  ])("reports a decrypt failure for %s", async (_, template) => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(key).deps);

    expect(
      await cipher.run("decrypt", template.replace("%fingerprint%", fingerprintOf(key))),
    ).toEqual(decryptFailed);
  });

  it("reports the storage as unavailable for a value sealed for a managed secret that cannot be read", async () => {
    const { deps, asked } = storeDependencies(randomBytes(32));
    const cipher = createCredentialCipher(credentialsFile, deps);

    expect(await cipher.run("decrypt", encryptV2EnvForTest("v2-env-secret", fileSecret))).toEqual(
      storageUnavailable,
    );
    // ZCode keeps no managed secret in the keyring, so the keyring is not asked for one.
    expect(asked.loaded).toEqual([]);
  });

  it.each<[string, ManagedSecret]>([
    ["a private file it fell back to", discoveredSecret],
    ["a secret the launch names", { secret: fileSecret, configured: true }],
  ])("opens an enc:v2:env value that the managed secret from %s sealed", async (_, managed) => {
    const { deps, asked } = storeDependencies(randomBytes(32));
    const cipher = createCredentialCipher(credentialsFile, withManagedSecret(deps, managed));

    expect(await cipher.run("decrypt", encryptV2EnvForTest("v2-env-secret", fileSecret))).toEqual({
      ok: true,
      value: "v2-env-secret",
    });
    expect(asked.loaded).toEqual([]);
  });

  it("reports the storage as unavailable for an enc:v2:env value that another secret sealed", async () => {
    const { deps } = storeDependencies(null);
    const cipher = createCredentialCipher(
      credentialsFile,
      withManagedSecret(deps, discoveredSecret),
    );

    expect(
      await cipher.run("decrypt", encryptV2EnvForTest("v2-env-secret", "0".repeat(64))),
    ).toEqual(storageUnavailable);
  });

  it("reports a decrypt failure for an enc:v2:env payload that the managed secret does not open", async () => {
    const { deps } = storeDependencies(null);
    const cipher = createCredentialCipher(
      credentialsFile,
      withManagedSecret(deps, discoveredSecret),
    );

    expect(
      await cipher.run(
        "decrypt",
        `enc:v2:env:${fingerprintOf(keyOfSecret(fileSecret))}:AAAA.BBBB.CCCC`,
      ),
    ).toEqual(decryptFailed);
  });

  // The file whose content binds a credentials directory to the key of the OS keyring.
  const sourceFile = join(dirname(credentialsFile), "credential-source");
  const keyringKey = randomBytes(32);
  const sealedForKeyring = JSON.stringify({ kept: encryptV2OsForTest("kept-value", keyringKey) });
  const sealedForFile = JSON.stringify({ kept: encryptV2EnvForTest("kept-value", fileSecret) });

  /** The same dependencies, in a directory that holds the given files and no others. */
  function inDirectory(deps: CredentialStoreDependencies, files: Record<string, string | Error>) {
    const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return {
      ...deps,
      readFile(filePath: string) {
        const content = files[filePath];
        if (content === undefined) {
          throw missing;
        }
        if (content instanceof Error) {
          throw content;
        }
        return content;
      },
    };
  }

  it("seals as enc:v2:env when the launch names the secret, and never asks the keyring", async () => {
    const named: ManagedSecret = { secret: fileSecret, configured: true };
    const { deps, asked } = storeDependencies(keyringKey);
    // ZCode puts a named secret before the keyring in a directory that is bound to it as well.
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, named), { [credentialsFile]: sealedForKeyring }),
    );

    const sealed = await cipher.run("encrypt", "secret-token-value");
    expect(sealed).toEqual({ ok: true, value: sealingOf("env", keyOfSecret(fileSecret)) });
    expect(await cipher.run("decrypt", sealed.ok ? sealed.value : "")).toEqual({
      ok: true,
      value: "secret-token-value",
    });
    expect(asked.loaded).toEqual([]);
  });

  it("seals as enc:v2:env with the private file while the directory is bound to no keyring key", async () => {
    const { deps, asked } = storeDependencies(keyringKey);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, discoveredSecret), { [credentialsFile]: sealedForFile }),
    );

    const sealed = await cipher.run("encrypt", "secret-token-value");
    expect(sealed).toEqual({ ok: true, value: sealingOf("env", keyOfSecret(fileSecret)) });
    // ZCode puts the file before the keyring in such a directory, so a key in the keyring is not read.
    expect(asked.loaded).toEqual([]);
  });

  it.each<[string, Record<string, string | Error>]>([
    ["a value sealed for the keyring", { [credentialsFile]: sealedForKeyring }],
    ["its source marker", { [sourceFile]: "os\n" }],
    [
      "a source marker that cannot be read",
      { [sourceFile]: Object.assign(new Error("EACCES"), { code: "EACCES" }) },
    ],
  ])("seals as enc:v2:os in a directory bound to the keyring by %s", async (_, files) => {
    const { deps } = storeDependencies(keyringKey);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, discoveredSecret), files),
    );

    const sealed = await cipher.run("encrypt", "secret-token-value");
    expect(sealed).toEqual({ ok: true, value: sealingOf("os", keyringKey) });
  });

  it("reports the storage as unavailable for sealing a directory bound to the keyring when the keyring holds no key", async () => {
    const { deps } = storeDependencies(null);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, discoveredSecret), { [sourceFile]: "os\n" }),
    );

    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
  });

  it("reports the storage as unavailable for sealing when there is no key and no managed secret", async () => {
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(null).deps);

    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
  });

  it("reports the storage as unavailable for a value sealed with a key the keyring does not hold", async () => {
    const key = randomBytes(32);
    const { deps, asked } = storeDependencies(key);
    const cipher = createCredentialCipher(credentialsFile, deps);

    expect(
      await cipher.run("decrypt", `enc:v2:os:${fingerprintOf(randomBytes(32))}:AAAA.BBBB.CCCC`),
    ).toEqual(storageUnavailable);
    expect(asked.reloaded).toBe(1);
  });

  it("reports the storage as unavailable when the keyring holds no key", async () => {
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(null).deps);

    expect(
      await cipher.run("decrypt", encryptV2OsForTest("secret-token-value", randomBytes(32))),
    ).toEqual(storageUnavailable);
    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
    expect(await cipher.run("decrypt", "plain-value")).toEqual({ ok: true, value: "plain-value" });
  });

  it("answers only once the keyring has answered", async () => {
    const key = randomBytes(32);
    const read = deferred<Buffer | null>();
    const { deps } = storeDependencies(key);
    deps.loadOsKey = () => read.promise;
    const cipher = createCredentialCipher(credentialsFile, deps);

    let answered = false;
    const running = cipher.run("encrypt", "secret-token-value").then((result) => {
      answered = true;
      return result;
    });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(answered).toBe(false);

    read.settle(key);
    const sealed = await running;
    expect(sealed.ok && decryptV2OsValue(sealed.value, key)).toBe("secret-token-value");
  });
});
