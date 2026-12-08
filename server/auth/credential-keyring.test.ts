import { type ExecFileException } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  deferred,
  dependencies,
  fakeSources,
  freshMemory,
  installation,
  packageName,
} from "./credential-fixtures";
import {
  createDefaultCredentialStoreDependencies,
  KeychainToolError,
  keychainToolOutcome,
  keyringBindingPath,
  type OsKeyMemory,
} from "./credential-keyring";

describe("keyringBindingPath", () => {
  it("names the only binding ZCode ships for each platform and architecture", () => {
    const directory = "/opt/ZCode/resources/app.asar.unpacked/node_modules";
    expect(keyringBindingPath("darwin", "arm64", directory)).toBe(
      join(directory, "@napi-rs", "keyring-darwin-arm64", "keyring.darwin-arm64.node"),
    );
    expect(keyringBindingPath("win32", "x64", directory)).toBe(
      join(directory, "@napi-rs", "keyring-win32-x64-msvc", "keyring.win32-x64-msvc.node"),
    );
    expect(keyringBindingPath("linux", "arm64", directory)).toBe(
      join(directory, "@napi-rs", "keyring-linux-arm64-gnu", "keyring.linux-arm64-gnu.node"),
    );
  });

  it("returns undefined where ZCode ships no binding", () => {
    expect(keyringBindingPath("freebsd", "x64", "/dir")).toBeUndefined();
    expect(keyringBindingPath("linux", "ia32", "/dir")).toBeUndefined();
  });
});

describe("keychainToolOutcome", () => {
  /** The failure node:child_process hands back for a run of the tool. */
  function exitWith(code: number | string | null, killed = false): ExecFileException {
    return Object.assign(new Error("Command failed"), { code, killed });
  }

  it("takes what the tool printed as the password", () => {
    expect(keychainToolOutcome(null, "a-password\n", "")).toStrictEqual({ password: "a-password" });
  });

  it("takes the status of the tool for a missing item as no item", () => {
    expect(keychainToolOutcome(exitWith(44), "", "")).toStrictEqual({ item: false });
  });

  it("names the silence of the tool when it was stopped", () => {
    expect(keychainToolOutcome(exitWith(null, true), "", "")).toStrictEqual({
      failure: new KeychainToolError("The macOS keychain did not answer within 60 seconds"),
    });
  });

  it("names what the tool printed when it failed", () => {
    expect(
      keychainToolOutcome(exitWith(1), "", "security: SecKeychainSearchCopyAttributes: unknown\n"),
    ).toStrictEqual({
      failure: new KeychainToolError("security: SecKeychainSearchCopyAttributes: unknown"),
    });
  });

  it("names the status of a tool that failed without a word", () => {
    expect(keychainToolOutcome(exitWith(1), "", "")).toStrictEqual({
      failure: new KeychainToolError("The macOS keychain tool exited with status 1"),
    });
  });
});

describe("createDefaultCredentialStoreDependencies", () => {
  const filePath = resolve("/fake/home", ".zcode", "v2", "credentials.json");
  // ZCode's key owner hashes the absolute path, which carries a drive letter on Windows.
  const account = createHash("sha256").update(filePath).digest("hex");
  const key = randomBytes(32);

  it.each<[NodeJS.Platform, string, string]>([
    ["darwin", "x64", "darwin-x64"],
    ["darwin", "arm64", "darwin-arm64"],
    ["linux", "x64", "linux-x64-gnu"],
    ["linux", "arm64", "linux-arm64-gnu"],
    ["win32", "x64", "win32-x64-msvc"],
    ["win32", "arm64", "win32-arm64-msvc"],
  ])(
    "loads ZCode's %s-%s binding and requires Secret Service on Linux",
    async (platform, arch, suffix) => {
      const fake = fakeSources({ platform, arch, password: () => key.toString("base64url") });
      const deps = dependencies(fake);

      expect(await deps.loadOsKey(filePath)).toEqual(key);
      expect(fake.asked.loaded).toEqual([
        packageName,
        join(
          installation.unpackedNodeModulesDir,
          "@napi-rs",
          `keyring-${suffix}`,
          `keyring.${suffix}.node`,
        ),
      ]);
      expect(fake.asked.constructed).toEqual([
        ["ZCode Credential Encryption", account, { linux: { store: "secret-service" } }],
      ]);
      expect(fake.warnings).toEqual([]);
    },
  );

  it("prefers the keyring package of the plugin when it can be loaded", async () => {
    const fake = fakeSources({
      ownPackage: true,
      password: () => key.toString("base64url"),
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(fake.asked.loaded).toEqual([packageName]);
  });

  it("returns no key and warns once when ZCode ships no binding for the platform", async () => {
    const fake = fakeSources({ platform: "freebsd", arch: "x64" });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.loaded).toEqual([packageName]);
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (ZCode ships none for freebsd-x64), so ZCode account credentials are skipped.",
    ]);
  });

  it("returns no key and warns once when there is no Desktop installation to load the binding from", async () => {
    const fake = fakeSources({ withoutInstallation: true });
    const deps = dependencies(fake, null);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.loaded).toEqual([packageName]);
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (ZCode Desktop was not found to load it from), so ZCode account credentials are skipped.",
    ]);
  });

  it("returns no key and warns once with the reason when the binding cannot be loaded", async () => {
    const fake = fakeSources({ bindingError: new Error("dlopen failed: code signature") });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (cannot be loaded: dlopen failed: code signature), so ZCode account credentials are skipped.",
    ]);
  });

  it("skips the key and warns once when the required store is unavailable", async () => {
    const fake = fakeSources({ constructError: new Error("Secret Service is not available") });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.warnings).toEqual([
      "Cannot read the OS keyring, so ZCode account credentials are skipped: Secret Service is not available",
    ]);
    expect(fake.asked.constructed).toHaveLength(1);

    // The next connection asks again, because the store may have been unlocked since.
    const next = dependencies(fake);
    expect(await next.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("reads the macOS keychain with the security tool when the binding cannot be loaded", async () => {
    const fake = fakeSources({
      platform: "darwin",
      arch: "arm64",
      bindingError: new Error("dlopen failed: code signature"),
      keychain: () => Promise.resolve(key.toString("base64url")),
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(fake.asked.keychain).toEqual([account]);
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (cannot be loaded: dlopen failed: code signature). The macOS keychain is read with the security tool instead, which macOS may ask to allow.",
    ]);
  });

  it("returns no key when the macOS keychain holds no such item", async () => {
    const fake = fakeSources({
      platform: "darwin",
      arch: "arm64",
      bindingError: new Error("dlopen failed: code signature"),
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.keychain).toEqual([account]);
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (cannot be loaded: dlopen failed: code signature). The macOS keychain is read with the security tool instead, which macOS may ask to allow.",
    ]);
  });

  it("does not ask the macOS keychain again in the same connection after it refused", async () => {
    let refusals = 0;
    const fake = fakeSources({
      platform: "darwin",
      arch: "arm64",
      bindingError: new Error("dlopen failed: code signature"),
      keychain: () => {
        refusals += 1;
        return refusals === 1
          ? Promise.reject(new Error("security: user interaction is not allowed"))
          : Promise.resolve(key.toString("base64url"));
      },
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.keychain).toEqual([account]);
    expect(fake.warnings).toEqual([
      "Cannot load ZCode's keyring binding (cannot be loaded: dlopen failed: code signature). The macOS keychain is read with the security tool instead, which macOS may ask to allow.",
      "Cannot read the OS keyring, so ZCode account credentials are skipped: security: user interaction is not allowed",
    ]);

    const next = dependencies(fake);
    expect(await next.loadOsKey(filePath)).toEqual(key);
    expect(fake.asked.keychain).toEqual([account, account]);
  });

  it("keeps to the binding and never asks the keychain when the binding loads but the keyring refuses", async () => {
    const fake = fakeSources({
      platform: "darwin",
      arch: "arm64",
      readError: new Error("The user canceled the keychain prompt"),
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.keychain).toEqual([]);
    expect(fake.warnings).toEqual([
      "Cannot read the OS keyring, so ZCode account credentials are skipped: The user canceled the keychain prompt",
    ]);
  });

  it("never asks the keychain on a platform that has no security tool", async () => {
    const fake = fakeSources({
      keychain: () => Promise.resolve(key.toString("base64url")),
      readError: new Error("Secret Service is not available"),
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.keychain).toEqual([]);
  });

  it("remembers a key for every other reader in the process", async () => {
    const fake = fakeSources({ password: () => key.toString("base64url") });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    expect(await first.loadOsKey(filePath)).toEqual(key);
    expect(await second.loadOsKey(filePath)).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(1);
    expect(first.resolvedOsKey(filePath)).toEqual(key);
    expect(second.resolvedOsKey(filePath)).toEqual(key);
    expect(
      second.resolvedOsKey(resolve("/other/home", ".zcode", "v2", "credentials.json")),
    ).toBeUndefined();
  });

  it("resolves no key before one was read", () => {
    const fake = fakeSources({ password: () => key.toString("base64url") });
    const deps = dependencies(fake);

    expect(deps.resolvedOsKey(filePath)).toBeUndefined();
    expect(fake.asked.loaded).toEqual([]);
  });

  it("waits for a load with one budget from when the load began, whoever waits on it", async () => {
    const read = deferred<string | null>();
    const fake = fakeSources({ read: () => read.promise });
    const memory = freshMemory();
    const forCatalogueKey = createDefaultCredentialStoreDependencies(
      {},
      installation,
      fake.sources,
      memory,
    );
    const forPreparation = createDefaultCredentialStoreDependencies(
      {},
      installation,
      fake.sources,
      memory,
    );

    // The catalogue key of Paseo waits first, and the preparation of a connection joins the load.
    const waits = [forCatalogueKey.waitForOsKey(filePath, 1_000)];
    fake.advance(600);
    waits.push(forPreparation.waitForOsKey(filePath, 1_000));
    fake.advance(399);
    const beforeTheBudget = await Promise.race([Promise.all(waits), "still waiting"]);
    expect(beforeTheBudget).toBe("still waiting");
    fake.advance(1);
    await expect(Promise.all(waits)).resolves.toEqual([undefined, undefined]);

    // The keyring answers after the budget was spent, which the next wait finds on hand.
    read.settle(key.toString("base64url"));
    await expect(forPreparation.waitForOsKey(filePath, 1_000)).resolves.toEqual(key);
    expect(fake.asked.constructed).toHaveLength(1);
  });

  it("answers a wait at once with what an earlier load settled on", async () => {
    const fake = fakeSources({ readError: new Error("The keyring is locked") });
    const deps = dependencies(fake);
    await expect(deps.loadOsKey(filePath)).resolves.toBeNull();

    await expect(deps.waitForOsKey(filePath, 1_000)).resolves.toBeNull();
    expect(fake.asked.constructed).toHaveLength(1);
  });

  it("reads the key again once ZCode reset the directory since the key was read", async () => {
    const rotated = randomBytes(32);
    let generation = "";
    let password = key.toString("base64url");
    const fake = fakeSources({
      password: () => password,
      recoveryGeneration: () => generation,
    });
    const deps = dependencies(fake);
    expect(await deps.loadOsKey(filePath)).toEqual(key);

    // ZCode Desktop writes another generation when it resets a store, and signs in with a new key.
    generation = "generation-of-the-reset";
    password = rotated.toString("base64url");
    expect(deps.resolvedOsKey(filePath)).toBeUndefined();
    expect(await deps.loadOsKey(filePath)).toEqual(rotated);
    expect(deps.resolvedOsKey(filePath)).toEqual(rotated);
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("answers no key once ZCode reset the directory and the keyring holds none", async () => {
    let generation = "";
    let password: string | null = key.toString("base64url");
    const fake = fakeSources({
      password: () => password,
      recoveryGeneration: () => generation,
    });
    const deps = dependencies(fake);
    expect(await deps.loadOsKey(filePath)).toEqual(key);

    generation = "generation-of-the-reset";
    password = null;
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(await deps.loadOsKey(filePath)).toBeNull();
    expect(deps.resolvedOsKey(filePath)).toBeUndefined();
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("keeps the key it read while the generation of the directory cannot be read", async () => {
    const fake = fakeSources({
      password: () => key.toString("base64url"),
      recoveryGeneration: () => undefined,
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(deps.resolvedOsKey(filePath)).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(1);
  });

  it("asks again once the credentials file changed after the keyring held no key", async () => {
    let fileState = "size-0";
    let password: string | null = null;
    const fake = fakeSources({ password: () => password, fileState: () => fileState });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    expect(await first.loadOsKey(filePath)).toBeNull();

    // ZCode Desktop writes the file when an account signs in.
    fileState = "size-512";
    password = key.toString("base64url");
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    expect(await second.loadOsKey(filePath)).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("does not ask the keyring again while the file is unchanged after it held no key", async () => {
    const fake = fakeSources({ password: () => null, fileState: () => "size-512" });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    expect(await first.loadOsKey(filePath)).toBeNull();
    expect(await first.loadOsKey(filePath)).toBeNull();
    expect(await second.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.constructed).toHaveLength(1);
    expect(second.resolvedOsKey(filePath)).toBeUndefined();
  });

  it("joins a read of the keyring that is already running", async () => {
    const read = deferred<string | null>();
    const fake = fakeSources({ read: () => read.promise });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    const firstKey = first.loadOsKey(filePath);
    const secondKey = second.loadOsKey(filePath);
    read.settle(key.toString("base64url"));

    expect(await firstKey).toEqual(key);
    expect(await secondKey).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(1);
  });

  it("keeps a refusal for the readers that joined the read, and asks again for the next one", async () => {
    const reads: Array<ReturnType<typeof deferred<string | null>>> = [];
    const fake = fakeSources({
      read: () => {
        const read = deferred<string | null>();
        reads.push(read);
        return read.promise;
      },
    });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    const firstKey = first.loadOsKey(filePath);
    const secondKey = second.loadOsKey(filePath);
    reads[0]?.fail(new Error("Secret Service is not available"));

    expect(await firstKey).toBeNull();
    expect(await secondKey).toBeNull();
    expect(await first.loadOsKey(filePath)).toBeNull();
    expect(await second.loadOsKey(filePath)).toBeNull();
    expect(fake.asked.constructed).toHaveLength(1);
    expect(first.resolvedOsKey(filePath)).toBeUndefined();

    const next = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const nextKey = next.loadOsKey(filePath);
    reads[1]?.settle(key.toString("base64url"));
    expect(await nextKey).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("reads the key again, once per file state, when asked to", async () => {
    let fileState = "size-512";
    const fake = fakeSources({
      password: () => key.toString("base64url"),
      fileState: () => fileState,
    });
    const deps = dependencies(fake);

    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(await deps.reloadOsKey(filePath)).toEqual(key);
    expect(await deps.reloadOsKey(filePath)).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(2);

    fileState = "size-1024";
    expect(await deps.reloadOsKey(filePath)).toEqual(key);
    expect(fake.asked.constructed).toHaveLength(3);
  });

  it("keeps the key it had when reading again fails, and keeps answering null to reloads of that state", async () => {
    let failing = false;
    const fake = fakeSources({
      read: () =>
        failing
          ? Promise.reject(new Error("The user canceled the keychain prompt"))
          : Promise.resolve(key.toString("base64url")),
      fileState: () => "size-512",
    });
    const deps = dependencies(fake);
    expect(await deps.loadOsKey(filePath)).toEqual(key);

    failing = true;
    expect(await deps.reloadOsKey(filePath)).toBeNull();
    expect(await deps.reloadOsKey(filePath)).toBeNull();
    expect(fake.asked.constructed).toHaveLength(2);
    expect(await deps.loadOsKey(filePath)).toEqual(key);
    expect(deps.resolvedOsKey(filePath)).toEqual(key);
  });

  it("lets concurrent reloads of the same file state share the new key", async () => {
    const rotated = randomBytes(32);
    let current = key;
    const fake = fakeSources({
      password: () => current.toString("base64url"),
      fileState: () => "size-512",
    });
    const deps = dependencies(fake);
    expect(await deps.loadOsKey(filePath)).toEqual(key);

    current = rotated;
    const [first, second] = await Promise.all([
      deps.reloadOsKey(filePath),
      deps.reloadOsKey(filePath),
    ]);

    expect([first, second]).toEqual([rotated, rotated]);
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("shares one keyring read between reloads of two connections", async () => {
    const rotated = randomBytes(32);
    const reads: Array<ReturnType<typeof deferred<string | null>>> = [];
    const fake = fakeSources({
      read() {
        const read = deferred<string | null>();
        reads.push(read);
        return read.promise;
      },
      fileState: () => "size-512",
    });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    const initial = first.loadOsKey(filePath);
    reads[0]?.settle(key.toString("base64url"));
    expect(await initial).toEqual(key);

    // Two connections reload for the same reset before the keyring answers.
    const firstReload = first.reloadOsKey(filePath);
    const secondReload = second.reloadOsKey(filePath);
    expect(fake.asked.constructed).toHaveLength(2);

    reads[1]?.settle(rotated.toString("base64url"));
    expect(await Promise.all([firstReload, secondReload])).toEqual([rotated, rotated]);
    expect(first.resolvedOsKey(filePath)).toEqual(rotated);
    expect(second.resolvedOsKey(filePath)).toEqual(rotated);
  });

  it("keeps the previous key when a reload shared across connections fails", async () => {
    const reads: Array<ReturnType<typeof deferred<string | null>>> = [];
    const fake = fakeSources({
      read() {
        const read = deferred<string | null>();
        reads.push(read);
        return read.promise;
      },
      fileState: () => "size-512",
    });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    const initial = first.loadOsKey(filePath);
    reads[0]?.settle(key.toString("base64url"));
    expect(await initial).toEqual(key);

    const firstReload = first.reloadOsKey(filePath);
    const secondReload = second.reloadOsKey(filePath);
    expect(fake.asked.constructed).toHaveLength(2);

    reads[1]?.fail(new Error("The user canceled the keychain prompt"));
    expect(await Promise.all([firstReload, secondReload])).toEqual([null, null]);
    expect(first.resolvedOsKey(filePath)).toEqual(key);
    expect(second.resolvedOsKey(filePath)).toEqual(key);
  });

  it("reads the key again on reload when ZCode advances the generation with the same file state", async () => {
    const rotated = randomBytes(32);
    let generation = "";
    let failing = true;
    const fake = fakeSources({
      read: () =>
        failing
          ? Promise.reject(new Error("The keyring was locked"))
          : Promise.resolve(rotated.toString("base64url")),
      fileState: () => undefined,
      recoveryGeneration: () => generation,
    });
    const memory: OsKeyMemory = {
      keys: new Map([[resolve(filePath), { kind: "key", key, generation }]]),
    };
    const deps = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);

    expect(await deps.reloadOsKey(filePath)).toBeNull();
    expect(fake.asked.constructed).toHaveLength(1);

    // ZCode reset the directory and wrote a new generation while the credentials file is still absent.
    generation = "generation-of-the-reset";
    failing = false;
    expect(await deps.reloadOsKey(filePath)).toEqual(rotated);
    expect(fake.asked.constructed).toHaveLength(2);
  });
});
