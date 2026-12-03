import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CredentialDecryptError,
  decryptV2OsValue,
  readCredentialStore,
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
    const filePath = "/fake/home/.zcode/v2/credentials.json";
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
