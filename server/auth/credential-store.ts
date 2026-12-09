import path from "node:path";
import { z } from "zod";
import { zcodeDataBaseDir } from "../data-base-dir";
import {
  decryptV1Value,
  decryptV2EnvValue,
  decryptV2OsValue,
  keyFingerprint,
  keyOfSecret,
  legacyKeys,
  V1_PREFIX,
  V2_ENV_PREFIX,
  V2_OS_PREFIX,
  v2Fingerprint,
} from "./credential-crypto";
import {
  isEnoent,
  MANAGED_SECRET_KEYS,
  type ManagedSecretResolution,
  type RefusedDirectory,
} from "./credential-secret";

// The file whose content binds a directory to the key of the OS keyring.
const CREDENTIAL_SOURCE_FILE = "credential-source";
const OS_SOURCE_MARKER = "os\n";

const rawCredentialsFileSchema = z.record(z.string(), z.unknown());

// Reading the OS keyring may wait for a person. Each load of a key is waited on this long from
// when it began, by the catalogue key of Paseo and by the preparation of a connection together.
export const OS_KEY_BUDGET_MS = 15_000;

export interface CredentialStoreDependencies {
  readFile(filePath: string): string;
  /**
   * The key ZCode Desktop keeps in the OS keyring for `filePath`, or null when the keyring holds
   * none or cannot be read. Reading the OS keyring can wait for a person to answer a prompt.
   */
  loadOsKey(filePath: string): Promise<Buffer | null>;
  /** Reads the key again, past the outcome that an earlier load settled on. */
  reloadOsKey(filePath: string): Promise<Buffer | null>;
  /**
   * The key, or null, once the keyring answers the load under way or starting now, and undefined
   * when it did not answer within `budgetMs` of when that load began. The budget of a load is
   * spent once, whoever waits on it.
   */
  waitForOsKey(filePath: string, budgetMs: number): Promise<Buffer | null | undefined>;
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

/** The variables of a launch that say which credentials are read, and how they are sealed. */
export const CREDENTIAL_ENV_KEYS: readonly string[] = [
  "ZCODE_CREDENTIALS_FILE",
  "ZCODE_DATA_BASE_DIR",
  ...MANAGED_SECRET_KEYS,
];

/** The launch assigns a credentials file that ZCode refuses to resolve against a directory. */
export class RelativeCredentialsFileError extends Error {
  constructor() {
    super("ZCODE_CREDENTIALS_FILE must be an absolute file path");
    this.name = "RelativeCredentialsFileError";
  }
}

/** The credentials file that the process of ZCode reads and writes under `env`. */
export function defaultCredentialsFilePath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  // ZCode takes an assigned file as named, and fails its start on one that is not absolute.
  const assigned = env.ZCODE_CREDENTIALS_FILE?.trim();
  if (assigned) {
    if (!path.isAbsolute(assigned)) throw new RelativeCredentialsFileError();
    return assigned;
  }
  return path.join(zcodeDataBaseDir(env), ".zcode", "v2", "credentials.json");
}

function failureOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Where ZCode takes the key of a credentials file: from its managed secret, along with that
 * secret for values of its first format, or from the OS keyring. A directory bound to the keyring
 * takes no key from anywhere else before that of the keyring. A directory it refuses is named by the
 * reason it answers an unavailable store there.
 */
export type KeySource =
  | { readonly source: "env"; readonly key: Buffer; readonly secret: string }
  | {
      readonly source: "os";
      readonly bound: boolean;
      /** Whether its marker binds the directory, which ZCode asks of a new value the key seals. */
      readonly pinned: boolean;
    }
  | RefusedDirectory;

function keyFromSecret(secret: string): KeySource {
  return { source: "env", key: keyOfSecret(secret), secret };
}

/** What the directory of a credentials file says about its key, from its marker and its values. */
type Binding =
  | { readonly os: boolean; readonly pinned: boolean; readonly values: string }
  | RefusedDirectory;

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

/** The parsed credentials file, or null when there is none that can be read as one. */
export function readCredentialRecord(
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
  return { os: marker !== null || values.includes(V2_OS_PREFIX), pinned: marker !== null, values };
}

/**
 * The key ZCode takes for a credentials file, in the order of its own choice. It decides the
 * secret the launch names before it looks at the directory. Then the directory is bound to the
 * key of the OS keyring by its marker or by a value that key sealed, and only a directory that is
 * bound to none takes the key of the private file ZCode found on its own. Each state ZCode
 * refuses on the way is returned by name, because it answers an unavailable store for the whole
 * directory there and seals with no key of another source.
 */
export function resolveKeySource(filePath: string, deps: CredentialStoreDependencies): KeySource {
  const managed = deps.resolveManagedSecret(filePath);
  if (managed?.configured) {
    return "refused" in managed ? managed : keyFromSecret(managed.secret);
  }
  const binding = readBinding(filePath, deps);
  if ("refused" in binding) {
    return binding;
  }
  if (binding.os) {
    return { source: "os", bound: true, pinned: binding.pinned };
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
  return { source: "os", bound: false, pinned: false };
}

export async function keyForFingerprint(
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

/**
 * The values of a credentials file that ZCode asks the keyring for. ZCode asks only for a directory
 * that is bound to its key, and only for the values that key sealed.
 */
function valuesSealedByOsKey(record: Record<string, unknown>, source: KeySource): string[] {
  if ("refused" in source || source.source !== "os") {
    return [];
  }
  return Object.values(record).filter(
    (value): value is string => typeof value === "string" && value.startsWith(V2_OS_PREFIX),
  );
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

  const osKeys = new Map<string, Buffer | null>();
  for (const rawValue of valuesSealedByOsKey(record, source)) {
    const fingerprint = v2Fingerprint(rawValue, V2_OS_PREFIX);
    if (fingerprint !== undefined && !osKeys.has(fingerprint)) {
      osKeys.set(fingerprint, await keyForFingerprint(filePath, deps, fingerprint));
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
 * The key of the OS keyring for a credentials file, or null, once the keyring answers the load
 * under way or starting now, and undefined when it did not answer within `budgetMs` of when that
 * load began. A directory ZCode asks no key for answers null at once.
 */
export async function waitForStoreOsKey(
  filePath: string,
  deps: CredentialStoreDependencies,
  budgetMs: number,
): Promise<Buffer | null | undefined> {
  const record = readCredentialRecord(filePath, deps);
  if (
    record === null ||
    valuesSealedByOsKey(record, resolveKeySource(filePath, deps)).length === 0
  ) {
    return null;
  }
  return deps.waitForOsKey(filePath, budgetMs);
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
