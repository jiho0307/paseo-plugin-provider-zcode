import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, platform, userInfo } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ZCodeInstallation } from "../install";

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

export interface KeyringModule {
  Entry: new (service: string, username: string, options?: KeyringEntryOptions) => KeyringEntry;
}

interface KeyringEntryOptions {
  linux?: { store?: "secret-service" };
}

export interface KeyringSources {
  platform: NodeJS.Platform;
  arch: string;
  /** Loads the plugin's own keyring package, or a native addon by absolute path. */
  load(id: string): unknown;
  warn(message: string): void;
}

const KEYRING_PACKAGE_NAME = ["@napi-rs", "keyring"].join("/");

// ZCode ships exactly one native binding for each platform and architecture it packages.
const KEYRING_BINDING_SUFFIXES: Readonly<Record<string, string>> = {
  "darwin-x64": "darwin-x64",
  "darwin-arm64": "darwin-arm64",
  "linux-x64": "linux-x64-gnu",
  "linux-arm64": "linux-arm64-gnu",
  "win32-x64": "win32-x64-msvc",
  "win32-arm64": "win32-arm64-msvc",
};

export function keyringBindingPath(
  platform: NodeJS.Platform,
  arch: string,
  unpackedNodeModulesDir: string,
): string | undefined {
  const suffix = KEYRING_BINDING_SUFFIXES[`${platform}-${arch}`];
  if (suffix === undefined) return undefined;
  return path.join(
    unpackedNodeModulesDir,
    "@napi-rs",
    `keyring-${suffix}`,
    `keyring.${suffix}.node`,
  );
}

function isKeyringModule(value: unknown): value is KeyringModule {
  return (
    typeof value === "object" &&
    value !== null &&
    "Entry" in value &&
    typeof value.Entry === "function"
  );
}

function loadKeyringModule(
  unpackedNodeModulesDir: string | undefined,
  sources: KeyringSources,
): KeyringModule | null {
  const binding =
    unpackedNodeModulesDir === undefined
      ? undefined
      : keyringBindingPath(sources.platform, sources.arch, unpackedNodeModulesDir);
  for (const id of [KEYRING_PACKAGE_NAME, binding]) {
    if (id === undefined) continue;
    try {
      const loaded = sources.load(id);
      if (isKeyringModule(loaded)) return loaded;
    } catch {
      // Paseo evaluates the bundle without a module URL, so only ZCode's own binding can load.
    }
  }
  return null;
}

const localKeyringSources: KeyringSources = {
  platform: process.platform,
  arch: process.arch,
  load(id) {
    if (id === KEYRING_PACKAGE_NAME) {
      if (typeof import.meta.url !== "string" || !import.meta.url.startsWith("file:")) {
        return undefined;
      }
      return createRequire(import.meta.url)(id);
    }
    return createRequire(id)(id);
  },
  warn: (message) => console.warn(`[zcode] ${message}`),
};

export function createDefaultCredentialStoreDependencies(
  env: Readonly<Record<string, string | undefined>>,
  installation: ZCodeInstallation | undefined,
  sources: KeyringSources = localKeyringSources,
): CredentialStoreDependencies {
  let keyring: KeyringModule | null | undefined;
  let warned = false;
  return {
    readFile(filePath) {
      return readFileSync(filePath, "utf8");
    },
    getKeyringPassword(service, account) {
      if (keyring === undefined) {
        keyring = loadKeyringModule(installation?.unpackedNodeModulesDir, sources);
      }
      if (!keyring) {
        return null;
      }
      try {
        // Linux has several keyrings, and ZCode Desktop writes its key to Secret Service only.
        return new keyring.Entry(service, account, {
          linux: { store: "secret-service" },
        }).getPassword();
      } catch (error) {
        if (!warned) {
          warned = true;
          sources.warn(
            `Cannot read the OS keyring, so ZCode account credentials are skipped: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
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

function osKeyFingerprint(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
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
  if (fingerprint !== osKeyFingerprint(key)) {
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

export type CredentialCipherResult =
  | { ok: true; value: string }
  | {
      ok: false;
      error: {
        code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE" | "ZCODE_CREDENTIAL_DECRYPT_FAILED";
        message: string;
      };
    };

export interface CredentialCipher {
  run(operation: "encrypt" | "decrypt", value: string): CredentialCipherResult;
}

// ZCode keeps the two failures apart. Its OAuth recovery deletes a stored login on a failed decrypt
// and never on an unavailable store, so a missing key or a value sealed with another key must not
// pass for a corrupt value.
const storageUnavailable: CredentialCipherResult = {
  ok: false,
  error: {
    code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
    message:
      "System credential storage is unavailable. Unlock the OS credential store and restart the application or CLI to retry.",
  },
};
// ZCode also names a failed decrypt by the prefix of this message, wherever the code got lost.
const decryptFailed: CredentialCipherResult = {
  ok: false,
  error: {
    code: "ZCODE_CREDENTIAL_DECRYPT_FAILED",
    message: "凭据解密失败:Invalid encrypted credential",
  },
};
const V2_PREFIX = "enc:v2:";
const V2_SOURCES = ["os", "env"];
const V2_FINGERPRINT_PATTERN = /^[a-f0-9]{24}$/u;

function encryptV2OsValue(value: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(CIPHER_ALGORITHM, key, iv);
  const cipherText = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const parts = [iv, cipher.getAuthTag(), cipherText].map((part) => part.toString("base64url"));
  return `${V2_OS_PREFIX}${osKeyFingerprint(key)}:${parts.join(".")}`;
}

/**
 * The cipher that app-server delegates to its host, bound to one credentials file. It reads the
 * OS keyring and never creates a key, so a first sign-in stays a job for ZCode Desktop.
 */
export function createCredentialCipher(
  filePath: string,
  deps: CredentialStoreDependencies,
): CredentialCipher {
  // ZCode keeps the outcome of a key load until it restarts, so a locked store is asked once.
  let key: Buffer | null | undefined;
  const osKey = () => (key ??= resolveOsKey(filePath, deps));

  function openV2(value: string): CredentialCipherResult {
    const [source, fingerprint, payload, ...rest] = value.slice(V2_PREFIX.length).split(":");
    if (
      source === undefined ||
      !V2_SOURCES.includes(source) ||
      fingerprint === undefined ||
      !V2_FINGERPRINT_PATTERN.test(fingerprint) ||
      !payload ||
      rest.length > 0
    ) {
      return decryptFailed;
    }
    const current = osKey();
    if (!current || source !== "os" || osKeyFingerprint(current) !== fingerprint) {
      return storageUnavailable;
    }
    try {
      return { ok: true, value: decryptV2OsValue(value, current) };
    } catch {
      return decryptFailed;
    }
  }

  function open(value: string): CredentialCipherResult {
    if (value.startsWith(V2_PREFIX)) return openV2(value);
    if (value.startsWith("enc:") && !value.startsWith(V1_PREFIX)) return decryptFailed;
    try {
      return { ok: true, value: decryptV1Value(value, deps.resolveFallbackSecret()) };
    } catch {
      return decryptFailed;
    }
  }

  return {
    run(operation, value) {
      if (operation === "decrypt") return open(value);
      const current = osKey();
      return current ? { ok: true, value: encryptV2OsValue(value, current) } : storageUnavailable;
    },
  };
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
