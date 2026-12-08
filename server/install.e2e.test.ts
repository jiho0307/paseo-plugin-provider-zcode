import { execFile } from "node:child_process";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createDefaultCredentialStoreDependencies,
  keyringBindingPath,
  readMacKeychain,
  type KeyringSources,
} from "./auth/credential-keyring";
import { fakeClock } from "./auth/credential-fixtures";
import { readCredentialStore } from "./auth/credential-store";
import { resolveBuiltinConfig } from "./builtin-config";
import {
  localZCodeInstallSources,
  searchZCodeInstallation,
  type ZCodeInstallation,
} from "./install";
import { spawnZCodeProcessChannel } from "./transport/process-channel";
import { createStdioTransport } from "./transport/stdio";

const run = promisify(execFile);

// The install-check workflow names the package it installed. A local run checks what it finds.
const expectedRoot = process.env.ZCODE_TEST_INSTALL_ROOT ?? "";
const expectedVersion = process.env.ZCODE_TEST_INSTALL_VERSION ?? "";

// Starting the bundle takes about a second on a GitHub runner and several times that on a slow
// one. The tests outlive their process, so an entry that never answers fails on the process limit.
const ENTRY_TIMEOUT_MS = 60_000;

// ZCode's key owner stores the key of a credentials file under this service, in an account that
// hashes the absolute path of that file.
const KEYRING_SERVICE = "ZCode Credential Encryption";
const SECURITY_TOOL = "/usr/bin/security";
// The keychain tool answers at once while nobody has to approve a prompt, which these calls avoid.
const KEYCHAIN_TOOL_TIMEOUT_MS = 20_000;
const STORE_TIMEOUT_MS = 30_000;

// The class is checked and left as it is. z.function would wrap it, and the wrapper cannot be
// constructed into an entry.
const keyringModuleSchema = z.object({
  AsyncEntry: z.custom<(...args: never[]) => unknown>((value) => typeof value === "function"),
});
// What the methods take is checked here. What they resolve with is left to the binding, which
// ends a method that returns nothing with null.
const storedKeySchema = z.object({
  setPassword: z.function({ input: [z.string()], output: z.promise(z.unknown()) }),
  deletePassword: z.function({ input: [], output: z.promise(z.unknown()) }),
});

function foundInstallation(): ZCodeInstallation {
  const { installation, candidates } = searchZCodeInstallation(localZCodeInstallSources());
  if (!installation) {
    throw new Error(`ZCode Desktop was not found. Looked for: ${candidates.join(", ")}`);
  }
  return installation;
}

function launchFor(installation: ZCodeInstallation) {
  return {
    command: process.execPath,
    args: [installation.entry, "app-server", "--stdio"],
    env: {},
  };
}

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "zcode-install-e2e-"));
}

/** The real platform with the real binding. The plugin's own package is left out, as under Paseo. */
function bindingSources(warnings: string[]) {
  const loaded: string[] = [];
  const sources: KeyringSources = {
    platform: process.platform,
    arch: process.arch,
    load(id) {
      loaded.push(id);
      if (!id.endsWith(".node")) {
        throw new Error("The plugin's own package does not load under Paseo");
      }
      return createRequire(id)(id);
    },
    fileState: () => undefined,
    // No reset of the directory of this check happens, which is what ZCode marks by that file.
    recoveryGeneration: () => "",
    // No private file sits in a directory whose key this check keeps in the keyring.
    readSecretFile: () => null,
    readKeychain: () => Promise.resolve(null),
    ...fakeClock().timer,
    warn: (message) => warnings.push(message),
  };
  return { sources, loaded };
}

/** A value sealed for a key the way ZCode seals enc:v2 values, which name their key's fingerprint. */
function sealedFor(source: "os" | "env", key: Buffer, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const cipherText = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const payload = [iv, cipher.getAuthTag(), cipherText]
    .map((part) => part.toString("base64url"))
    .join(".");
  const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 24);
  return `enc:v2:${source}:${fingerprint}:${payload}`;
}

function readerFor(
  installation: ZCodeInstallation,
  dataDirectory: string,
  sources: KeyringSources,
) {
  return createDefaultCredentialStoreDependencies(
    { ZCODE_DATA_BASE_DIR: dataDirectory },
    installation,
    sources,
    { keys: new Map() },
  );
}

/**
 * A method of a native object, bound to that object. The binding keeps the methods of an entry on
 * its prototype, where the validator of a plain object does not look.
 */
function boundMethod(object: object, name: string): unknown {
  const method: unknown = Reflect.get(object, name, object);
  return typeof method === "function" ? method.bind(object) : method;
}

/** The entry ZCode's binding uses for the key of `credentialsPath`, addressed the way ZCode does. */
function storedKeyFor(installation: ZCodeInstallation, credentialsPath: string) {
  const binding = keyringBindingPath(
    process.platform,
    process.arch,
    installation.unpackedNodeModulesDir,
  );
  if (binding === undefined) {
    throw new Error("ZCode ships no keyring binding for this platform");
  }
  const account = createHash("sha256").update(resolve(credentialsPath)).digest("hex");
  const keyring = keyringModuleSchema.parse(createRequire(binding)(binding));
  const entry: unknown = Reflect.construct(keyring.AsyncEntry, [KEYRING_SERVICE, account]);
  if (typeof entry !== "object" || entry === null) {
    throw new TypeError("The keyring binding built no entry");
  }
  return {
    account,
    entry: storedKeySchema.parse({
      setPassword: boundMethod(entry, "setPassword"),
      deletePassword: boundMethod(entry, "deletePassword"),
    }),
  };
}

describe("an installed ZCode Desktop", () => {
  it.skipIf(expectedRoot === "")("is found where the installer put it", () => {
    const { installation, candidates } = searchZCodeInstallation(localZCodeInstallSources());

    expect(installation).toEqual({
      root: expectedRoot,
      entry: join(expectedRoot, "glm", "zcode.cjs"),
      builtinConfigPath: join(expectedRoot, "config", "provider", "zcode-builtin.json"),
      appAsarPath: join(expectedRoot, "app.asar"),
      unpackedNodeModulesDir: join(expectedRoot, "app.asar.unpacked", "node_modules"),
    });
    // The entry came last, so every candidate ahead of it, fixed or read from the registry, was absent.
    expect(candidates.at(-1)).toBe(join(expectedRoot, "glm", "zcode.cjs"));
  });

  it("has the Desktop layout that every derived path relies on", () => {
    const installation = foundInstallation();

    expect(existsSync(installation.builtinConfigPath)).toBe(true);
    expect(existsSync(installation.appAsarPath)).toBe(true);
    const binding = keyringBindingPath(
      process.platform,
      process.arch,
      installation.unpackedNodeModulesDir,
    );
    expect(binding !== undefined && existsSync(binding)).toBe(true);
  });

  it("reads a Desktop version from the bundle", () => {
    expect(resolveBuiltinConfig(launchFor(foundInstallation())).appVersion).toMatch(
      /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/,
    );
  });

  it.skipIf(expectedVersion === "")("reports the version of the package that was installed", () => {
    expect(resolveBuiltinConfig(launchFor(foundInstallation())).appVersion).toBe(expectedVersion);
  });

  it(
    "starts its entry, which prints the CLI version",
    { timeout: ENTRY_TIMEOUT_MS + 5_000 },
    async () => {
      const installation = foundInstallation();
      const dataDirectory = temporaryDirectory();
      try {
        const { stdout } = await run(process.execPath, [installation.entry, "--version"], {
          env: {
            ...process.env,
            ZCODE_DATA_BASE_DIR: dataDirectory,
            ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: installation.builtinConfigPath,
          },
          timeout: ENTRY_TIMEOUT_MS,
        });
        expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
      } finally {
        rmSync(dataDirectory, { recursive: true, force: true });
      }
    },
  );

  it(
    "runs its entry as app-server and answers a request",
    { timeout: ENTRY_TIMEOUT_MS + 15_000 },
    async () => {
      const installation = foundInstallation();
      const dataDirectory = temporaryDirectory();
      try {
        const warnings: string[] = [];
        const transport = createStdioTransport(
          spawnZCodeProcessChannel({
            command: process.execPath,
            args: [installation.entry, "app-server", "--stdio"],
            env: {
              ...process.env,
              // app-server takes a built-in path as given only next to a personal one, and keeps
              // everything else it writes under the data directory this test deletes.
              ZCODE_DATA_BASE_DIR: dataDirectory,
              ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: installation.builtinConfigPath,
              ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(
                dataDirectory,
                ".zcode",
                "v2",
                "provider_config.json",
              ),
              ZCODE_SESSION_DB_PATH: join(dataDirectory, "cli-db.sqlite"),
            },
          }),
          { warn: (message) => warnings.push(message) },
        );
        try {
          // Which capabilities a version lists is not this check's to say. An object of any
          // content proves that the entry speaks the protocol over stdio.
          const capabilities = await transport.request(
            "runtime/capabilities",
            {},
            {
              resultSchema: z.record(z.string(), z.unknown()),
              timeoutMs: ENTRY_TIMEOUT_MS,
            },
          );
          expect(Object.keys(capabilities).length).toBeGreaterThan(0);
        } finally {
          await transport.close();
        }
        expect(warnings).toEqual([]);
      } finally {
        rmSync(dataDirectory, { recursive: true, force: true });
      }
    },
  );

  it(
    "ships a keyring binding that the plugin can load",
    { timeout: STORE_TIMEOUT_MS },
    async () => {
      const installation = foundInstallation();
      const dataDirectory = temporaryDirectory();
      try {
        const warnings: string[] = [];
        const { sources, loaded } = bindingSources(warnings);

        // Whether the store of a machine answers is not this check's to say. That the binding
        // loaded is: a store that is missing or locked is reported as a failed read.
        await readerFor(installation, dataDirectory, sources).loadOsKey(
          join(dataDirectory, "credentials.json"),
        );

        expect(loaded.filter((id) => id.endsWith(".node"))).toEqual([
          keyringBindingPath(process.platform, process.arch, installation.unpackedNodeModulesDir),
        ]);
        expect(
          warnings.filter((message) => message.startsWith("Cannot load ZCode's keyring binding")),
        ).toEqual([]);
      } finally {
        rmSync(dataDirectory, { recursive: true, force: true });
      }
    },
  );

  it(
    "reads a store that ZCode sealed for a private secret file, with no key in any keyring",
    { timeout: STORE_TIMEOUT_MS },
    async () => {
      const installation = foundInstallation();
      const dataDirectory = temporaryDirectory();
      const credentialsPath = join(dataDirectory, ".zcode", "v2", "credentials.json");
      // ZCode writes a 32-byte key in base64url into a file that only its owner may read.
      const secret = randomBytes(32).toString("base64url");
      const deps = createDefaultCredentialStoreDependencies(
        { ZCODE_DATA_BASE_DIR: dataDirectory },
        installation,
      );
      try {
        mkdirSync(dirname(credentialsPath), { recursive: true });
        writeFileSync(join(dirname(credentialsPath), "credential-secret"), secret, { mode: 0o600 });
        writeFileSync(
          credentialsPath,
          JSON.stringify({
            probe: sealedFor(
              "env",
              createHash("sha256").update(secret).digest(),
              "sealed-for-the-file",
            ),
          }),
        );

        expect(deps.resolveManagedSecret(credentialsPath)).toEqual({ secret, configured: false });
        expect(await readCredentialStore(credentialsPath, deps)).toEqual({
          probe: "sealed-for-the-file",
        });
      } finally {
        rmSync(dataDirectory, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "win32" || process.platform === "darwin")(
    "reads a key that was stored the way ZCode Desktop stores it",
    { timeout: STORE_TIMEOUT_MS },
    async () => {
      const installation = foundInstallation();
      const dataDirectory = temporaryDirectory();
      const credentialsPath = join(dataDirectory, ".zcode", "v2", "credentials.json");
      const expected = randomBytes(32);
      try {
        const stored = storedKeyFor(installation, credentialsPath);
        try {
          await stored.entry.setPassword(expected.toString("base64url"));
          const warnings: string[] = [];
          const key = await readerFor(
            installation,
            dataDirectory,
            bindingSources(warnings).sources,
          ).loadOsKey(credentialsPath);
          expect(key).toEqual(expected);
          expect(warnings).toEqual([]);
        } finally {
          // A store that took the key and then failed still has to lose it.
          await stored.entry.deletePassword();
        }

        // With the key gone, the plugin finds none instead of failing.
        expect(
          await readerFor(installation, dataDirectory, bindingSources([]).sources).loadOsKey(
            credentialsPath,
          ),
        ).toBeNull();
      } finally {
        rmSync(dataDirectory, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "darwin")(
    "stores a key that the security tool finds by the names the plugin asks with",
    { timeout: STORE_TIMEOUT_MS },
    async () => {
      const installation = foundInstallation();
      const dataDirectory = temporaryDirectory();
      const credentialsPath = join(dataDirectory, ".zcode", "v2", "credentials.json");
      try {
        const stored = storedKeyFor(installation, credentialsPath);
        try {
          await stored.entry.setPassword(randomBytes(32).toString("base64url"));
          // Without -w the tool lists the item, which asks nobody for access to the key itself.
          const { stdout } = await run(
            SECURITY_TOOL,
            ["find-generic-password", "-s", KEYRING_SERVICE, "-a", stored.account],
            { timeout: KEYCHAIN_TOOL_TIMEOUT_MS },
          );
          expect(stdout).toContain(stored.account);
          expect(stdout).toContain(KEYRING_SERVICE);
        } finally {
          await stored.entry.deletePassword();
        }
      } finally {
        rmSync(dataDirectory, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "darwin")(
    "reads the macOS keychain with the security tool when the binding cannot be loaded",
    { timeout: STORE_TIMEOUT_MS },
    async () => {
      const installation = foundInstallation();
      const dataDirectory = temporaryDirectory();
      const credentialsPath = join(dataDirectory, ".zcode", "v2", "credentials.json");
      const account = createHash("sha256").update(resolve(credentialsPath)).digest("hex");
      const expected = randomBytes(32);
      try {
        await run(
          SECURITY_TOOL,
          [
            "add-generic-password",
            "-s",
            KEYRING_SERVICE,
            "-a",
            account,
            "-w",
            expected.toString("base64url"),
          ],
          { timeout: KEYCHAIN_TOOL_TIMEOUT_MS },
        );
        try {
          const warnings: string[] = [];
          const sources: KeyringSources = {
            platform: "darwin",
            arch: process.arch,
            load() {
              throw new Error("dlopen refused a module of another team");
            },
            fileState: () => undefined,
            recoveryGeneration: () => "",
            readSecretFile: () => null,
            readKeychain: readMacKeychain,
            ...fakeClock().timer,
            warn: (message) => warnings.push(message),
          };

          expect(
            await readerFor(installation, dataDirectory, sources).loadOsKey(credentialsPath),
          ).toEqual(expected);
          expect(warnings).toEqual([
            "Cannot load ZCode's keyring binding (cannot be loaded: dlopen refused a module of another team). The macOS keychain is read with the security tool instead, which macOS may ask to allow.",
          ]);
          // An item the keychain does not hold is no failure, so it must not be reported as one.
          expect(await readMacKeychain(KEYRING_SERVICE, randomUUID())).toBeNull();
        } finally {
          await run(
            SECURITY_TOOL,
            ["delete-generic-password", "-s", KEYRING_SERVICE, "-a", account],
            { timeout: KEYCHAIN_TOOL_TIMEOUT_MS },
          );
        }
      } finally {
        rmSync(dataDirectory, { recursive: true, force: true });
      }
    },
  );
});
