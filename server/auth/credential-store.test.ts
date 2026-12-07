import { type ExecFileException } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { installationFromEntry, type ZCodeInstallation } from "../install";
import {
  createCredentialCipher,
  createDefaultCredentialStoreDependencies,
  CredentialDecryptError,
  decryptV2OsValue,
  KeychainToolError,
  keychainToolOutcome,
  keyringBindingPath,
  readCredentialStore,
  readCredentialStoreWithOsKey,
  secretFromFile,
  type CredentialCipherResult,
  type CredentialStoreDependencies,
  type KeyringModule,
  type KeyringSources,
  type ManagedSecret,
  type ManagedSecretRefusal,
  type ManagedSecretResolution,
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

/** The parts of a value that `key` seals under an IV of `ivBytes`. */
function sealedParts(key: Buffer, ivBytes: number) {
  const iv = randomBytes(ivBytes);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update("secret-token-value", "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag(),
    text: cipherText.toString("base64url"),
  };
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

function notFound(): Error {
  return Object.assign(new Error("ENOENT"), { code: "ENOENT" });
}

/** What a load or a reload of the keyring answers, which a test may leave to a promise it settles. */
type KeyAnswer = Buffer | null | Promise<Buffer | null>;

/** The answers of the keyring of a test, beyond the one it always gives. */
interface KeyAnswers {
  /** What a reload answers, which is the loaded key unless a test names another. */
  reload?: () => KeyAnswer;
  /** What a load answers, for a test that needs the keyring to answer later. */
  load?: () => Promise<Buffer | null>;
}

/**
 * Dependencies whose OS keyring is one variable, recording which files they were asked about and
 * how often it was asked to read a key again.
 */
function storeDependencies(osKey: Buffer | null, answers: KeyAnswers = {}) {
  const asked = { loaded: [] as string[], reloaded: 0 };
  const deps: CredentialStoreDependencies = {
    readFile() {
      throw notFound();
    },
    async loadOsKey(filePath) {
      asked.loaded.push(filePath);
      return answers.load ? answers.load() : osKey;
    },
    async reloadOsKey(filePath) {
      asked.loaded.push(filePath);
      asked.reloaded += 1;
      return answers.reload ? answers.reload() : osKey;
    },
    resolvedOsKey: () => undefined,
    resolveManagedSecret: () => null,
    resolveFallbackSecret: () => "test-secret",
  };
  return { deps, asked };
}

/** The same dependencies with ZCode's managed secret resolved the way the test needs it. */
function withManagedSecret(deps: CredentialStoreDependencies, managed: ManagedSecretResolution) {
  return { ...deps, resolveManagedSecret: () => managed };
}

/** The secret of a private file ZCode may have written next to a credentials file. */
const fileSecret = "f".repeat(64);
const discoveredSecret: ManagedSecret = { secret: fileSecret, configured: false };
/** What ZCode refuses a launch that names its secret in both ways at once. */
const refusedBothWays: ManagedSecretRefusal = {
  refused: "ZCODE_CREDENTIAL_SECRET and ZCODE_CREDENTIAL_SECRET_FILE name the secret both ways",
  configured: true,
};
/** What ZCode refuses a private file it found on its own, which is no secret it takes. */
const refusedDiscoveredFile: ManagedSecretRefusal = {
  refused: "The file credential-secret next to the credentials file is no secret ZCode takes",
  configured: false,
};

const credentialsFile = resolve("/fake/home", ".zcode", "v2", "credentials.json");
/** The file whose content binds a credentials directory to the key of the OS keyring. */
const sourceFile = join(dirname(credentialsFile), "credential-source");
const keyringKey = randomBytes(32);
const sealedForKeyring = JSON.stringify({ kept: encryptV2OsForTest("kept-value", keyringKey) });
const sealedForFile = JSON.stringify({ kept: encryptV2EnvForTest("kept-value", fileSecret) });

function unreadable(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** The same dependencies, in a directory that holds the given files and no others. */
function inDirectory(deps: CredentialStoreDependencies, files: Record<string, string | Error>) {
  return {
    ...deps,
    readFile(filePath: string) {
      const content = files[filePath];
      if (content === undefined) {
        throw notFound();
      }
      if (content instanceof Error) {
        throw content;
      }
      return content;
    },
  };
}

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

    expect(
      await readCredentialStore(credentialsFile, inDirectory(deps, { [credentialsFile]: rawFile })),
    ).toEqual({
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

    expect(
      await readCredentialStore(credentialsFile, inDirectory(deps, { [credentialsFile]: rawFile })),
    ).toEqual({
      plainKey: "plain-value",
      v1Key: "v1-secret",
    });
  });

  it("returns an empty record when the credentials file does not exist", async () => {
    const { deps, asked } = storeDependencies(null);

    expect(await readCredentialStore("/missing/credentials.json", deps)).toEqual({});
    expect(asked.loaded).toEqual([]);
  });

  it("does not ask the keyring for an entry whose format it cannot read", async () => {
    const rawFile = JSON.stringify({ broken: "enc:v2:os:not-a-fingerprint:AAAA.BBBB.CCCC" });
    const { deps, asked } = storeDependencies(randomBytes(32));

    expect(
      await readCredentialStore(credentialsFile, inDirectory(deps, { [credentialsFile]: rawFile })),
    ).toEqual({});
    expect(asked.loaded).toEqual([]);
  });

  it("reads the key again when an entry was sealed with a key other than the one loaded", async () => {
    const sealingKey = randomBytes(32);
    const rawFile = JSON.stringify({
      first: encryptV2OsForTest("first-value", sealingKey),
      second: encryptV2OsForTest("second-value", sealingKey),
    });
    const { deps, asked } = storeDependencies(randomBytes(32), { reload: () => sealingKey });

    expect(
      await readCredentialStore(credentialsFile, inDirectory(deps, { [credentialsFile]: rawFile })),
    ).toEqual({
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

    expect(
      await readCredentialStore(credentialsFile, inDirectory(deps, { [credentialsFile]: rawFile })),
    ).toEqual({ kept: "kept-value" });
    expect(asked.reloaded).toBe(1);
  });

  it("opens a value the keyring key sealed in a directory bound to the keyring beside a file ZCode refuses", async () => {
    // ZCode asks for the private file of a directory only while no key of the keyring binds it.
    const { deps, asked } = storeDependencies(keyringKey);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, refusedDiscoveredFile), {
          [sourceFile]: "os\n",
          [credentialsFile]: sealedForKeyring,
        }),
      ),
    ).toEqual({ kept: "kept-value" });
    expect(asked.loaded).toEqual([credentialsFile]);
  });

  it("leaves every sealed entry out, and asks no keyring, in a directory ZCode refuses", async () => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v1Key: encryptV1ForTest("v1-secret", "test-secret"),
      v2Key: encryptV2OsForTest("v2-os-secret", keyringKey),
    });
    const { deps, asked } = storeDependencies(keyringKey);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(deps, { [sourceFile]: "file\n", [credentialsFile]: rawFile }),
      ),
    ).toEqual({ plainKey: "plain-value" });
    expect(asked.loaded).toEqual([]);
  });

  it("decrypts enc:v2:env entries with the managed secret and never asks the keyring for them", async () => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v2Key: encryptV2EnvForTest("v2-env-secret", fileSecret),
    });
    const { deps, asked } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, discoveredSecret), { [credentialsFile]: rawFile }),
      ),
    ).toEqual({ plainKey: "plain-value", v2Key: "v2-env-secret" });
    expect(asked.loaded).toEqual([]);
  });

  it("leaves an enc:v2:env entry out in a directory bound to the keyring", async () => {
    // ZCode takes one key for a credentials file, and answers an unavailable store for a value
    // that names another source, even beside the secret that sealed it.
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v2Key: encryptV2EnvForTest("v2-env-secret", fileSecret),
    });
    const { deps, asked } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, discoveredSecret), {
          [sourceFile]: "os\n",
          [credentialsFile]: rawFile,
        }),
      ),
    ).toEqual({ plainKey: "plain-value" });
    expect(asked.loaded).toEqual([]);
  });

  it.each<[string, ManagedSecretResolution]>([
    ["no managed secret resolves", null],
    [
      "another secret sealed the entry",
      { secret: "0".repeat(64), configured: false } satisfies ManagedSecret,
    ],
    ["ZCode refuses the managed secret", refusedBothWays],
  ])("leaves enc:v2:env entries out when %s", async (_, managed) => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v2Key: encryptV2EnvForTest("v2-env-secret", fileSecret),
    });
    const { deps } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, managed), { [credentialsFile]: rawFile }),
      ),
    ).toEqual({ plainKey: "plain-value" });
  });

  it("opens an enc:v1 entry with each key ZCode tries for its first format", async () => {
    // Old ZCode sealed with the secret as it was named, with that secret without the whitespace
    // around it, and, from before a secret was configured, with the one it derives.
    const named = "  configured-secret  ";
    const rawFile = JSON.stringify({
      asNamed: encryptV1ForTest("named-value", named),
      trimmed: encryptV1ForTest("trimmed-value", named.trim()),
      derived: encryptV1ForTest("derived-value", "test-secret"),
      another: encryptV1ForTest("other-value", "another-secret"),
    });
    const { deps } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, { secret: named, configured: true }), {
          [credentialsFile]: rawFile,
        }),
      ),
    ).toEqual({ asNamed: "named-value", trimmed: "trimmed-value", derived: "derived-value" });
  });

  it("opens an enc:v1 entry that the secret of the private file sealed", async () => {
    const rawFile = JSON.stringify({
      fromFile: encryptV1ForTest("file-value", fileSecret),
      derived: encryptV1ForTest("derived-value", "test-secret"),
    });
    const { deps } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, discoveredSecret), { [credentialsFile]: rawFile }),
      ),
    ).toEqual({ fromFile: "file-value", derived: "derived-value" });
  });

  it("opens an enc:v1 entry in a directory bound to the keyring with the derived secret only", async () => {
    // Where the keyring keeps the key, ZCode takes no secret from a private file, so only the
    // secret it derives from the platform, the home directory, and the user sealed such a value.
    const rawFile = JSON.stringify({
      fromFile: encryptV1ForTest("file-value", fileSecret),
      derived: encryptV1ForTest("derived-value", "test-secret"),
    });
    const { deps } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, discoveredSecret), {
          [sourceFile]: "os\n",
          [credentialsFile]: rawFile,
        }),
      ),
    ).toEqual({ derived: "derived-value" });
  });
});

describe("secretFromFile", () => {
  function secretFile(mode: number, content = fileSecret): PrivateSecretFile {
    return { isFile: true, mode, content };
  }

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

    expect(
      readCredentialStoreWithOsKey(
        credentialsFile,
        inDirectory(deps, { [credentialsFile]: rawFile }),
        osKey,
      ),
    ).toEqual({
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

    expect(
      readCredentialStoreWithOsKey(
        credentialsFile,
        inDirectory(deps, { [credentialsFile]: rawFile }),
        null,
      ),
    ).toEqual({
      plainKey: "plain-value",
    });
  });

  it("returns an empty record when the credentials file does not exist", () => {
    const { deps } = storeDependencies(osKey);

    expect(readCredentialStoreWithOsKey("/missing/credentials.json", deps, osKey)).toEqual({});
  });

  it("decrypts enc:v2:env entries with the managed secret and never offers the key it was given", () => {
    const rawFile = JSON.stringify({
      v2EnvKey: encryptV2EnvForTest("v2-env-secret", fileSecret),
    });
    const { deps, asked } = storeDependencies(osKey);

    expect(
      readCredentialStoreWithOsKey(
        credentialsFile,
        inDirectory(withManagedSecret(deps, discoveredSecret), { [credentialsFile]: rawFile }),
        randomBytes(32),
      ),
    ).toEqual({ v2EnvKey: "v2-env-secret" });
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

describe("keychainToolOutcome", () => {
  /** The failure node:child_process hands back for a run of the tool. */
  function exitWith(code: number | string | null, killed = false): ExecFileException {
    return Object.assign(new Error("Command failed"), { code, killed });
  }

  it("takes what the tool printed as the password", () => {
    expect(keychainToolOutcome(null, "a-password\n", "")).toStrictEqual({ password: "a-password" });
  });

  it("takes the status of the tool for a missing item as no item", () => {
    expect(keychainToolOutcome(exitWith(44), "", "")).toStrictEqual({ item: false });
  });

  it("names the silence of the tool when it was stopped", () => {
    expect(keychainToolOutcome(exitWith(null, true), "", "")).toStrictEqual({
      failure: new KeychainToolError("The macOS keychain did not answer within 60 seconds"),
    });
  });

  it("names what the tool printed when it failed", () => {
    expect(
      keychainToolOutcome(exitWith(1), "", "security: SecKeychainSearchCopyAttributes: unknown\n"),
    ).toStrictEqual({
      failure: new KeychainToolError("security: SecKeychainSearchCopyAttributes: unknown"),
    });
  });

  it("names the status of a tool that failed without a word", () => {
    expect(keychainToolOutcome(exitWith(1), "", "")).toStrictEqual({
      failure: new KeychainToolError("The macOS keychain tool exited with status 1"),
    });
  });
});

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
  /** The content of the file ZCode changes whenever it resets a credentials directory. */
  recoveryGeneration?: () => string | undefined;
  /** The private file ZCode falls back to, when the machine has one. */
  secretFile?: PrivateSecretFile;
  /** Makes looking at that file fail, the way a directory nobody may search does. */
  secretFileError?: Error;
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
    recoveryGeneration: () => (options.recoveryGeneration ? options.recoveryGeneration() : ""),
    readSecretFile(secretPath) {
      asked.secretFiles.push(secretPath);
      if (options.secretFileError) throw options.secretFileError;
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

  it("reads the key again once ZCode reset the directory since the key was read", async () => {
    const rotated = randomBytes(32);
    let generation = "";
    let password = key.toString("base64url");
    const fake = fakeSources({
      password: () => password,
      recoveryGeneration: () => generation,
    });
    const deps = dependencies(fake);
    expect(await deps.loadOsKey(filePath)).toEqual(key);

    // ZCode Desktop writes another generation when it resets a store, and signs in with a new key.
    generation = "generation-of-the-reset";
    password = rotated.toString("base64url");
    expect(deps.resolvedOsKey(filePath)).toBeUndefined();
    expect(await deps.loadOsKey(filePath)).toEqual(rotated);
    expect(deps.resolvedOsKey(filePath)).toEqual(rotated);
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("answers no key once ZCode reset the directory and the keyring holds none", async () => {
    let generation = "";
    let password: string | null = key.toString("base64url");
    const fake = fakeSources({
      password: () => password,
      recoveryGeneration: () => generation,
    });
    const deps = dependencies(fake);
    expect(await deps.loadOsKey(filePath)).toEqual(key);

    generation = "generation-of-the-reset";
    password = null;
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(deps.resolvedOsKey(filePath)).toBeUndefined();
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("keeps the key it read while the generation of the directory cannot be read", async () => {
    const fake = fakeSources({
      password: () => key.toString("base64url"),
      recoveryGeneration: () => undefined,
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(deps.resolvedOsKey(filePath)).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(1);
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

  it("keeps the key it had when reading again fails, and keeps answering null to reloads of that state", async () => {
    let failing = false;
    const fake = fakeSources({
      read: () =>
        failing
          ? Promise.reject(new Error("The user canceled the keychain prompt"))
          : Promise.resolve(key.toString("base64url")),
      fileState: () => "size-512",
    });
    const deps = dependencies(fake);
    expect(await deps.loadOsKey(filePath)).toEqual(key);

    failing = true;
    expect(await deps.reloadOsKey(filePath)).toBeNull();
    expect(await deps.reloadOsKey(filePath)).toBeNull();
    expect(fake.asked.constructed).toHaveLength(2);
    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(deps.resolvedOsKey(filePath)).toEqual(key);
  });

  it("lets concurrent reloads of the same file state share the new key", async () => {
    const rotated = randomBytes(32);
    let current = key;
    const fake = fakeSources({
      password: () => current.toString("base64url"),
      fileState: () => "size-512",
    });
    const deps = dependencies(fake);
    expect(await deps.loadOsKey(filePath)).toEqual(key);

    current = rotated;
    const [first, second] = await Promise.all([
      deps.reloadOsKey(filePath),
      deps.reloadOsKey(filePath),
    ]);

    expect([first, second]).toEqual([rotated, rotated]);
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("shares one keyring read between reloads of two connections", async () => {
    const rotated = randomBytes(32);
    const reads: Array<ReturnType<typeof deferred<string | null>>> = [];
    const fake = fakeSources({
      read() {
        const read = deferred<string | null>();
        reads.push(read);
        return read.promise;
      },
      fileState: () => "size-512",
    });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    const initial = first.loadOsKey(filePath);
    reads[0]?.settle(key.toString("base64url"));
    expect(await initial).toEqual(key);

    // Two connections reload for the same reset before the keyring answers.
    const firstReload = first.reloadOsKey(filePath);
    const secondReload = second.reloadOsKey(filePath);
    expect(fake.asked.constructed).toHaveLength(2);

    reads[1]?.settle(rotated.toString("base64url"));
    expect(await Promise.all([firstReload, secondReload])).toEqual([rotated, rotated]);
    expect(first.resolvedOsKey(filePath)).toEqual(rotated);
    expect(second.resolvedOsKey(filePath)).toEqual(rotated);
  });

  it("keeps the previous key when a reload shared across connections fails", async () => {
    const reads: Array<ReturnType<typeof deferred<string | null>>> = [];
    const fake = fakeSources({
      read() {
        const read = deferred<string | null>();
        reads.push(read);
        return read.promise;
      },
      fileState: () => "size-512",
    });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    const initial = first.loadOsKey(filePath);
    reads[0]?.settle(key.toString("base64url"));
    expect(await initial).toEqual(key);

    const firstReload = first.reloadOsKey(filePath);
    const secondReload = second.reloadOsKey(filePath);
    expect(fake.asked.constructed).toHaveLength(2);

    reads[1]?.fail(new Error("The user canceled the keychain prompt"));
    expect(await Promise.all([firstReload, secondReload])).toEqual([null, null]);
    expect(first.resolvedOsKey(filePath)).toEqual(key);
    expect(second.resolvedOsKey(filePath)).toEqual(key);
  });

  it("reads the key again on reload when ZCode advances the generation with the same file state", async () => {
    const rotated = randomBytes(32);
    let generation = "";
    let failing = true;
    const fake = fakeSources({
      read: () =>
        failing
          ? Promise.reject(new Error("The keyring was locked"))
          : Promise.resolve(rotated.toString("base64url")),
      fileState: () => undefined,
      recoveryGeneration: () => generation,
    });
    const memory: OsKeyMemory = {
      keys: new Map([[resolve(filePath), { kind: "key", key, generation }]]),
    };
    const deps = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    expect(await deps.reloadOsKey(filePath)).toBeNull();
    expect(fake.asked.constructed).toHaveLength(1);

    // ZCode reset the directory and wrote a new generation while the credentials file is still absent.
    generation = "generation-of-the-reset";
    failing = false;
    expect(await deps.reloadOsKey(filePath)).toEqual(rotated);
    expect(fake.asked.constructed).toHaveLength(2);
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

  it("refuses a discovered file that others may read, as ZCode refuses that store", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100644, content: fileSecret } });

    expect(dependencies(fake).resolveManagedSecret(filePath)).toEqual(refusedDiscoveredFile);
  });

  it("refuses a discovered file that is no regular file", () => {
    const fake = fakeSources({ secretFile: { isFile: false, mode: 0o40700, content: "" } });

    expect(dependencies(fake).resolveManagedSecret(filePath)).toEqual(refusedDiscoveredFile);
  });

  it("refuses a secret file that cannot be looked at", () => {
    const fake = fakeSources({
      secretFileError: Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
    });

    expect(dependencies(fake).resolveManagedSecret(filePath)).toEqual({
      refused: "The managed secret of ZCode cannot be read: EACCES: permission denied",
      configured: false,
    });
  });

  it("refuses a file the launch names that cannot be looked at", () => {
    const fake = fakeSources({
      secretFileError: Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
    });

    expect(
      dependencies(fake, installation, {
        ZCODE_CREDENTIAL_SECRET_FILE: "/etc/zcode/secret",
      }).resolveManagedSecret(filePath),
    ).toEqual({
      refused: "The managed secret of ZCode cannot be read: EACCES: permission denied",
      configured: true,
    });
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

  it("refuses a file the launch names that holds no secret", () => {
    const fake = fakeSources();

    expect(
      dependencies(fake, installation, {
        ZCODE_CREDENTIAL_SECRET_FILE: "/etc/zcode/secret",
      }).resolveManagedSecret(filePath),
    ).toEqual({
      refused: "The file ZCODE_CREDENTIAL_SECRET_FILE names holds no managed secret",
      configured: true,
    });
    expect(fake.asked.secretFiles).toEqual(["/etc/zcode/secret"]);
  });

  it("refuses the secret when the launch names it both ways, as ZCode refuses that launch", () => {
    const fake = fakeSources({ secretFile: { isFile: true, mode: 0o100600, content: fileSecret } });

    expect(
      dependencies(fake, installation, {
        ZCODE_CREDENTIAL_SECRET: "configured-secret",
        ZCODE_CREDENTIAL_SECRET_FILE: "/etc/zcode/secret",
      }).resolveManagedSecret(filePath),
    ).toEqual(refusedBothWays);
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
    message: "凭据解密失败：Invalid encrypted credential",
  },
};

function fingerprintOf(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

/** What a value sealed for `key` under one enc:v2 source looks like. */
function sealingOf(source: "os" | "env", key: Buffer) {
  return expect.stringMatching(
    new RegExp(
      `^enc:v2:${source}:${fingerprintOf(key)}:[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]*$`,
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
    const { deps, asked } = storeDependencies(loadedKey, { reload: () => currentKey });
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

  it.each<[string, ManagedSecretResolution, string]>([
    [
      "a secret the launch names",
      { secret: "  configured-secret  ", configured: true },
      "  configured-secret  ",
    ],
    ["the private file ZCode fell back to", discoveredSecret, fileSecret],
  ])(
    "opens a value of ZCode's first format with each key ZCode tries, from %s",
    async (_, managed, secret) => {
      const { deps } = storeDependencies(randomBytes(32));
      const cipher = createCredentialCipher(
        credentialsFile,
        inDirectory(withManagedSecret(deps, managed), {}),
      );

      // ZCode answers a failed decrypt with a code that makes its OAuth recovery delete the stored
      // login, so every key it tries has to open the value here as well.
      expect(await cipher.run("decrypt", encryptV1ForTest("as-named", secret))).toEqual({
        ok: true,
        value: "as-named",
      });
      expect(await cipher.run("decrypt", encryptV1ForTest("trimmed", secret.trim()))).toEqual({
        ok: true,
        value: "trimmed",
      });
      expect(await cipher.run("decrypt", encryptV1ForTest("derived", "test-secret"))).toEqual({
        ok: true,
        value: "derived",
      });
      expect(await cipher.run("decrypt", encryptV1ForTest("other", "another-secret"))).toEqual(
        decryptFailed,
      );
    },
  );

  it("opens a value of ZCode's first format in a directory bound to the keyring with the derived secret only", async () => {
    // Where the keyring keeps the key, ZCode takes no secret from a private file, so only the
    // secret it derives from the platform, the home directory, and the user sealed such a value.
    const { deps } = storeDependencies(keyringKey);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, discoveredSecret), { [sourceFile]: "os\n" }),
    );

    expect(await cipher.run("decrypt", encryptV1ForTest("derived", "test-secret"))).toEqual({
      ok: true,
      value: "derived",
    });
    expect(await cipher.run("decrypt", encryptV1ForTest("from-file", fileSecret))).toEqual(
      decryptFailed,
    );
  });

  // ZCode takes the key of the keyring before it opens a value of its first format, and answers an
  // unavailable store for a directory bound to the keyring when the keyring holds no key.
  it.each<[string, Record<string, string | Error>]>([
    ["a value sealed for the keyring", { [credentialsFile]: sealedForKeyring }],
    ["its source marker", { [sourceFile]: "os\n" }],
  ])(
    "answers an unavailable store for a value of ZCode's first format in a directory bound to the keyring by %s, when the keyring holds no key",
    async (_, files) => {
      const cipher = createCredentialCipher(
        credentialsFile,
        inDirectory(storeDependencies(null).deps, files),
      );

      expect(await cipher.run("decrypt", encryptV1ForTest("kept-value", "test-secret"))).toEqual(
        storageUnavailable,
      );
    },
  );

  it("reads the key of the keyring before it opens a value of ZCode's first format in a directory bound to it", async () => {
    const { deps, asked } = storeDependencies(keyringKey);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(deps, { [sourceFile]: "os\n" }),
    );

    expect(await cipher.run("decrypt", encryptV1ForTest("derived", "test-secret"))).toEqual({
      ok: true,
      value: "derived",
    });
    expect(asked.loaded).toEqual([credentialsFile]);
  });

  it("opens a value of ZCode's first format without the keyring in a directory bound to no key", async () => {
    // ZCode makes a key for a directory bound to none, which stays a job for ZCode Desktop here, and
    // opens such a value with the secret it derives without that key.
    const { deps, asked } = storeDependencies(null);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(deps, {
        [credentialsFile]: JSON.stringify({ legacy: encryptV1ForTest("derived", "test-secret") }),
      }),
    );

    expect(await cipher.run("decrypt", encryptV1ForTest("derived", "test-secret"))).toEqual({
      ok: true,
      value: "derived",
    });
    expect(asked.loaded).toEqual([]);
  });

  it("seals and opens an empty plaintext across enc:v2:os, enc:v2:env, and enc:v1", async () => {
    const osKey = randomBytes(32);
    const osCipher = createCredentialCipher(credentialsFile, storeDependencies(osKey).deps);
    const sealedOs = await osCipher.run("encrypt", "");
    expect(sealedOs).toEqual({ ok: true, value: sealingOf("os", osKey) });
    expect(await osCipher.run("decrypt", sealedOs.ok ? sealedOs.value : "")).toEqual({
      ok: true,
      value: "",
    });

    const envCipher = createCredentialCipher(
      credentialsFile,
      withManagedSecret(storeDependencies(null).deps, discoveredSecret),
    );
    const sealedEnv = await envCipher.run("encrypt", "");
    expect(sealedEnv).toEqual({ ok: true, value: sealingOf("env", keyOfSecret(fileSecret)) });
    expect(await envCipher.run("decrypt", sealedEnv.ok ? sealedEnv.value : "")).toEqual({
      ok: true,
      value: "",
    });

    expect(await osCipher.run("decrypt", encryptV1ForTest("", "test-secret"))).toEqual({
      ok: true,
      value: "",
    });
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

  // Node drops characters outside base64url as it decodes, and Node 22 still takes a GCM tag of
  // four bytes, so each of these would open without ZCode's checks of the parts.
  it.each<[string, (key: Buffer) => string]>([
    [
      "a part with a character outside base64url",
      (key) => {
        const { iv, tag, text } = sealedParts(key, 12);
        return `${iv}.${tag.toString("base64url")}!.${text}`;
      },
    ],
    [
      "an authentication tag of four bytes",
      (key) => {
        const { iv, tag, text } = sealedParts(key, 12);
        return `${iv}.${tag.subarray(0, 4).toString("base64url")}.${text}`;
      },
    ],
    [
      "an IV of eight bytes",
      (key) => {
        const { iv, tag, text } = sealedParts(key, 8);
        return `${iv}.${tag.toString("base64url")}.${text}`;
      },
    ],
  ])("reports a decrypt failure for %s that the key would open", async (_, payload) => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(key).deps);

    expect(await cipher.run("decrypt", `enc:v2:os:${fingerprintOf(key)}:${payload(key)}`)).toEqual(
      decryptFailed,
    );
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
  ])("seals as enc:v2:os in a directory bound to the keyring by %s", async (_, files) => {
    const { deps } = storeDependencies(keyringKey);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, discoveredSecret), files),
    );

    const sealed = await cipher.run("encrypt", "secret-token-value");
    expect(sealed).toEqual({ ok: true, value: sealingOf("os", keyringKey) });
  });

  // ZCode answers an unavailable store for each of these directories, whatever key the keyring
  // holds. It never writes a value of another source beside the values that are already there.
  it.each<[string, ManagedSecretResolution, Record<string, string | Error>, string]>([
    [
      "whose source marker names a source other than the keyring",
      discoveredSecret,
      { [sourceFile]: "file\n" },
      "The file credential-source next to the credentials file names a source other than the OS keyring",
    ],
    [
      "whose source marker cannot be read",
      discoveredSecret,
      { [sourceFile]: unreadable("EACCES") },
      "The file credential-source next to the credentials file cannot be read: EACCES",
    ],
    [
      "whose credentials file cannot be read",
      discoveredSecret,
      { [credentialsFile]: unreadable("EACCES") },
      "The credentials file cannot be read: EACCES",
    ],
    [
      "that holds values a managed secret sealed, with no secret to be found",
      null,
      { [credentialsFile]: sealedForFile },
      "The credentials file holds values that a managed secret sealed, and ZCode finds none",
    ],
    [
      "bound to no key of the keyring, beside a private file that is no secret ZCode takes",
      refusedDiscoveredFile,
      {},
      "The file credential-secret next to the credentials file is no secret ZCode takes",
    ],
  ])("answers an unavailable store in a directory %s", async (_, managed, files, reason) => {
    const { deps, asked } = storeDependencies(keyringKey);
    const warnings: string[] = [];
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, managed), files),
      (message) => warnings.push(message),
    );

    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
    expect(await cipher.run("decrypt", encryptV2EnvForTest("kept-value", fileSecret))).toEqual(
      storageUnavailable,
    );
    // ZCode takes its key before it opens a value of its first format as well.
    expect(await cipher.run("decrypt", encryptV1ForTest("kept-value", "test-secret"))).toEqual(
      storageUnavailable,
    );
    // The keyring is not asked for a directory ZCode refuses, so nobody is asked to unlock it.
    expect(asked.loaded).toEqual([]);
    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
    // A person who finds a store unavailable needs the reason, and one warning names it.
    expect(warnings).toEqual([
      `ZCode answers an unavailable store, so this cipher does: ${reason}`,
    ]);
  });

  // ZCode decides the secret a launch names before it looks at the directory, so what it refuses
  // there refuses a directory that holds a value the keyring key sealed as well.
  it.each<[string, ManagedSecretRefusal]>([
    [
      "a file the launch names that holds no secret",
      {
        refused: "The file ZCODE_CREDENTIAL_SECRET_FILE names holds no managed secret",
        configured: true,
      },
    ],
    ["a launch that names the secret both ways", refusedBothWays],
  ])(
    "answers an unavailable store for %s, even for a value the keyring key sealed",
    async (_, managed) => {
      const { deps, asked } = storeDependencies(keyringKey);
      const warnings: string[] = [];
      const cipher = createCredentialCipher(
        credentialsFile,
        inDirectory(withManagedSecret(deps, managed), { [credentialsFile]: sealedForKeyring }),
        (message) => warnings.push(message),
      );

      expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
      expect(await cipher.run("decrypt", encryptV2OsForTest("kept-value", keyringKey))).toEqual(
        storageUnavailable,
      );
      expect(asked.loaded).toEqual([]);
      // A person who finds a store unavailable needs the reason, and one warning names it.
      expect(warnings).toEqual([
        `ZCode answers an unavailable store, so this cipher does: ${managed.refused}`,
      ]);
    },
  );

  // ZCode asks for the private file of a directory only while no key of the keyring binds it, so
  // a file it refuses changes nothing in a directory bound to the keyring.
  it.each<[string, Record<string, string | Error>]>([
    ["a value sealed for the keyring", { [credentialsFile]: sealedForKeyring }],
    ["its source marker", { [sourceFile]: "os\n" }],
  ])(
    "takes the key of the keyring in a directory bound to it by %s, beside a private file ZCode refuses",
    async (_, files) => {
      const { deps, asked } = storeDependencies(keyringKey);
      const warnings: string[] = [];
      const cipher = createCredentialCipher(
        credentialsFile,
        inDirectory(withManagedSecret(deps, refusedDiscoveredFile), files),
        (message) => warnings.push(message),
      );

      expect(await cipher.run("decrypt", encryptV2OsForTest("kept-value", keyringKey))).toEqual({
        ok: true,
        value: "kept-value",
      });
      expect(await cipher.run("encrypt", "secret-token-value")).toEqual({
        ok: true,
        value: sealingOf("os", keyringKey),
      });
      expect(asked.loaded).toEqual([credentialsFile, credentialsFile]);
      expect(warnings).toEqual([]);
    },
  );

  // ZCode takes one key for a credentials file, and refuses a value that names another source.
  it.each<[string, ManagedSecretResolution, Record<string, string | Error>, string]>([
    [
      "an enc:v2:env value in a directory bound to the keyring",
      discoveredSecret,
      { [sourceFile]: "os\n" },
      encryptV2EnvForTest("kept-value", fileSecret),
    ],
    [
      "an enc:v2:os value under a secret the launch names",
      { secret: fileSecret, configured: true },
      {},
      encryptV2OsForTest("kept-value", keyringKey),
    ],
  ])("answers an unavailable store for %s", async (_, managed, files, value) => {
    const { deps, asked } = storeDependencies(keyringKey);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, managed), files),
    );

    expect(await cipher.run("decrypt", value)).toEqual(storageUnavailable);
    expect(asked.loaded).toEqual([]);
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

  // ZCode Desktop makes a new key when it resets a store. A value sealed with the key that was
  // read before that opens for nobody once the keyring no longer holds it.
  it("seals with the key the keyring holds now when the file names a key other than the one it read before", async () => {
    const replacedKey = randomBytes(32);
    const currentKey = randomBytes(32);
    const { deps, asked } = storeDependencies(replacedKey, { reload: () => currentKey });
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(deps, {
        [credentialsFile]: JSON.stringify({
          kept: encryptV2OsForTest("kept-value", currentKey),
        }),
      }),
    );

    const sealed = await cipher.run("encrypt", "secret-token-value");

    expect(sealed).toEqual({ ok: true, value: sealingOf("os", currentKey) });
    expect(asked.loaded).toEqual([credentialsFile, credentialsFile]);
    expect(asked.reloaded).toBe(1);
  });

  // ZCode Desktop writes another generation when it resets a store, and keeps no key it read before
  // that. A value sealed with that key opens for nobody after the reset.
  it("seals with the key the keyring holds now once ZCode reset the directory since the key was read", async () => {
    const readBefore = randomBytes(32);
    const madeAfterwards = randomBytes(32);
    let generation = "";
    let password = readBefore.toString("base64url");
    const fake = fakeSources({
      password: () => password,
      recoveryGeneration: () => generation,
    });
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(dependencies(fake), { [sourceFile]: "os\n" }),
    );
    expect(await cipher.run("decrypt", encryptV2OsForTest("kept-value", readBefore))).toEqual({
      ok: true,
      value: "kept-value",
    });

    // ZCode emptied the file and left the directory pinned, for the key of the next sign-in.
    generation = "generation-of-the-reset";
    password = madeAfterwards.toString("base64url");

    const sealed = await cipher.run("encrypt", "secret-token-value");

    expect(sealed).toEqual({ ok: true, value: sealingOf("os", madeAfterwards) });
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("seals with the new key when encryption joins a read started before a reset", async () => {
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    const oldRead = deferred<string | null>();
    let generation = "";
    const fake = fakeSources({
      read: () =>
        generation === "" ? oldRead.promise : Promise.resolve(newKey.toString("base64url")),
      recoveryGeneration: () => generation,
    });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const cipher = createCredentialCipher(credentialsFile, inDirectory(second, {}));

    const pending = first.loadOsKey(credentialsFile);
    generation = "reset";
    const sealed = cipher.run("encrypt", "secret-token-value");
    oldRead.settle(oldKey.toString("base64url"));

    expect(await sealed).toEqual({ ok: true, value: sealingOf("os", newKey) });
    expect(await pending).toEqual(newKey);
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("reports the storage as unavailable for sealing when the file names another key and the keyring cannot be read again", async () => {
    const { deps, asked } = storeDependencies(randomBytes(32), { reload: () => null });
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(deps, {
        [credentialsFile]: JSON.stringify({
          kept: encryptV2OsForTest("kept-value", randomBytes(32)),
        }),
      }),
    );

    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
    expect(asked.reloaded).toBe(1);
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
    const { deps } = storeDependencies(key, { load: () => read.promise });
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
