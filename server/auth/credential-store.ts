import { createDecipheriv, createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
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
const V2_FINGERPRINT_PATTERN = /^[a-f0-9]{24}$/u;
const KEYRING_SERVICE = "ZCode Credential Encryption";
const KEYRING_PASSWORD_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
// ZCode writes another content into this file whenever it resets a credentials directory.
const RECOVERY_GENERATION_SUFFIX = ".recovery-generation";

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
  /** The secret ZCode derives from the platform, the home directory, and the user. */
  resolveFallbackSecret(): string;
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
  /**
   * The recovery generation of a credentials directory, which is "" while ZCode never reset it, or
   * undefined when the file that holds it cannot be read.
   */
  recoveryGeneration(filePath: string): string | undefined;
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
    resolveFallbackSecret() {
      return defaultFallbackSecret(env);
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

export function decryptV2OsValue(value: string, key: Buffer): string {
  return decryptV2Sealed(value, "os", key);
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

/** The keys ZCode offers the entries of a credentials file. */
interface StoreKeys {
  /** The key of the OS keyring. */
  os(fingerprint: string | undefined): Buffer | null;
  /** The keys ZCode tries for a value of its first format, in its order. */
  legacy(): readonly Buffer[];
}

function storeKeys(deps: CredentialStoreDependencies, os: StoreKeys["os"]): StoreKeys {
  return {
    os,
    legacy: () => [createHash("sha256").update(deps.resolveFallbackSecret()).digest()],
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

  return decryptCredentialRecord(
    record,
    storeKeys(deps, (fingerprint) =>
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
        storeKeys(deps, () => osKey),
      );
}
