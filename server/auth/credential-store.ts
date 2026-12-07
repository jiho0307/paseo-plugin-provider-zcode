import { execFile, type ExecFileException } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, statSync, type Stats } from "node:fs";
import { createRequire } from "node:module";
import { homedir, platform, userInfo } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ZCodeInstallation } from "../install";

const CIPHER_ALGORITHM = "aes-256-gcm";
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/u;
const V1_PREFIX = "enc:v1:";
const V2_PREFIX = "enc:v2:";
const V2_OS_PREFIX = "enc:v2:os:";
const V2_ENV_PREFIX = "enc:v2:env:";
const V2_FINGERPRINT_PATTERN = /^[a-f0-9]{24}$/u;
const KEYRING_SERVICE = "ZCode Credential Encryption";
const KEYRING_PASSWORD_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
// The file in which ZCode keeps the secret of a directory that has no key in the OS keyring.
const CREDENTIAL_SECRET_FILE = "credential-secret";
// The file whose content binds a directory to the key of the OS keyring.
const CREDENTIAL_SOURCE_FILE = "credential-source";
const OS_SOURCE_MARKER = "os\n";
// ZCode writes another content into this file whenever it resets a credentials directory.
const RECOVERY_GENERATION_SUFFIX = ".recovery-generation";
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
   * The secret ZCode manages for `filePath`, which seals enc:v2:env values, null when there is
   * none, or the reason ZCode refuses it. It is the one the launch names, or else the one of the
   * private file next to the file.
   */
  resolveManagedSecret(filePath: string): ManagedSecretResolution;
  /** The secret ZCode derives from the platform, the home directory, and the user. */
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

/** Why ZCode takes no key at all for a credentials directory, and answers an unavailable store. */
interface RefusedDirectory {
  readonly refused: string;
}

/** The managed secret ZCode takes no key from at all, and answers an unavailable store for. */
export interface ManagedSecretRefusal extends RefusedDirectory {
  /**
   * Whether the launch named the secret. ZCode decides what it refuses there before it looks at
   * the directory, and asks for a private file it found on its own only while the directory is
   * bound to no key of the OS keyring.
   */
  readonly configured: boolean;
}

export type ManagedSecretResolution = ManagedSecret | ManagedSecretRefusal | null;

/** What a file that may hold a managed secret looks like. */
export interface PrivateSecretFile {
  readonly isFile: boolean;
  readonly mode: number;
  readonly content: string;
}

type RememberedKey =
  | {
      readonly kind: "key";
      readonly key: Buffer;
      /** The recovery generation of the directory the key was read in, undefined when unknown. */
      readonly generation: string | undefined;
    }
  | {
      readonly kind: "no key";
      readonly fileState: string | undefined;
      readonly generation: string | undefined;
    }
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

/** The secret ZCode derives from the platform, the home directory, and the user. */
export function defaultFallbackSecret(): string {
  let username = "unknown";
  try {
    username = userInfo().username;
  } catch {
    // Sandboxed runtimes may not expose passwd entries.
  }
  return `zcode-credential-fallback:${platform()}:${homedir()}:${username}`;
}

/**
 * The keys ZCode tries for a value of its first format, in its order: the managed secret as it
 * is, that secret without the whitespace around it, and the derived secret, which sealed values
 * from before a secret was configured.
 */
function legacyKeys(secret: string | undefined, derived: string): Buffer[] {
  return [...new Set([secret || derived, secret?.trim() || derived, derived])].map((candidate) =>
    createHash("sha256").update(candidate).digest(),
  );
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
  /**
   * The recovery generation of a credentials directory, which is "" while ZCode never reset it, or
   * undefined when the file that holds it cannot be read.
   */
  recoveryGeneration(filePath: string): string | undefined;
  /**
   * Reads a file that may hold ZCode's managed secret, or null when there is none. It throws when
   * the file cannot be looked at or read, because ZCode refuses the store for that.
   */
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

function localRecoveryGeneration(filePath: string): string | undefined {
  try {
    return readFileSync(`${filePath}${RECOVERY_GENERATION_SUFFIX}`, "utf8");
  } catch (error) {
    // ZCode takes a directory it never reset from an absent file, and fails one it cannot read.
    return isEnoent(error) ? "" : undefined;
  }
}

function localSecretFile(filePath: string): PrivateSecretFile | null {
  let stats: Stats;
  try {
    stats = statSync(filePath);
  } catch (error) {
    // ZCode takes no secret from a file that is absent, and refuses one it cannot look at.
    if (isEnoent(error)) {
      return null;
    }
    throw error;
  }
  // ZCode asks for a regular file before it reads anything, so nothing else is read here.
  if (!stats.isFile()) {
    return { isFile: false, mode: stats.mode, content: "" };
  }
  return { isFile: true, mode: stats.mode, content: readFileSync(filePath, "utf8") };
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

/** A failure of the tool that reads the macOS keychain, which neither answered nor held no item. */
export class KeychainToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeychainToolError";
  }
}

/** What an answer of the keychain tool comes to. */
export type KeychainToolOutcome =
  | { readonly password: string }
  | { readonly item: false }
  | { readonly failure: KeychainToolError };

/** Reads the answer the keychain tool gave for a generic password. */
export function keychainToolOutcome(
  error: ExecFileException | null,
  stdout: string,
  stderr: string,
): KeychainToolOutcome {
  if (error === null) {
    return { password: stdout.trim() };
  }
  // The tool exits with 44 when the keychain holds no such item.
  if (error.code === 44) {
    return { item: false };
  }
  if (error.killed) {
    return {
      failure: new KeychainToolError(
        `The macOS keychain did not answer within ${KEYCHAIN_TIMEOUT_MS / 1000} seconds`,
      ),
    };
  }
  return {
    failure: new KeychainToolError(
      stderr.trim() || `The macOS keychain tool exited with status ${error.code}`,
    ),
  };
}

/** The password of a generic keychain item, or null when the keychain holds no such item. */
export function readMacKeychain(service: string, account: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(
      SECURITY_TOOL,
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      { timeout: KEYCHAIN_TIMEOUT_MS },
      (error, stdout, stderr) => {
        const outcome = keychainToolOutcome(error, stdout, stderr);
        if ("password" in outcome) {
          resolve(outcome.password);
        } else if ("failure" in outcome) {
          reject(outcome.failure);
        } else {
          resolve(null);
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
  recoveryGeneration: localRecoveryGeneration,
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
 * prompt, so it is asynchronous, and a key that was read is remembered until ZCode resets its
 * directory. A keyring that refused is not asked again by the connection that asked, as ZCode keeps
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
  const reloadedFor = new Map<
    string,
    {
      readonly fileState: string | undefined;
      readonly generation: string | undefined;
      readonly promise: Promise<Buffer | null>;
    }
  >();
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

  // ZCode keeps a key for the recovery generation of the directory it was read in. Another of its
  // processes advances that generation when it resets the directory, and makes a new key then, so a
  // value sealed with the key read before that opens for nobody afterwards.
  function keyOfCurrentGeneration(id: string): Buffer | undefined {
    const remembered = memory.keys.get(id);
    return remembered?.kind === "key" && remembered.generation === sources.recoveryGeneration(id)
      ? remembered.key
      : undefined;
  }

  // One read of the keyring serves every reader in the process that needs the same key.
  function askKeyring(id: string): Promise<Buffer | null> {
    const previous = memory.keys.get(id);
    // Taken before the keyring is asked, so that a file written while a prompt is open asks again.
    const fileState = sources.fileState(id);
    const generation = sources.recoveryGeneration(id);
    const account = createHash("sha256").update(id).digest("hex");
    const asked = resolveReader()(account).then(
      (password) => {
        // All waiters must cross the generation check, including those that joined after a reset.
        if (generation !== sources.recoveryGeneration(id)) return askKeyring(id);
        const key = keyFromPassword(password);
        memory.keys.set(
          id,
          key ? { kind: "key", key, generation } : { kind: "no key", fileState, generation },
        );
        return key;
      },
      (error: unknown) => {
        if (generation !== sources.recoveryGeneration(id)) return askKeyring(id);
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

  // Every read goes through here, so no read starts while another one is loading the same key and
  // the read that settles is always the one that memory holds as loading.
  function joinOrAskKeyring(id: string): Promise<Buffer | null> {
    const remembered = memory.keys.get(id);
    return remembered?.kind === "loading" ? remembered.promise : askKeyring(id);
  }

  // `ask` runs only for the read that loads. A promise made before that and left aside would
  // reject with nobody to handle it, which ends the plugin process and every session in it.
  function track(
    id: string,
    ask: () => Promise<Buffer | null>,
    rememberRefusal: boolean,
  ): Promise<Buffer | null> {
    let load = loads.get(id);
    if (load === undefined) {
      load = ask().then(undefined, (error: unknown) => {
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
    const current = keyOfCurrentGeneration(id);
    if (current !== undefined) {
      return Promise.resolve(current);
    }
    // ZCode Desktop writes the file when an account signs in, so an unchanged file keeps the answer.
    const remembered = memory.keys.get(id);
    if (
      remembered?.kind === "no key" &&
      remembered.fileState === sources.fileState(id) &&
      remembered.generation === sources.recoveryGeneration(id)
    ) {
      return Promise.resolve(null);
    }
    if (refused.has(id)) {
      return Promise.resolve(null);
    }
    return track(id, () => joinOrAskKeyring(id), true);
  }

  function reloadKey(filePath: string): Promise<Buffer | null> {
    const id = path.resolve(filePath);
    const fileState = sources.fileState(id);
    const generation = sources.recoveryGeneration(id);
    // Each read may be a prompt, so a value the keyring cannot open asks once per file state and
    // recovery generation. A file without a state, such as one that does not exist, counts as a
    // state of its own. Remembering the reload promise shares one read across concurrent callers
    // and keeps a failed reload returning null for that state instead of handing back the stale
    // key still in memory.
    const prior = reloadedFor.get(id);
    if (prior !== undefined && prior.fileState === fileState && prior.generation === generation) {
      return prior.promise;
    }
    const pending = loads.get(id);
    // A refusal to read again leaves the key that was read before in use.
    const promise =
      pending === undefined
        ? track(id, () => joinOrAskKeyring(id), false)
        : pending.then(() => track(id, () => joinOrAskKeyring(id), false));
    reloadedFor.set(id, { fileState, generation, promise });
    return promise;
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
      return keyOfCurrentGeneration(path.resolve(filePath));
    },
    resolveManagedSecret(filePath) {
      const named = env.ZCODE_CREDENTIAL_SECRET;
      const namedFile = env.ZCODE_CREDENTIAL_SECRET_FILE;
      // ZCode refuses a launch that names the secret both ways.
      if (named && namedFile) {
        return {
          refused:
            "ZCODE_CREDENTIAL_SECRET and ZCODE_CREDENTIAL_SECRET_FILE name the secret both ways",
          configured: true,
        };
      }
      if (named) {
        return { secret: named, configured: true };
      }
      const secretPath =
        namedFile || path.join(path.dirname(path.resolve(filePath)), CREDENTIAL_SECRET_FILE);
      let file: PrivateSecretFile | null;
      try {
        file = sources.readSecretFile(secretPath);
      } catch (error) {
        // ZCode refuses a file it cannot look at, and takes none from one that is absent.
        return {
          refused: `The managed secret of ZCode cannot be read: ${failureOf(error)}`,
          configured: Boolean(namedFile),
        };
      }
      const secret = secretFromFile(file, Boolean(namedFile), sources.platform);
      if (secret !== null) {
        return { secret, configured: Boolean(namedFile) };
      }
      // ZCode refuses the rest. A file the launch named has to hold the secret, and one it found
      // on its own has to be a private regular file of the size it asks.
      if (namedFile) {
        return {
          refused: "The file ZCODE_CREDENTIAL_SECRET_FILE names holds no managed secret",
          configured: true,
        };
      }
      return file === null
        ? null
        : {
            refused:
              "The file credential-secret next to the credentials file is no secret ZCode takes",
            configured: false,
          };
    },
    resolveFallbackSecret() {
      return defaultFallbackSecret();
    },
  };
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

/** The 24-character hex fingerprint ZCode derives for an OS keyring or managed-secret key. */
export function keyFingerprint(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

/** The key ZCode makes of its managed secret. */
function keyOfSecret(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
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

// ZCode's contract keeps the two failures apart: an unavailable store and a missing key must not
// count as an invalid login. This cipher answers in the place of ZCode's host, whose OAuth
// recovery deletes a stored login on a failed decrypt and never on an unavailable store.
// See docs/decisions/0013-serve-the-credential-cipher-that-app-server-delegates-to-its-host.md.
const storageUnavailable: CredentialCipherResult = {
  ok: false,
  error: {
    code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
    message:
      "System credential storage is unavailable. Unlock the OS credential store and restart the application or CLI to retry.",
  },
};
// ZCode also names a failed decrypt by the prefix of this message, wherever the code got lost.
// The prefix ends in a full-width colon, and another one would not be recognized.
const decryptFailed: CredentialCipherResult = {
  ok: false,
  error: {
    code: "ZCODE_CREDENTIAL_DECRYPT_FAILED",
    message: "凭据解密失败：Invalid encrypted credential",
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
 * Where ZCode takes the key of a credentials file: from its managed secret, along with that
 * secret for values of its first format, or from the OS keyring. A directory bound to the keyring
 * takes no key from anywhere else before that of the keyring. A directory it refuses is named by the
 * reason it answers an unavailable store there.
 */
type KeySource =
  | { readonly source: "env"; readonly key: Buffer; readonly secret: string }
  | { readonly source: "os"; readonly bound: boolean }
  | RefusedDirectory;

function keyFromSecret(secret: string): KeySource {
  return { source: "env", key: keyOfSecret(secret), secret };
}

/** What the directory of a credentials file says about its key, from its marker and its values. */
type Binding = { readonly os: boolean; readonly values: string } | RefusedDirectory;

/** The text of the credentials file, null when there is none. A file that cannot be read throws. */
function readCredentialText(filePath: string, deps: CredentialStoreDependencies): string | null {
  try {
    return deps.readFile(filePath);
  } catch (error) {
    if (isEnoent(error)) {
      return null;
    }
    throw error;
  }
}

function readBinding(filePath: string, deps: CredentialStoreDependencies): Binding {
  const markerPath = path.join(path.dirname(path.resolve(filePath)), CREDENTIAL_SOURCE_FILE);
  let marker: string | null;
  try {
    marker = deps.readFile(markerPath);
  } catch (error) {
    // ZCode refuses a marker it cannot read, and takes no marker from one that is absent.
    if (!isEnoent(error)) {
      return {
        refused: `The file ${CREDENTIAL_SOURCE_FILE} next to the credentials file cannot be read: ${failureOf(error)}`,
      };
    }
    marker = null;
  }
  if (marker !== null && marker !== OS_SOURCE_MARKER) {
    return {
      refused: `The file ${CREDENTIAL_SOURCE_FILE} next to the credentials file names a source other than the OS keyring`,
    };
  }
  let values: string;
  try {
    values = readCredentialText(filePath, deps) ?? "";
  } catch (error) {
    return { refused: `The credentials file cannot be read: ${failureOf(error)}` };
  }
  return { os: marker !== null || values.includes(V2_OS_PREFIX), values };
}

/**
 * The key ZCode takes for a credentials file, in the order of its own choice. It decides the
 * secret the launch names before it looks at the directory. Then the directory is bound to the
 * key of the OS keyring by its marker or by a value that key sealed, and only a directory that is
 * bound to none takes the key of the private file ZCode found on its own. Each state ZCode
 * refuses on the way is returned by name, because it answers an unavailable store for the whole
 * directory there and seals with no key of another source.
 */
function resolveKeySource(filePath: string, deps: CredentialStoreDependencies): KeySource {
  const managed = deps.resolveManagedSecret(filePath);
  if (managed?.configured) {
    return "refused" in managed ? managed : keyFromSecret(managed.secret);
  }
  const binding = readBinding(filePath, deps);
  if ("refused" in binding) {
    return binding;
  }
  if (binding.os) {
    return { source: "os", bound: true };
  }
  if (managed) {
    return "refused" in managed ? managed : keyFromSecret(managed.secret);
  }
  // ZCode writes no value of another source beside values that a managed secret sealed.
  if (binding.values.includes(V2_ENV_PREFIX)) {
    return {
      refused:
        "The credentials file holds values that a managed secret sealed, and ZCode finds none",
    };
  }
  return { source: "os", bound: false };
}

/** The source and the fingerprint that a well-formed enc:v2 value names. */
interface SealedHeader {
  readonly source: "os" | "env";
  readonly fingerprint: string;
}

function sealedHeader(value: string): SealedHeader | undefined {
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

/**
 * The cipher that app-server delegates to its host, bound to one credentials file. It takes the
 * key ZCode would take, from the OS keyring or from the managed secret, and creates no key, so a
 * first sign-in stays a job for ZCode Desktop. `warn` hears why ZCode would answer an unavailable
 * store the first time that the cipher has to.
 */
export function createCredentialCipher(
  filePath: string,
  deps: CredentialStoreDependencies,
  warn?: (message: string) => void,
): CredentialCipher {
  let warned = false;

  function unavailableFor(reason: string): CredentialCipherResult {
    if (warn && !warned) {
      warned = true;
      warn(`ZCode answers an unavailable store, so this cipher does: ${reason}`);
    }
    return storageUnavailable;
  }

  async function openV2(value: string, header: SealedHeader): Promise<CredentialCipherResult> {
    const source = resolveKeySource(filePath, deps);
    if ("refused" in source) {
      return unavailableFor(source.refused);
    }
    // ZCode takes one key for a credentials file, and refuses a value that names another source.
    if (header.source !== source.source) {
      return storageUnavailable;
    }
    if (source.source === "env") {
      return header.fingerprint === keyFingerprint(source.key)
        ? opened(() => decryptV2EnvValue(value, source.key))
        : storageUnavailable;
    }
    const current = await keyForFingerprint(filePath, deps, header.fingerprint);
    if (!current || keyFingerprint(current) !== header.fingerprint) {
      return storageUnavailable;
    }
    return opened(() => decryptV2OsValue(value, current));
  }

  /**
   * The key of the keyring to seal with. ZCode Desktop makes a new key when it resets a store, and a
   * value sealed with the key that was read before that opens for nobody once the keyring no longer
   * holds it. So the key is read again when a value of the file names another.
   */
  async function keyForSealing(
    filePath: string,
    deps: CredentialStoreDependencies,
  ): Promise<Buffer | null> {
    const key = await deps.loadOsKey(filePath);
    if (!key) return null;
    for (const rawValue of Object.values(readCredentialRecord(filePath, deps) ?? {})) {
      if (typeof rawValue !== "string" || !rawValue.startsWith(V2_OS_PREFIX)) continue;
      const fingerprint = v2Fingerprint(rawValue, V2_OS_PREFIX);
      if (fingerprint !== undefined && fingerprint !== keyFingerprint(key)) {
        return deps.reloadOsKey(filePath);
      }
    }
    return key;
  }

  async function open(value: string): Promise<CredentialCipherResult> {
    if (value.startsWith(V2_PREFIX)) {
      const header = sealedHeader(value);
      return header ? openV2(value, header) : decryptFailed;
    }
    if (value.startsWith("enc:") && !value.startsWith(V1_PREFIX)) return decryptFailed;
    // ZCode takes its key before it opens a value of its first format as well, and takes the
    // secret of that key there only where the keyring keeps none for the directory.
    const source = resolveKeySource(filePath, deps);
    if ("refused" in source) {
      return unavailableFor(source.refused);
    }
    // A directory bound to the keyring has no key at all for ZCode when the keyring holds none,
    // which answers an unavailable store there. ZCode makes a key for a directory bound to none,
    // which stays a job for ZCode Desktop, and needs none to open such a value.
    if (source.source === "os" && source.bound && !(await deps.loadOsKey(filePath))) {
      return storageUnavailable;
    }
    const keys = legacyKeys(
      source.source === "env" ? source.secret : undefined,
      deps.resolveFallbackSecret(),
    );
    try {
      return { ok: true, value: decryptV1Value(value, keys) };
    } catch {
      return decryptFailed;
    }
  }

  return {
    async run(operation, value) {
      if (operation === "decrypt") return open(value);
      const source = resolveKeySource(filePath, deps);
      if ("refused" in source) {
        return unavailableFor(source.refused);
      }
      if (source.source === "env") {
        return { ok: true, value: encryptV2Sealed(value, "env", source.key) };
      }
      // The cipher creates no key, so a directory that holds none stays a job for ZCode Desktop.
      const osKey = await keyForSealing(filePath, deps);
      return osKey ? { ok: true, value: encryptV2Sealed(value, "os", osKey) } : storageUnavailable;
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
  const rawText = readCredentialText(filePath, deps);
  if (rawText === null) {
    return null;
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

/** The keys ZCode offers the entries of a credentials file, which are those of the one key it takes. */
interface StoreKeys {
  /** The key of the OS keyring. */
  os(fingerprint: string | undefined): Buffer | null;
  /** The key ZCode made of its managed secret. */
  env(fingerprint: string | undefined): Buffer | null;
  /** The keys ZCode tries for a value of its first format, in its order. */
  legacy(): readonly Buffer[];
}

/**
 * The one key ZCode takes for a credentials file, offered beside `os` for the values the keyring
 * key sealed. A directory ZCode refuses opens no sealed entry, as none opens in ZCode there.
 */
function storeKeys(
  source: KeySource,
  deps: CredentialStoreDependencies,
  os: StoreKeys["os"],
): StoreKeys {
  if ("refused" in source) {
    return { os: () => null, env: () => null, legacy: () => [] };
  }
  if (source.source === "os") {
    // Where the keyring keeps the key, ZCode seals a value of its first format with the secret it
    // derives from the platform, the home directory, and the user alone.
    return {
      os,
      env: () => null,
      legacy: () => legacyKeys(undefined, deps.resolveFallbackSecret()),
    };
  }
  const { key } = source;
  return {
    os: () => null,
    env: (fingerprint) => (fingerprint === keyFingerprint(key) ? key : null),
    legacy: () => legacyKeys(source.secret, deps.resolveFallbackSecret()),
  };
}

function decryptCredentialRecord(
  record: Record<string, unknown>,
  keys: StoreKeys,
): Record<string, string> {
  let legacy: readonly Buffer[] | undefined;
  const decrypted: Record<string, string> = {};

  // An entry that its key does not open is skipped, rather than exposing ciphertext as plaintext.
  function keep(entryKey: string, open: () => string): void {
    try {
      decrypted[entryKey] = open();
    } catch {}
  }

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
      keep(entryKey, () => decryptV1Value(rawValue, (legacy ??= keys.legacy())));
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
  const source = resolveKeySource(filePath, deps);

  // ZCode asks the keyring only for a directory that is bound to its key.
  const osKeys = new Map<string, Buffer | null>();
  if (!("refused" in source) && source.source === "os") {
    for (const rawValue of Object.values(record)) {
      if (typeof rawValue !== "string" || !rawValue.startsWith(V2_OS_PREFIX)) {
        continue;
      }
      const fingerprint = v2Fingerprint(rawValue, V2_OS_PREFIX);
      if (fingerprint !== undefined && !osKeys.has(fingerprint)) {
        osKeys.set(fingerprint, await keyForFingerprint(filePath, deps, fingerprint));
      }
    }
  }

  return decryptCredentialRecord(
    record,
    storeKeys(source, deps, (fingerprint) =>
      fingerprint === undefined ? null : (osKeys.get(fingerprint) ?? null),
    ),
  );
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
    : decryptCredentialRecord(
        record,
        storeKeys(resolveKeySource(filePath, deps), deps, () => osKey),
      );
}
