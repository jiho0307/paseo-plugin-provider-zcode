import { execFile, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, platform, userInfo } from "node:os";
import path from "node:path";
import type { ZCodeInstallation } from "../install";
import {
  isEnoent,
  localSecretFile,
  resolveManagedSecret,
  type PrivateSecretFile,
} from "./credential-secret";
import type { CredentialStoreDependencies } from "./credential-store";

const KEYRING_SERVICE = "ZCode Credential Encryption";
const KEYRING_PASSWORD_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
// ZCode writes another content into this file whenever it resets a credentials directory.
const RECOVERY_GENERATION_SUFFIX = ".recovery-generation";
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

const SECURITY_TOOL = "/usr/bin/security";
// Reading the keychain may wait for a person to answer its prompt.
const KEYCHAIN_TIMEOUT_MS = 60_000;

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
  | {
      readonly kind: "loading";
      readonly startedAt: number;
      readonly promise: Promise<Buffer | null>;
    };

/** What the process heard from the OS keyring, by absolute credentials file. */
export interface OsKeyMemory {
  readonly keys: Map<string, RememberedKey>;
}

// Reading the OS keyring can wait for a person, and a catalog is read without waiting, so every
// reader in the process shares what one of them learned.
const processOsKeyMemory: OsKeyMemory = { keys: new Map() };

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

interface KeyringEntry {
  getPassword(): Promise<string | null>;
}

interface KeyringEntryOptions {
  linux?: { store?: "secret-service" };
}

export interface KeyringModule {
  AsyncEntry: new (
    service: string,
    username: string,
    options?: KeyringEntryOptions,
  ) => KeyringEntry;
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
  /** The time in milliseconds. */
  now(): number;
  /** Runs `callback` once after `ms`. The returned function keeps it from running. */
  setTimer(callback: () => void, ms: number): () => void;
  warn(message: string): void;
}

export function keyringBindingPath(
  platformName: NodeJS.Platform,
  arch: string,
  unpackedNodeModulesDir: string,
): string | undefined {
  const suffix = KEYRING_BINDING_SUFFIXES[`${platformName}-${arch}`];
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
  now: () => Date.now(),
  setTimer(callback, ms) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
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
      // Under the hardened runtime of Paseo Desktop, a process without the entitlement for the
      // native modules of other teams cannot load the binding, so the key comes from the keychain
      // tool of the system instead.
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
    memory.keys.set(id, { kind: "loading", startedAt: sources.now(), promise: asked });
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

  // The budget belongs to the load, not to the one waiting on it: the catalogue key of Paseo and
  // the preparation of a connection wait on the same load, and a prompt to a person costs them
  // the time once.
  function waitForOsKey(filePath: string, budgetMs: number): Promise<Buffer | null | undefined> {
    const id = path.resolve(filePath);
    const remembered = memory.keys.get(id);
    // Read before the load starts below, which is a load that begins now.
    const startedAt = remembered?.kind === "loading" ? remembered.startedAt : sources.now();
    const load = loadKey(filePath);
    return new Promise((resolve) => {
      const cancel = sources.setTimer(
        () => resolve(undefined),
        Math.max(0, startedAt + budgetMs - sources.now()),
      );
      void load.then((key) => {
        cancel();
        resolve(key);
      });
    });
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
    waitForOsKey(filePath, budgetMs) {
      return waitForOsKey(filePath, budgetMs);
    },
    resolvedOsKey(filePath) {
      return keyOfCurrentGeneration(path.resolve(filePath));
    },
    resolveManagedSecret(filePath) {
      return resolveManagedSecret(filePath, env, sources.readSecretFile, sources.platform);
    },
    resolveFallbackSecret() {
      return defaultFallbackSecret();
    },
  };
}
