import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const CIPHER_ALGORITHM = "aes-256-gcm";
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/u;
export const V1_PREFIX = "enc:v1:";
export const V2_PREFIX = "enc:v2:";
export const V2_OS_PREFIX = "enc:v2:os:";
export const V2_ENV_PREFIX = "enc:v2:env:";
const V2_FINGERPRINT_PATTERN = /^[a-f0-9]{24}$/u;

export class CredentialDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialDecryptError";
  }
}

/** The source and the fingerprint that a well-formed enc:v2 value names. */
export interface SealedHeader {
  readonly source: "os" | "env";
  readonly fingerprint: string;
}

/** The 24-character hex fingerprint ZCode derives for an OS keyring or managed-secret key. */
export function keyFingerprint(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

/** The key ZCode makes of its managed secret. */
export function keyOfSecret(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

/**
 * The keys ZCode tries for a value of its first format, in its order: the managed secret as it
 * is, that secret without the whitespace around it, and the derived secret, which sealed values
 * from before a secret was configured.
 */
export function legacyKeys(secret: string | undefined, derived: string): Buffer[] {
  return [...new Set([secret || derived, secret?.trim() || derived, derived])].map((candidate) =>
    createHash("sha256").update(candidate).digest(),
  );
}

/** The key a well-formed value of one enc:v2 source names, or undefined when its format cannot be read. */
export function v2Fingerprint(value: string, prefix: string): string | undefined {
  const start = prefix.length;
  const fingerprint = value.slice(start, start + 24);
  return V2_FINGERPRINT_PATTERN.test(fingerprint) && value.charAt(start + 24) === ":"
    ? fingerprint
    : undefined;
}

export function sealedHeader(value: string): SealedHeader | undefined {
  const [source, fingerprint, payload, ...rest] = value.slice(V2_PREFIX.length).split(":");
  if (
    (source !== "os" && source !== "env") ||
    fingerprint === undefined ||
    !V2_FINGERPRINT_PATTERN.test(fingerprint) ||
    !payload ||
    rest.length > 0
  ) {
    return undefined;
  }
  return { source, fingerprint };
}

export function encryptV2Sealed(value: string, source: "os" | "env", key: Buffer): string {
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const cipher = createCipheriv(CIPHER_ALGORITHM, key, iv);
  const cipherText = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const parts = [iv, cipher.getAuthTag(), cipherText].map((part) => part.toString("base64url"));
  return `${V2_PREFIX}${source}:${keyFingerprint(key)}:${parts.join(".")}`;
}

/** Opens a value of ZCode's first format with the first of the keys that sealed it. */
export function decryptV1Value(value: string, keys: readonly Buffer[]): string {
  if (!value.startsWith(V1_PREFIX)) {
    return value;
  }
  const parts = value.slice(V1_PREFIX.length).split(".");
  if (parts.length !== 3) {
    throw new CredentialDecryptError("Malformed enc:v1 credential entry");
  }
  const [ivRaw, tagRaw, cipherRaw] = parts;
  if (!ivRaw || !tagRaw || cipherRaw === undefined) {
    throw new CredentialDecryptError("Malformed enc:v1 credential entry");
  }
  for (const key of keys) {
    try {
      return decryptAesGcm(key, ivRaw, tagRaw, cipherRaw);
    } catch {
      // The next key may be the one that sealed the value.
    }
  }
  throw new CredentialDecryptError("Failed to decrypt credential entry");
}

export function decryptV2OsValue(value: string, key: Buffer): string {
  return decryptV2Sealed(value, "os", key);
}

export function decryptV2EnvValue(value: string, key: Buffer): string {
  return decryptV2Sealed(value, "env", key);
}

/** Opens a value of either enc:v2 source, which names the fingerprint of the key that sealed it. */
function decryptV2Sealed(value: string, source: "os" | "env", key: Buffer): string {
  const prefix = `${V2_PREFIX}${source}:`;
  if (!value.startsWith(prefix)) {
    throw new CredentialDecryptError(`Value does not carry ${V2_PREFIX}${source} prefix`);
  }
  const rest = value.slice(prefix.length);
  const colonIndex = rest.indexOf(":");
  if (colonIndex === -1) {
    throw new CredentialDecryptError(`Malformed ${V2_PREFIX}${source} credential entry`);
  }
  const fingerprint = rest.slice(0, colonIndex);
  if (fingerprint !== keyFingerprint(key)) {
    throw new CredentialDecryptError(
      source === "os"
        ? "OS keyring key fingerprint mismatch"
        : "Managed secret fingerprint mismatch",
    );
  }
  const parts = rest.slice(colonIndex + 1).split(".");
  if (parts.length !== 3) {
    throw new CredentialDecryptError(`Malformed ${V2_PREFIX}${source} credential payload`);
  }
  const [ivRaw, tagRaw, cipherRaw] = parts;
  if (!ivRaw || !tagRaw || cipherRaw === undefined) {
    throw new CredentialDecryptError(`Malformed ${V2_PREFIX}${source} credential payload`);
  }
  return decryptAesGcm(key, ivRaw, tagRaw, cipherRaw);
}

function decryptAesGcm(key: Buffer, ivRaw: string, tagRaw: string, cipherRaw: string): string {
  if (
    !BASE64URL_PATTERN.test(ivRaw) ||
    !BASE64URL_PATTERN.test(tagRaw) ||
    !BASE64URL_PATTERN.test(cipherRaw)
  ) {
    throw new CredentialDecryptError("Failed to decrypt credential entry");
  }
  const iv = Buffer.from(ivRaw, "base64url");
  const authTag = Buffer.from(tagRaw, "base64url");
  if (iv.length !== AES_GCM_IV_BYTES || authTag.length !== AES_GCM_TAG_BYTES) {
    throw new CredentialDecryptError("Failed to decrypt credential entry");
  }
  const cipherText = Buffer.from(cipherRaw, "base64url");
  try {
    const decipher = createDecipheriv(CIPHER_ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(cipherText), decipher.final()]).toString("utf8");
  } catch {
    throw new CredentialDecryptError("Failed to decrypt credential entry");
  }
}
