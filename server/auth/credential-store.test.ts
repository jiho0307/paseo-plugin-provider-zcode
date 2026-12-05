import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { installationFromEntry } from "../install";
import {
  createCredentialCipher,
  createDefaultCredentialStoreDependencies,
  CredentialDecryptError,
  decryptV2OsValue,
  keyringBindingPath,
  readCredentialStore,
  type CredentialCipherResult,
  type CredentialStoreDependencies,
} from "./credential-store";

function encryptV2OsForTest(plaintext: string, key: Buffer): string {
  const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v2:os:${fingerprint}:${iv.toString("base64url")}.${tag.toString("base64url")}.${cipherText.toString("base64url")}`;
}

function encryptV1ForTest(plaintext: string, secret: string): string {
  const key = createHash("sha256").update(secret).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("base64url")}.${tag.toString("base64url")}.${cipherText.toString("base64url")}`;
}

describe("credential-store", () => {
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

  it("reads and decrypts plaintext, enc:v1, and enc:v2:os entries while skipping unknown enc prefixes", () => {
    const osKey = randomBytes(32);
    const fallbackSecret = "test-secret";
    // The account hashes the absolute path, which carries a drive letter on Windows.
    const filePath = resolve("/fake/home", ".zcode", "v2", "credentials.json");
    const expectedAccount = createHash("sha256").update(filePath).digest("hex");

    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v1Key: encryptV1ForTest("v1-secret", fallbackSecret),
      v2Key: encryptV2OsForTest("v2-os-secret", osKey),
      unknownEnc: "enc:v9:future:abc.def.ghi",
    });

    const deps: CredentialStoreDependencies = {
      readFile: (path) => {
        expect(path).toBe(filePath);
        return rawFile;
      },
      getKeyringPassword: (service, account) => {
        expect(service).toBe("ZCode Credential Encryption");
        expect(account).toBe(expectedAccount);
        return osKey.toString("base64url");
      },
      resolveFallbackSecret: () => fallbackSecret,
    };

    const result = readCredentialStore(filePath, deps);

    expect(result).toEqual({
      plainKey: "plain-value",
      v1Key: "v1-secret",
      v2Key: "v2-os-secret",
    });
  });

  it("returns an empty record when the credentials file does not exist", () => {
    const notFound = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const deps: CredentialStoreDependencies = {
      readFile: () => {
        throw notFound;
      },
      getKeyringPassword: () => null,
      resolveFallbackSecret: () => "unused",
    };

    expect(readCredentialStore("/missing/credentials.json", deps)).toEqual({});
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

describe("createDefaultCredentialStoreDependencies", () => {
  const installation = installationFromEntry("/opt/ZCode/resources/glm/zcode.cjs", "linux");
  const packageName = "@napi-rs/keyring";

  function keyringModule(options: { password?: string; error?: Error } = {}) {
    const constructed: unknown[][] = [];
    return {
      constructed,
      module: {
        Entry: class {
          constructor(...args: unknown[]) {
            constructed.push(args);
            if (options.error) throw options.error;
          }
          getPassword() {
            return options.password ?? null;
          }
        },
      },
    };
  }

  it.each<[NodeJS.Platform, string, string]>([
    ["darwin", "x64", "darwin-x64"],
    ["darwin", "arm64", "darwin-arm64"],
    ["linux", "x64", "linux-x64-gnu"],
    ["linux", "arm64", "linux-arm64-gnu"],
    ["win32", "x64", "win32-x64-msvc"],
    ["win32", "arm64", "win32-arm64-msvc"],
  ])(
    "loads ZCode's %s-%s binding and requires Secret Service on Linux",
    (platform, arch, suffix) => {
      const loaded: string[] = [];
      const keyring = keyringModule({ password: "key" });
      const deps = createDefaultCredentialStoreDependencies({}, installation, {
        platform,
        arch,
        load(id) {
          loaded.push(id);
          if (id === packageName) throw new Error("The bundle does not carry the package");
          return keyring.module;
        },
        warn(message) {
          throw new Error(message);
        },
      });

      expect(deps.getKeyringPassword("ZCode Credential Encryption", "account")).toBe("key");
      expect(loaded).toEqual([
        packageName,
        join(
          installation.unpackedNodeModulesDir,
          "@napi-rs",
          `keyring-${suffix}`,
          `keyring.${suffix}.node`,
        ),
      ]);
      expect(keyring.constructed).toEqual([
        ["ZCode Credential Encryption", "account", { linux: { store: "secret-service" } }],
      ]);
    },
  );

  it("prefers the keyring package of the plugin when it can be loaded", () => {
    const loaded: string[] = [];
    const keyring = keyringModule({ password: "key" });
    const deps = createDefaultCredentialStoreDependencies({}, installation, {
      platform: "linux",
      arch: "x64",
      load(id) {
        loaded.push(id);
        return id === packageName ? keyring.module : undefined;
      },
      warn(message) {
        throw new Error(message);
      },
    });

    expect(deps.getKeyringPassword("service", "account")).toBe("key");
    expect(loaded).toEqual([packageName]);
  });

  it("returns no password when ZCode ships no binding for the platform", () => {
    const loaded: string[] = [];
    const deps = createDefaultCredentialStoreDependencies({}, installation, {
      platform: "freebsd",
      arch: "x64",
      load(id) {
        loaded.push(id);
        throw new Error("The bundle does not carry the package");
      },
      warn(message) {
        throw new Error(message);
      },
    });

    expect(deps.getKeyringPassword("service", "account")).toBeNull();
    expect(loaded).toEqual([packageName]);
  });

  it("returns no password when there is no Desktop installation to load the binding from", () => {
    const loaded: string[] = [];
    const deps = createDefaultCredentialStoreDependencies({}, undefined, {
      platform: "linux",
      arch: "x64",
      load(id) {
        loaded.push(id);
        throw new Error("The bundle does not carry the package");
      },
      warn(message) {
        throw new Error(message);
      },
    });

    expect(deps.getKeyringPassword("service", "account")).toBeNull();
    expect(loaded).toEqual([packageName]);
  });

  it("skips the key and warns once when the required store is unavailable", () => {
    const warnings: string[] = [];
    const keyring = keyringModule({ error: new Error("Secret Service is not available") });
    const deps = createDefaultCredentialStoreDependencies({}, installation, {
      platform: "linux",
      arch: "x64",
      load(id) {
        if (id === packageName) throw new Error("The bundle does not carry the package");
        return keyring.module;
      },
      warn(message) {
        warnings.push(message);
      },
    });

    expect(deps.getKeyringPassword("service", "account")).toBeNull();
    expect(deps.getKeyringPassword("service", "account")).toBeNull();
    expect(warnings).toEqual([
      "Cannot read the OS keyring, so ZCode account credentials are skipped: Secret Service is not available",
    ]);
    expect(keyring.constructed).toHaveLength(2);
  });
});

const credentialsFile = resolve("/fake/home", ".zcode", "v2", "credentials.json");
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

function cipherDependencies(osKey: Buffer | null) {
  let passwordReads = 0;
  const deps: CredentialStoreDependencies = {
    readFile: () => {
      throw new Error("The cipher does not read the credentials file");
    },
    getKeyringPassword: () => {
      passwordReads += 1;
      return osKey?.toString("base64url") ?? null;
    },
    resolveFallbackSecret: () => "test-secret",
  };
  return { deps, passwordReads: () => passwordReads };
}

describe("createCredentialCipher", () => {
  it("opens an enc:v2:os value that the keyring key sealed", () => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, cipherDependencies(key).deps);

    expect(cipher.run("decrypt", encryptV2OsForTest("secret-token-value", key))).toEqual({
      ok: true,
      value: "secret-token-value",
    });
  });

  it("seals a value as enc:v2:os that the same key opens again", () => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, cipherDependencies(key).deps);
    const sealed = cipher.run("encrypt", "secret-token-value");

    expect(sealed.ok && sealed.value).toMatch(
      new RegExp(
        `^enc:v2:os:${fingerprintOf(key)}:[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]+$`,
        "u",
      ),
    );
    const value = sealed.ok ? sealed.value : "";
    expect(decryptV2OsValue(value, key)).toBe("secret-token-value");
    expect(cipher.run("decrypt", value)).toEqual({ ok: true, value: "secret-token-value" });
  });

  it("opens legacy values with the fallback secret and returns plain values", () => {
    const cipher = createCredentialCipher(
      credentialsFile,
      cipherDependencies(randomBytes(32)).deps,
    );

    expect(cipher.run("decrypt", encryptV1ForTest("v1-secret", "test-secret"))).toEqual({
      ok: true,
      value: "v1-secret",
    });
    expect(cipher.run("decrypt", "plain-value")).toEqual({ ok: true, value: "plain-value" });
  });

  it.each([
    ["a value under an enc prefix this cipher does not know", "enc:v9:future:abc.def.ghi"],
    ["a fingerprint that is not 24 hex digits", "enc:v2:os:not-a-fingerprint:AAAA.BBBB.CCCC"],
    ["a payload of fewer than three parts", "enc:v2:os:%fingerprint%:AAAA"],
    ["a payload the key does not open", "enc:v2:os:%fingerprint%:AAAA.BBBB.CCCC"],
  ])("reports a decrypt failure for %s", (_, template) => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, cipherDependencies(key).deps);

    expect(cipher.run("decrypt", template.replace("%fingerprint%", fingerprintOf(key)))).toEqual(
      decryptFailed,
    );
  });

  it.each([
    ["a value sealed for a managed secret", "enc:v2:env:%other%:AAAA.BBBB.CCCC"],
    ["a value sealed with another key", "enc:v2:os:%other%:AAAA.BBBB.CCCC"],
  ])("reports the storage as unavailable for %s", (_, template) => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, cipherDependencies(key).deps);

    expect(
      cipher.run("decrypt", template.replace("%other%", fingerprintOf(randomBytes(32)))),
    ).toEqual(storageUnavailable);
  });

  it("reports the storage as unavailable when the keyring holds no key", () => {
    const cipher = createCredentialCipher(credentialsFile, cipherDependencies(null).deps);

    expect(
      cipher.run("decrypt", encryptV2OsForTest("secret-token-value", randomBytes(32))),
    ).toEqual(storageUnavailable);
    expect(cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
    expect(cipher.run("decrypt", "plain-value")).toEqual({ ok: true, value: "plain-value" });
  });

  it("reads the keyring once, however many operations it runs", () => {
    const key = randomBytes(32);
    const { deps, passwordReads } = cipherDependencies(key);
    const cipher = createCredentialCipher(credentialsFile, deps);
    const sealed = encryptV2OsForTest("secret-token-value", key);

    cipher.run("decrypt", sealed);
    cipher.run("encrypt", "another-value");
    cipher.run("decrypt", sealed);

    expect(passwordReads()).toBe(1);
  });
});
