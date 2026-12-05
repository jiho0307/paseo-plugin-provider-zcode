import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, platform, userInfo } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ZCodeInstallation } from "../install";

const CIPHER_ALGORITHM = "aes-256-gcm";
const V1_PREFIX = "enc:v1:";
const V2_PREFIX = "enc:v2:";
const V2_OS_PREFIX = "enc:v2:os:";
const V2_ENV_PREFIX = "enc:v2:env:";
const V2_SOURCES = ["os", "env"];
const V2_FINGERPRINT_PATTERN = /^[a-f0-9]{24}$/u;
const KEYRING_SERVICE = "ZCode Credential Encryption";
const KEYRING_PASSWORD_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
// The file in which ZCode keeps the secret of a directory that has no key in the OS keyring.
const CREDENTIAL_SECRET_FILE = "credential-secret";
// The file whose content binds a directory to the key of the OS keyring.
const CREDENTIAL_SOURCE_FILE = "credential-source";
const OS_SOURCE_MARKER = "os\n";
// The length ZCode asks of its managed secret, in bytes.
const MANAGED_SECRET_MIN_BYTES = 32;
const MANAGED_SECRET_MAX_BYTES = 4096;

const rawCredentialsFileSchema = z.record(z.string(), z.unknown());

export class CredentialDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialDecryptError";
  }
}

export interface CredentialStoreDependencies {
  readFile(filePath: string): string;
  /**
   * The key ZCode Desktop keeps in the OS keyring for `filePath`, or null when the keyring holds
   * none or cannot be read. Reading the OS keyring can wait for a person to answer a prompt.
   */
  loadOsKey(filePath: string): Promise<Buffer | null>;
  /** Reads the key again, past the outcome that an earlier load settled on. */
  reloadOsKey(filePath: string): Promise<Buffer | null>;
  /** The key that an earlier load settled on in this process, or undefined when none did. */
  resolvedOsKey(filePath: string): Buffer | null | undefined;
  /**
   * The secret ZCode manages for `filePath`, which seals enc:v2:env values, or null when there is
   * none. It is the one the launch names, or else the one of the private file next to the file.
   */
  resolveManagedSecret(filePath: string): ManagedSecret | null;
  resolveFallbackSecret(): string;
}

/**
 * The secret ZCode manages for a credentials file. ZCode makes the key of enc:v2:env values from
 * it, and it never keeps that secret in the OS keyring.
 */
export interface ManagedSecret {
  readonly secret: string;
  /** Whether the launch named the secret, which ZCode puts before every key of the OS keyring. */
  readonly configured: boolean;
}

/** What a file that may hold a managed secret looks like. */
export interface PrivateSecretFile {
  readonly isFile: boolean;
  readonly mode: number;
  readonly content: string;
}

type RememberedKey =
  | { readonly kind: "key"; readonly key: Buffer }
  | { readonly kind: "no key"; readonly fileState: string | undefined }
  | { readonly kind: "loading"; readonly promise: Promise<Buffer | null> };

/** What the process heard from the OS keyring, by absolute credentials file. */
export interface OsKeyMemory {
  readonly keys: Map<string, RememberedKey>;
}

// Reading the OS keyring can wait for a person, and a catalog is read without waiting, so every
// reader in the process shares what one of them learned.
const processOsKeyMemory: OsKeyMemory = { keys: new Map() };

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
  getPassword(): Promise<string | null>;
}

export interface KeyringModule {
  AsyncEntry: new (
    service: string,
    username: string,
    options?: KeyringEntryOptions,
  ) => KeyringEntry;
}

interface KeyringEntryOptions {
  linux?: { store?: "secret-service" };
}

export interface KeyringSources {
  platform: NodeJS.Platform;
  arch: string;
  /** Loads the plugin's own keyring package, or a native addon by absolute path. */
  load(id: string): unknown;
  /** Names the current content of a file, or undefined when the file does not exist. */
  fileState(filePath: string): string | undefined;
  /** Reads a file that may hold ZCode's managed secret, or null when it cannot be read. */
  readSecretFile(filePath: string): PrivateSecretFile | null;
  /** Reads a generic password from the macOS keychain, or null when it holds none. */
  readKeychain(service: string, account: string): Promise<string | null>;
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
    "AsyncEntry" in value &&
    typeof value.AsyncEntry === "function"
  );
}

function failureOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface KeyringLoad {
  readonly keyring: KeyringModule | undefined;
  readonly failure: string | undefined;
}

function loadKeyring(
  unpackedNodeModulesDir: string | undefined,
  sources: KeyringSources,
): KeyringLoad {
  let own: unknown;
  try {
    own = sources.load(KEYRING_PACKAGE_NAME);
  } catch {
    // Paseo evaluates the bundle without a module URL, so the plugin's own package rarely loads.
  }
  if (isKeyringModule(own)) {
    return { keyring: own, failure: undefined };
  }

  const binding =
    unpackedNodeModulesDir === undefined
      ? undefined
      : keyringBindingPath(sources.platform, sources.arch, unpackedNodeModulesDir);
  if (binding === undefined) {
    return {
      keyring: undefined,
      failure:
        unpackedNodeModulesDir === undefined
          ? "ZCode Desktop was not found to load it from"
          : `ZCode ships none for ${sources.platform}-${sources.arch}`,
    };
  }

  try {
    const loaded = sources.load(binding);
    if (isKeyringModule(loaded)) {
      return { keyring: loaded, failure: undefined };
    }
    return { keyring: undefined, failure: `${binding} exports no asynchronous entry` };
  } catch (error) {
    return { keyring: undefined, failure: `cannot be loaded: ${failureOf(error)}` };
  }
}

const SECURITY_TOOL = "/usr/bin/security";
// Reading the keychain may wait for a person to answer its prompt.
const KEYCHAIN_TIMEOUT_MS = 60_000;

function localFileState(filePath: string): string | undefined {
  try {
    const stats = statSync(filePath);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    // A file that cannot be looked at, such as one that does not exist, has no state.
    return undefined;
  }
}

function localSecretFile(filePath: string): PrivateSecretFile | null {
  try {
    const stats = statSync(filePath);
    return { isFile: stats.isFile(), mode: stats.mode, content: readFileSync(filePath, "utf8") };
  } catch {
    return null;
  }
}

/**
 * The secret a file holds, the way ZCode takes it. A file that ZCode discovered on its own must be
 * private to its owner, which a file the launch named need not be.
 * See docs/decisions/0016-take-the-key-of-enc-v2-env-values-from-the-managed-secret-of-zcode.md.
 */
export function secretFromFile(
  file: PrivateSecretFile | null,
  named: boolean,
  platform: NodeJS.Platform,
): string | null {
  if (file === null || !file.isFile) {
    return null;
  }
  // Windows reports no mode that says who may read a file, so ZCode asks for none there either.
  if (!named && platform !== "win32" && (file.mode & 0o077) !== 0) {
    return null;
  }
  const bytes = Buffer.byteLength(file.content, "utf8");
  return bytes >= MANAGED_SECRET_MIN_BYTES && bytes <= MANAGED_SECRET_MAX_BYTES
    ? file.content
    : null;
}

/** The password of a generic keychain item, or null when the keychain holds no such item. */
export function readMacKeychain(service: string, account: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(
      SECURITY_TOOL,
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      { timeout: KEYCHAIN_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout.trim());
        } else if (error.code === 44) {
          // The tool exits with 44 when the keychain holds no such item.
          resolve(null);
        } else if (error.killed) {
          reject(
            new Error(
              `The macOS keychain did not answer within ${KEYCHAIN_TIMEOUT_MS / 1000} seconds`,
            ),
          );
        } else {
          const detail = stderr.trim();
          reject(new Error(detail || `The macOS keychain tool exited with status ${error.code}`));
        }
      },
    );
  });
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
  fileState: localFileState,
  readSecretFile: localSecretFile,
  readKeychain: readMacKeychain,
  warn: (message) => console.warn(`[zcode] ${message}`),
};

// ZCode stores the key as a 32-byte key in base64url, which takes 43 characters.
function keyFromPassword(password: string | null): Buffer | null {
  if (password === null || !KEYRING_PASSWORD_PATTERN.test(password)) {
    return null;
  }
  const key = Buffer.from(password, "base64url");
  return key.length === 32 ? key : null;
}

type KeyringReader = (account: string) => Promise<string | null>;

/**
 * The dependencies on the OS keyring of this machine. A read may wait for a person to answer a
 * prompt, so it is asynchronous, and a key that was read is remembered for the rest of the
 * process. A keyring that refused is not asked again by the connection that asked, as ZCode keeps
 * the outcome of a load until it restarts.
 */
export function createDefaultCredentialStoreDependencies(
  env: Readonly<Record<string, string | undefined>>,
  installation: ZCodeInstallation | undefined,
  sources: KeyringSources = localKeyringSources,
  memory: OsKeyMemory = processOsKeyMemory,
): CredentialStoreDependencies {
  const loads = new Map<string, Promise<Buffer | null>>();
  const refused = new Set<string>();
  const reloadedFor = new Map<string, string | undefined>();
  let reader: KeyringReader | undefined;
  let warnedAboutReader = false;
  let warnedAboutRead = false;

  function resolveReader(): KeyringReader {
    if (reader) {
      return reader;
    }
    const { keyring, failure } = loadKeyring(installation?.unpackedNodeModulesDir, sources);
    if (keyring) {
      reader = async (account) =>
        // Linux has several keyrings, and ZCode Desktop writes its key to Secret Service only.
        new keyring.AsyncEntry(KEYRING_SERVICE, account, {
          linux: { store: "secret-service" },
        }).getPassword();
    } else if (sources.platform === "darwin") {
      // Paseo Desktop is hardened without the entitlement that lets a process load the native
      // modules of other teams, so the key comes from the keychain tool of the system instead.
      warnAboutReader(
        `Cannot load ZCode's keyring binding (${failure}). The macOS keychain is read with the security tool instead, which macOS may ask to allow.`,
      );
      reader = (account) => sources.readKeychain(KEYRING_SERVICE, account);
    } else {
      warnAboutReader(
        `Cannot load ZCode's keyring binding (${failure}), so ZCode account credentials are skipped.`,
      );
      reader = async () => null;
    }
    return reader;
  }

  function warnAboutReader(message: string): void {
    if (warnedAboutReader) {
      return;
    }
    warnedAboutReader = true;
    sources.warn(message);
  }

  // One read of the keyring serves every reader in the process that needs the same key.
  function askKeyring(id: string): Promise<Buffer | null> {
    const previous = memory.keys.get(id);
    // Taken before the keyring is asked, so that a file written while a prompt is open asks again.
    const fileState = sources.fileState(id);
    const account = createHash("sha256").update(id).digest("hex");
    const asked = resolveReader()(account).then(
      (password) => {
        const key = keyFromPassword(password);
        memory.keys.set(id, key ? { kind: "key", key } : { kind: "no key", fileState });
        return key;
      },
      (error: unknown) => {
        // A key that was read before still opens everything it sealed.
        if (previous?.kind === "key") {
          memory.keys.set(id, previous);
        } else {
          memory.keys.delete(id);
        }
        throw error;
      },
    );
    memory.keys.set(id, { kind: "loading", promise: asked });
    return asked;
  }

  function track(
    id: string,
    asked: Promise<Buffer | null>,
    rememberRefusal: boolean,
  ): Promise<Buffer | null> {
    let load = loads.get(id);
    if (load === undefined) {
      load = asked.then(undefined, (error: unknown) => {
        if (!warnedAboutRead) {
          warnedAboutRead = true;
          sources.warn(
            `Cannot read the OS keyring, so ZCode account credentials are skipped: ${failureOf(error)}`,
          );
        }
        if (rememberRefusal) {
          refused.add(id);
        }
        return null;
      });
      loads.set(id, load);
      void load.then(() => loads.delete(id));
    }
    return load;
  }

  function loadKey(filePath: string): Promise<Buffer | null> {
    const id = path.resolve(filePath);
    const remembered = memory.keys.get(id);
    if (remembered?.kind === "key") {
      return Promise.resolve(remembered.key);
    }
    // ZCode Desktop writes the file when an account signs in, so an unchanged file keeps the answer.
    if (remembered?.kind === "no key" && remembered.fileState === sources.fileState(id)) {
      return Promise.resolve(null);
    }
    if (refused.has(id)) {
      return Promise.resolve(null);
    }
    return track(id, remembered?.kind === "loading" ? remembered.promise : askKeyring(id), true);
  }

  async function reloadKey(filePath: string): Promise<Buffer | null> {
    const id = path.resolve(filePath);
    const fileState = sources.fileState(id);
    // Each read may be a prompt, so a value the keyring cannot open asks once per file state. A
    // file without a state, such as one that does not exist, counts as a state of its own.
    if (reloadedFor.has(id) && reloadedFor.get(id) === fileState) {
      return loadKey(filePath);
    }
    reloadedFor.set(id, fileState);
    await loads.get(id);
    // A refusal to read again leaves the key that was read before in use.
    return track(id, askKeyring(id), false);
  }

  return {
    readFile(filePath) {
      return readFileSync(filePath, "utf8");
    },
    loadOsKey(filePath) {
      return loadKey(filePath);
    },
    reloadOsKey(filePath) {
      return reloadKey(filePath);
    },
    resolvedOsKey(filePath) {
      const remembered = memory.keys.get(path.resolve(filePath));
      return remembered?.kind === "key" ? remembered.key : undefined;
    },
    resolveManagedSecret(filePath) {
      const named = env.ZCODE_CREDENTIAL_SECRET;
      const namedFile = env.ZCODE_CREDENTIAL_SECRET_FILE;
      // ZCode refuses a launch that names the secret both ways.
      if (named && namedFile) {
        return null;
      }
      if (named) {
        return { secret: named, configured: true };
      }
      const secretPath =
        namedFile || path.join(path.dirname(path.resolve(filePath)), CREDENTIAL_SECRET_FILE);
      const secret = secretFromFile(
        sources.readSecretFile(secretPath),
        Boolean(namedFile),
        sources.platform,
      );
      return secret === null ? null : { secret, configured: Boolean(namedFile) };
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

function keyFingerprint(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

/** The key ZCode makes of its managed secret. */
function keyOfSecret(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

/** The key a managed secret holds for a value that names `fingerprint`, or null when it is another. */
function managedKeyFor(
  managed: ManagedSecret | null,
  fingerprint: string | undefined,
): Buffer | null {
  if (managed === null || fingerprint === undefined) {
    return null;
  }
  const key = keyOfSecret(managed.secret);
  return keyFingerprint(key) === fingerprint ? key : null;
}

export function decryptV2OsValue(value: string, key: Buffer): string {
  return decryptV2Sealed(value, "os", key);
}

function decryptV2EnvValue(value: string, key: Buffer): string {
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
  if (!ivRaw || !tagRaw || !cipherRaw) {
    throw new CredentialDecryptError(`Malformed ${V2_PREFIX}${source} credential payload`);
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

/** The key a well-formed value of one enc:v2 source names, or undefined when its format cannot be read. */
function v2Fingerprint(value: string, prefix: string): string | undefined {
  const start = prefix.length;
  const fingerprint = value.slice(start, start + 24);
  return V2_FINGERPRINT_PATTERN.test(fingerprint) && value.charAt(start + 24) === ":"
    ? fingerprint
    : undefined;
}

async function keyForFingerprint(
  filePath: string,
  deps: CredentialStoreDependencies,
  fingerprint: string,
): Promise<Buffer | null> {
  const key = await deps.loadOsKey(filePath);
  // ZCode Desktop makes a new key when it resets a store whose key it could not read.
  if (key && keyFingerprint(key) !== fingerprint) {
    return deps.reloadOsKey(filePath);
  }
  return key;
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
  run(operation: "encrypt" | "decrypt", value: string): Promise<CredentialCipherResult>;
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

function encryptV2Sealed(value: string, source: "os" | "env", key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(CIPHER_ALGORITHM, key, iv);
  const cipherText = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const parts = [iv, cipher.getAuthTag(), cipherText].map((part) => part.toString("base64url"));
  return `${V2_PREFIX}${source}:${keyFingerprint(key)}:${parts.join(".")}`;
}

/** The opened value, or the failure ZCode reports for a payload that the key does not open. */
function opened(decrypt: () => string): CredentialCipherResult {
  try {
    return { ok: true, value: decrypt() };
  } catch {
    return decryptFailed;
  }
}

/**
 * The cipher that app-server delegates to its host, bound to one credentials file. It reads the
 * OS keyring and the managed secret of ZCode and creates no key, so a first sign-in stays a job
 * for ZCode Desktop.
 */
export function createCredentialCipher(
  filePath: string,
  deps: CredentialStoreDependencies,
): CredentialCipher {
  async function openV2(value: string): Promise<CredentialCipherResult> {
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
    // ZCode keeps its managed secret out of the OS keyring, so the keyring is asked only about os values.
    if (source === "env") {
      const key = managedKeyFor(deps.resolveManagedSecret(filePath), fingerprint);
      return key ? opened(() => decryptV2EnvValue(value, key)) : storageUnavailable;
    }
    const current = await keyForFingerprint(filePath, deps, fingerprint);
    if (!current || keyFingerprint(current) !== fingerprint) {
      return storageUnavailable;
    }
    return opened(() => decryptV2OsValue(value, current));
  }

  // ZCode seals with the secret the launch names, then with the private file of a directory that
  // is bound to no key of the OS keyring, and only then with the key of the OS keyring.
  async function sealingKey(): Promise<SealingKey | null> {
    const managed = deps.resolveManagedSecret(filePath);
    if (managed?.configured) {
      return { key: keyOfSecret(managed.secret), source: "env" };
    }
    if (managed && !isBoundToOsKeyring(filePath, deps)) {
      return { key: keyOfSecret(managed.secret), source: "env" };
    }
    const osKey = await deps.loadOsKey(filePath);
    return osKey ? { key: osKey, source: "os" } : null;
  }

  async function open(value: string): Promise<CredentialCipherResult> {
    if (value.startsWith(V2_PREFIX)) return openV2(value);
    if (value.startsWith("enc:") && !value.startsWith(V1_PREFIX)) return decryptFailed;
    try {
      return { ok: true, value: decryptV1Value(value, deps.resolveFallbackSecret()) };
    } catch {
      return decryptFailed;
    }
  }

  return {
    async run(operation, value) {
      if (operation === "decrypt") return open(value);
      const sealing = await sealingKey();
      return sealing
        ? { ok: true, value: encryptV2Sealed(value, sealing.source, sealing.key) }
        : storageUnavailable;
    },
  };
}

const errnoSchema = z.object({ code: z.string() });

function isEnoent(error: unknown): boolean {
  const parsed = errnoSchema.safeParse(error);
  return parsed.success && parsed.data.code === "ENOENT";
}

/** The parsed credentials file, or null when there is none that can be read as one. */
function readCredentialRecord(
  filePath: string,
  deps: CredentialStoreDependencies,
): Record<string, unknown> | null {
  let rawText: string;
  try {
    rawText = deps.readFile(filePath);
  } catch (error) {
    if (isEnoent(error)) {
      return null;
    }
    throw error;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return null;
  }

  const parsedRecord = rawCredentialsFileSchema.safeParse(parsedJson);
  return parsedRecord.success ? parsedRecord.data : null;
}

/** The key ZCode seals a value with, and the source that names where it keeps that key. */
interface SealingKey {
  readonly key: Buffer;
  readonly source: "os" | "env";
}

/**
 * Whether ZCode bound the directory of a credentials file to the key of the OS keyring. It marks
 * that with a file and keeps it by writing enc:v2:os values. Such a directory never takes the key
 * of a private file, because the values that are already there need the other key.
 */
function isBoundToOsKeyring(filePath: string, deps: CredentialStoreDependencies): boolean {
  const record = readCredentialRecord(filePath, deps);
  const boundByValue = Object.values(record ?? {}).some(
    (value) => typeof value === "string" && value.startsWith(V2_OS_PREFIX),
  );
  if (boundByValue) {
    return true;
  }
  try {
    const marker = deps.readFile(
      path.join(path.dirname(path.resolve(filePath)), CREDENTIAL_SOURCE_FILE),
    );
    return marker === OS_SOURCE_MARKER;
  } catch (error) {
    // A marker that cannot be read may bind the directory, so the private file is left alone.
    return !isEnoent(error);
  }
}

/** The keys a credentials file names, each offered for the values that name its fingerprint. */
interface StoreKeys {
  /** The key of the OS keyring. */
  os(fingerprint: string | undefined): Buffer | null;
  /** The key ZCode made of its managed secret. */
  env(fingerprint: string | undefined): Buffer | null;
}

/** The key of the managed secret of `filePath` for a value that names `fingerprint`. */
function managedKeyForFile(
  filePath: string,
  deps: CredentialStoreDependencies,
  fingerprint: string | undefined,
): Buffer | null {
  return managedKeyFor(deps.resolveManagedSecret(filePath), fingerprint);
}

function decryptCredentialRecord(
  record: Record<string, unknown>,
  deps: CredentialStoreDependencies,
  keys: StoreKeys,
): Record<string, string> {
  let fallbackSecret: string | undefined;
  const decrypted: Record<string, string> = {};

  // An entry that its key does not open is skipped, rather than exposing ciphertext as plaintext.
  const keep = (entryKey: string, open: () => string): void => {
    try {
      decrypted[entryKey] = open();
    } catch {}
  };

  for (const [entryKey, rawValue] of Object.entries(record)) {
    if (typeof rawValue !== "string") {
      continue;
    }

    if (rawValue.startsWith(V2_OS_PREFIX)) {
      const osKey = keys.os(v2Fingerprint(rawValue, V2_OS_PREFIX));
      if (osKey) {
        keep(entryKey, () => decryptV2OsValue(rawValue, osKey));
      }
      continue;
    }

    if (rawValue.startsWith(V2_ENV_PREFIX)) {
      const envKey = keys.env(v2Fingerprint(rawValue, V2_ENV_PREFIX));
      if (envKey) {
        keep(entryKey, () => decryptV2EnvValue(rawValue, envKey));
      }
      continue;
    }

    if (rawValue.startsWith(V1_PREFIX)) {
      const secret = (fallbackSecret ??= deps.resolveFallbackSecret());
      keep(entryKey, () => decryptV1Value(rawValue, secret));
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

/** The decrypted credentials, after the OS keyring answered for every key the file names. */
export async function readCredentialStore(
  filePath: string,
  deps: CredentialStoreDependencies,
): Promise<Record<string, string>> {
  const record = readCredentialRecord(filePath, deps);
  if (record === null) {
    return {};
  }

  const osKeys = new Map<string, Buffer | null>();
  for (const rawValue of Object.values(record)) {
    if (typeof rawValue !== "string" || !rawValue.startsWith(V2_OS_PREFIX)) {
      continue;
    }
    const fingerprint = v2Fingerprint(rawValue, V2_OS_PREFIX);
    if (fingerprint !== undefined && !osKeys.has(fingerprint)) {
      osKeys.set(fingerprint, await keyForFingerprint(filePath, deps, fingerprint));
    }
  }

  return decryptCredentialRecord(record, deps, {
    os: (fingerprint) => (fingerprint === undefined ? null : (osKeys.get(fingerprint) ?? null)),
    env: (fingerprint) => managedKeyForFile(filePath, deps, fingerprint),
  });
}

/**
 * The decrypted credentials, read with a key that an earlier load settled on. It never waits on the
 * OS keyring, and leaves enc:v2:os entries out when no key was loaded.
 */
export function readCredentialStoreWithOsKey(
  filePath: string,
  deps: CredentialStoreDependencies,
  osKey: Buffer | null,
): Record<string, string> {
  const record = readCredentialRecord(filePath, deps);
  return record === null
    ? {}
    : decryptCredentialRecord(record, deps, {
        os: () => osKey,
        env: (fingerprint) => managedKeyForFile(filePath, deps, fingerprint),
      });
}
