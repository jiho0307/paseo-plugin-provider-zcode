import { createDecipheriv, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, platform, userInfo } from "node:os";
import path from "node:path";
import { z } from "zod";

const CIPHER_ALGORITHM = "aes-256-gcm";
const V1_PREFIX = "enc:v1:";
const V2_OS_PREFIX = "enc:v2:os:";
const KEYRING_SERVICE = "ZCode Credential Encryption";

const rawCredentialsFileSchema = z.record(z.string(), z.unknown());

export class CredentialDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialDecryptError";
  }
}

export interface CredentialStoreDependencies {
  readFile(filePath: string): string;
  getKeyringPassword(service: string, account: string): string | null;
  resolveFallbackSecret(): string;
}

export function defaultCredentialsFilePath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const baseDir = env.ZCODE_DATA_BASE_DIR?.trim() || homedir();
  return path.join(baseDir, ".zcode", "v2", "credentials.json");
}

export function defaultFallbackSecret(env: Readonly<Record<string, string | undefined>>): string {
  const explicit = env.ZCODE_CREDENTIAL_SECRET?.trim();
  if (explicit) {
    return explicit;
  }
  let username = "unknown";
  try {
    username = userInfo().username;
  } catch {
    // Sandboxed runtimes may not expose passwd entries.
  }
  return `zcode-credential-fallback:${platform()}:${homedir()}:${username}`;
}

interface KeyringEntry {
  getPassword(): string | null;
}

interface KeyringModule {
  Entry: new (service: string, username: string) => KeyringEntry;
}

const KEYRING_PACKAGE_NAME = ["@napi-rs", "keyring"].join("/");
const ZCODE_UNPACKED_KEYRING_PATH =
  "/usr/lib/zcode/app.asar.unpacked/node_modules/@napi-rs/keyring-linux-x64-gnu/keyring.linux-x64-gnu.node";

function isKeyringModule(value: unknown): value is KeyringModule {
  return (
    typeof value === "object" &&
    value !== null &&
    "Entry" in value &&
    typeof value.Entry === "function"
  );
}

let cachedKeyringModule: KeyringModule | null | undefined;

function loadKeyringModule(): KeyringModule | null {
  if (cachedKeyringModule !== undefined) {
    return cachedKeyringModule;
  }

  const candidates: Array<() => unknown> = [];
  if (typeof import.meta.url === "string" && import.meta.url.startsWith("file:")) {
    const localRequire = createRequire(import.meta.url);
    candidates.push(() => localRequire(KEYRING_PACKAGE_NAME));
  }
  if (process.platform === "linux" && process.arch === "x64") {
    // Paseo evaluates the bundle without a module URL, and ZCode unpacks only the native binding.
    const zcodeRequire = createRequire(ZCODE_UNPACKED_KEYRING_PATH);
    candidates.push(() => zcodeRequire(ZCODE_UNPACKED_KEYRING_PATH));
  }

  for (const load of candidates) {
    try {
      const loaded = load();
      if (isKeyringModule(loaded)) {
        cachedKeyringModule = loaded;
        return loaded;
      }
    } catch {
      // Try next candidate when native addon is outside the evaluated bundle path.
    }
  }

  cachedKeyringModule = null;
  return null;
}

export function createDefaultCredentialStoreDependencies(
  env: Readonly<Record<string, string | undefined>>,
): CredentialStoreDependencies {
  return {
    readFile(filePath) {
      return readFileSync(filePath, "utf8");
    },
    getKeyringPassword(service, account) {
      const keyring = loadKeyringModule();
      if (!keyring) {
        return null;
      }
      try {
        const entry = new keyring.Entry(service, account);
        return entry.getPassword();
      } catch {
        return null;
      }
    },
    resolveFallbackSecret() {
      return defaultFallbackSecret(env);
    },
  };
}

export function decryptV1Value(value: string, secret: string): string {
  if (!value.startsWith(V1_PREFIX)) {
    return value;
  }
  const parts = value.slice(V1_PREFIX.length).split(".");
  if (parts.length !== 3) {
    throw new CredentialDecryptError("Malformed enc:v1 credential entry");
  }
  const [ivRaw, tagRaw, cipherRaw] = parts;
  if (!ivRaw || !tagRaw || !cipherRaw) {
    throw new CredentialDecryptError("Malformed enc:v1 credential entry");
  }
  const key = createHash("sha256").update(secret).digest();
  return decryptAesGcm(key, ivRaw, tagRaw, cipherRaw);
}

export function decryptV2OsValue(value: string, key: Buffer): string {
  if (!value.startsWith(V2_OS_PREFIX)) {
    throw new CredentialDecryptError("Value does not carry enc:v2:os prefix");
  }
  const rest = value.slice(V2_OS_PREFIX.length);
  const colonIndex = rest.indexOf(":");
  if (colonIndex === -1) {
    throw new CredentialDecryptError("Malformed enc:v2:os credential entry");
  }
  const fingerprint = rest.slice(0, colonIndex);
  const expectedFingerprint = createHash("sha256").update(key).digest("hex").slice(0, 24);
  if (fingerprint !== expectedFingerprint) {
    throw new CredentialDecryptError("OS keyring key fingerprint mismatch");
  }
  const parts = rest.slice(colonIndex + 1).split(".");
  if (parts.length !== 3) {
    throw new CredentialDecryptError("Malformed enc:v2:os credential payload");
  }
  const [ivRaw, tagRaw, cipherRaw] = parts;
  if (!ivRaw || !tagRaw || !cipherRaw) {
    throw new CredentialDecryptError("Malformed enc:v2:os credential payload");
  }
  return decryptAesGcm(key, ivRaw, tagRaw, cipherRaw);
}

function decryptAesGcm(key: Buffer, ivRaw: string, tagRaw: string, cipherRaw: string): string {
  const iv = Buffer.from(ivRaw, "base64url");
  const authTag = Buffer.from(tagRaw, "base64url");
  const cipherText = Buffer.from(cipherRaw, "base64url");
  try {
    const decipher = createDecipheriv(CIPHER_ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(cipherText), decipher.final()]).toString("utf8");
  } catch {
    throw new CredentialDecryptError("Failed to decrypt credential entry");
  }
}

function resolveOsKey(filePath: string, deps: CredentialStoreDependencies): Buffer | null {
  const account = createHash("sha256").update(path.resolve(filePath)).digest("hex");
  const password = deps.getKeyringPassword(KEYRING_SERVICE, account);
  if (!password || !/^[A-Za-z0-9_-]{43}$/u.test(password)) {
    return null;
  }
  const key = Buffer.from(password, "base64url");
  return key.length === 32 ? key : null;
}

const errnoSchema = z.object({ code: z.string() });

function isEnoent(error: unknown): boolean {
  const parsed = errnoSchema.safeParse(error);
  return parsed.success && parsed.data.code === "ENOENT";
}

export function readCredentialStore(
  filePath: string,
  deps: CredentialStoreDependencies,
): Record<string, string> {
  let rawText: string;
  try {
    rawText = deps.readFile(filePath);
  } catch (error) {
    if (isEnoent(error)) {
      return {};
    }
    throw error;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return {};
  }

  const parsedRecord = rawCredentialsFileSchema.safeParse(parsedJson);
  if (!parsedRecord.success) {
    return {};
  }

  let osKey: Buffer | null | undefined;
  let fallbackSecret: string | undefined;
  const decrypted: Record<string, string> = {};

  for (const [entryKey, rawValue] of Object.entries(parsedRecord.data)) {
    if (typeof rawValue !== "string") {
      continue;
    }

    if (rawValue.startsWith(V2_OS_PREFIX)) {
      if (osKey === undefined) {
        osKey = resolveOsKey(filePath, deps);
      }
      if (!osKey) {
        continue;
      }
      try {
        decrypted[entryKey] = decryptV2OsValue(rawValue, osKey);
      } catch {
        // Skip unreadable entries rather than exposing ciphertext as plaintext.
      }
      continue;
    }

    if (rawValue.startsWith(V1_PREFIX)) {
      fallbackSecret ??= deps.resolveFallbackSecret();
      try {
        decrypted[entryKey] = decryptV1Value(rawValue, fallbackSecret);
      } catch {
        // Skip unreadable entries rather than exposing ciphertext as plaintext.
      }
      continue;
    }

    // Never pass unrecognized enc:* prefixes through as plaintext.
    if (rawValue.startsWith("enc:")) {
      continue;
    }

    decrypted[entryKey] = rawValue;
  }

  return decrypted;
}
