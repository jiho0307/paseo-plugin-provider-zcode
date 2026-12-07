import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CredentialDecryptError, decryptV2OsValue } from "./credential-crypto";
import { encryptV2OsForTest } from "./credential-fixtures";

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
