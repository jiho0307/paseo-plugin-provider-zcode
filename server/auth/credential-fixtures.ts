import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { installationFromEntry, type ZCodeInstallation } from "../install";
import {
  createDefaultCredentialStoreDependencies,
  keyringBindingPath,
  type KeyringModule,
  type KeyringSources,
  type OsKeyMemory,
} from "./credential-keyring";
import type {
  ManagedSecret,
  ManagedSecretRefusal,
  ManagedSecretResolution,
  PrivateSecretFile,
} from "./credential-secret";
import type { CredentialStoreDependencies } from "./credential-store";

/** The key ZCode makes of its managed secret, which seals `enc:v2:env:` values. */
export function keyOfSecret(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

export function sealV2ForTest(plaintext: string, key: Buffer, source: "os" | "env"): string {
  const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v2:${source}:${fingerprint}:${iv.toString("base64url")}.${tag.toString("base64url")}.${cipherText.toString("base64url")}`;
}

/** The parts of a value that `key` seals under an IV of `ivBytes`. */
export function sealedParts(key: Buffer, ivBytes: number) {
  const iv = randomBytes(ivBytes);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update("secret-token-value", "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag(),
    text: cipherText.toString("base64url"),
  };
}

export function encryptV2OsForTest(plaintext: string, key: Buffer): string {
  return sealV2ForTest(plaintext, key, "os");
}

export function encryptV2EnvForTest(plaintext: string, secret: string): string {
  return sealV2ForTest(plaintext, keyOfSecret(secret), "env");
}

export function encryptV1ForTest(plaintext: string, secret: string): string {
  const key = createHash("sha256").update(secret).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("base64url")}.${tag.toString("base64url")}.${cipherText.toString("base64url")}`;
}

/** A promise the test settles or fails by hand. */
export function deferred<T>() {
  let settle: (value: T) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    settle = resolvePromise;
    fail = rejectPromise;
  });
  return {
    promise,
    settle: (value: T) => settle(value),
    fail: (error: Error) => fail(error),
  };
}

export function notFound(): Error {
  return Object.assign(new Error("ENOENT"), { code: "ENOENT" });
}

/** A clock that moves only when the test moves it, and the timers set on it. */
export function fakeClock() {
  let time = 0;
  const timers: { readonly at: number; readonly run: () => void }[] = [];
  return {
    timer: {
      now: () => time,
      setTimer(callback: () => void, ms: number): () => void {
        const timer = { at: time + ms, run: callback };
        timers.push(timer);
        return () => {
          const index = timers.indexOf(timer);
          if (index >= 0) timers.splice(index, 1);
        };
      },
    },
    /** Moves the clock forward, and runs the timers that fell due. */
    advance(ms: number): void {
      time += ms;
      for (const timer of timers.splice(0)) {
        if (timer.at <= time) {
          timer.run();
        } else {
          timers.push(timer);
        }
      }
    },
  };
}

/** What a load or a reload of the keyring answers, which a test may leave to a promise it settles. */
export type KeyAnswer = Buffer | null | Promise<Buffer | null>;

/** The answers of the keyring of a test, beyond the one it always gives. */
export interface KeyAnswers {
  /** What a reload answers, which is the loaded key unless a test names another. */
  reload?: () => KeyAnswer;
  /** What a load answers, for a test that needs the keyring to answer later. */
  load?: () => Promise<Buffer | null>;
}

/**
 * Dependencies whose OS keyring is one variable, recording which files they were asked about and
 * how often it was asked to read a key again.
 */
export function storeDependencies(osKey: Buffer | null, answers: KeyAnswers = {}) {
  const asked = { loaded: [] as string[], reloaded: 0 };
  const deps: CredentialStoreDependencies = {
    readFile() {
      throw notFound();
    },
    async loadOsKey(filePath) {
      asked.loaded.push(filePath);
      return answers.load ? answers.load() : osKey;
    },
    async reloadOsKey(filePath) {
      asked.loaded.push(filePath);
      asked.reloaded += 1;
      return answers.reload ? answers.reload() : osKey;
    },
    waitForOsKey(filePath) {
      return deps.loadOsKey(filePath);
    },
    resolvedOsKey: () => undefined,
    resolveManagedSecret: () => null,
    resolveFallbackSecret: () => "test-secret",
  };
  return { deps, asked };
}

/** The same dependencies with ZCode's managed secret resolved the way the test needs it. */
export function withManagedSecret(
  deps: CredentialStoreDependencies,
  managed: ManagedSecretResolution,
) {
  return { ...deps, resolveManagedSecret: () => managed };
}

/** The secret of a private file ZCode may have written next to a credentials file. */
export const fileSecret = "f".repeat(64);
export const discoveredSecret: ManagedSecret = { secret: fileSecret, configured: false };
/** What ZCode refuses a launch that names its secret in both ways at once. */
export const refusedBothWays: ManagedSecretRefusal = {
  refused: "ZCODE_CREDENTIAL_SECRET and ZCODE_CREDENTIAL_SECRET_FILE name the secret both ways",
  configured: true,
};
/** What ZCode refuses a private file it found on its own, which is no secret it takes. */
export const refusedDiscoveredFile: ManagedSecretRefusal = {
  refused: "The file credential-secret next to the credentials file is no secret ZCode takes",
  configured: false,
};

export const credentialsFile = resolve("/fake/home", ".zcode", "v2", "credentials.json");
/**
 * The data directory of a launch whose credentials file is `credentialsFile`. It is read off that
 * path instead of being written as `/fake/home`: on Windows a rooted path without a drive letter
 * resolves to a path with one and joins to a path without, and the plugin joins.
 */
export const fakeHome = dirname(dirname(dirname(credentialsFile)));
/** The file whose content binds a credentials directory to the key of the OS keyring. */
export const sourceFile = join(dirname(credentialsFile), "credential-source");
export const keyringKey = randomBytes(32);
export const sealedForKeyring = JSON.stringify({
  kept: encryptV2OsForTest("kept-value", keyringKey),
});
export const sealedForFile = JSON.stringify({
  kept: encryptV2EnvForTest("kept-value", fileSecret),
});

export function unreadable(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** The same dependencies, in a directory that holds the given files and no others. */
export function inDirectory(
  deps: CredentialStoreDependencies,
  files: Record<string, string | Error>,
) {
  return {
    ...deps,
    readFile(filePath: string) {
      const content = files[filePath];
      if (content === undefined) {
        throw notFound();
      }
      if (content instanceof Error) {
        throw content;
      }
      return content;
    },
  };
}

export const installation = installationFromEntry("/opt/ZCode/resources/glm/zcode.cjs", "linux");
export const packageName = "@napi-rs/keyring";

export interface FakeSourcesOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  /** Leaves ZCode Desktop unfound, so that there is no installation to load a binding from. */
  withoutInstallation?: boolean;
  /** Lets the plugin's own keyring package load as well. */
  ownPackage?: boolean;
  /** Makes loading ZCode's binding throw. */
  bindingError?: Error;
  /** The password the binding answers with. */
  password?: () => string | null;
  /** Makes constructing an entry throw, the way a store that is missing does. */
  constructError?: Error;
  /** Makes reading an entry fail. */
  readError?: Error;
  /** Replaces the read of the binding with a promise the test settles. */
  read?: () => Promise<string | null>;
  /** The password the macOS keychain tool answers with. */
  keychain?: (account: string) => Promise<string | null>;
  /** What the credentials file currently looks like to the file system. */
  fileState?: () => string | undefined;
  /** The content of the file ZCode changes whenever it resets a credentials directory. */
  recoveryGeneration?: () => string | undefined;
  /** The private file ZCode falls back to, when the machine has one. */
  secretFile?: PrivateSecretFile;
  /** Makes looking at that file fail, the way a directory nobody may search does. */
  secretFileError?: Error;
}

/** Sources whose keyring, keychain, and file state are variables, recording what they were asked. */
export function fakeSources(options: FakeSourcesOptions = {}) {
  const platform = options.platform ?? "linux";
  const arch = options.arch ?? "x64";
  const binding = options.withoutInstallation
    ? undefined
    : keyringBindingPath(platform, arch, installation.unpackedNodeModulesDir);
  const asked = {
    loaded: [] as string[],
    constructed: [] as unknown[][],
    keychain: [] as string[],
    secretFiles: [] as string[],
  };
  const warnings: string[] = [];
  const clock = fakeClock();
  const keyring: KeyringModule = {
    AsyncEntry: class {
      constructor(...args: unknown[]) {
        asked.constructed.push(args);
        if (options.constructError) throw options.constructError;
      }
      getPassword() {
        if (options.read) return options.read();
        if (options.readError) return Promise.reject(options.readError);
        return Promise.resolve(options.password ? options.password() : null);
      }
    },
  };
  const sources: KeyringSources = {
    platform,
    arch,
    load(id) {
      asked.loaded.push(id);
      if (id === packageName) {
        if (options.ownPackage) return keyring;
        throw new Error("The bundle does not carry the package");
      }
      if (binding === undefined || id !== binding) throw new Error(`Unexpected module: ${id}`);
      if (options.bindingError) throw options.bindingError;
      return keyring;
    },
    fileState: () => options.fileState?.(),
    recoveryGeneration: () => (options.recoveryGeneration ? options.recoveryGeneration() : ""),
    readSecretFile(secretPath) {
      asked.secretFiles.push(secretPath);
      if (options.secretFileError) throw options.secretFileError;
      return options.secretFile ?? null;
    },
    async readKeychain(_service, account) {
      asked.keychain.push(account);
      return options.keychain ? options.keychain(account) : null;
    },
    warn: (message) => warnings.push(message),
    ...clock.timer,
  };
  return { sources, asked, warnings, advance: clock.advance };
}

export function freshMemory(): OsKeyMemory {
  return { keys: new Map() };
}

/**
 * Dependencies on the fake sources that remember nothing from another test. `null` in place of an
 * installation stands for a machine where ZCode Desktop was not found.
 */
export function dependencies(
  fake: ReturnType<typeof fakeSources>,
  found: ZCodeInstallation | null = installation,
  env: Readonly<Record<string, string | undefined>> = {},
) {
  return createDefaultCredentialStoreDependencies(
    env,
    found ?? undefined,
    fake.sources,
    freshMemory(),
  );
}
