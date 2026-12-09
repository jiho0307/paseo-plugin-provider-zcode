import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  credentialsFile,
  discoveredSecret,
  encryptV1ForTest,
  encryptV2EnvForTest,
  encryptV2OsForTest,
  fileSecret,
  inDirectory,
  keyringKey,
  refusedBothWays,
  refusedDiscoveredFile,
  sealedForFile,
  sealedForKeyring,
  sourceFile,
  storeDependencies,
  withManagedSecret,
} from "./credential-fixtures";
import type { ManagedSecret, ManagedSecretResolution } from "./credential-secret";
import {
  defaultCredentialsFilePath,
  readCredentialStore,
  readCredentialStoreWithOsKey,
  RelativeCredentialsFileError,
  waitForStoreOsKey,
} from "./credential-store";

describe("defaultCredentialsFilePath", () => {
  it("takes the file the launch assigns before its data directory, as named", () => {
    expect(
      defaultCredentialsFilePath({
        ZCODE_CREDENTIALS_FILE: ` ${credentialsFile} `,
        ZCODE_DATA_BASE_DIR: "/elsewhere",
      }),
    ).toBe(credentialsFile);
  });

  it("finds the file in the data directory, below the home directory for ~/", () => {
    expect(
      defaultCredentialsFilePath({ ZCODE_CREDENTIALS_FILE: " ", ZCODE_DATA_BASE_DIR: "~/zc" }),
    ).toBe(join(homedir(), "zc", ".zcode", "v2", "credentials.json"));
  });

  it("refuses an assigned file that is not absolute, as ZCode does", () => {
    expect(() =>
      defaultCredentialsFilePath({ ZCODE_CREDENTIALS_FILE: "credentials.json" }),
    ).toThrow(RelativeCredentialsFileError);
  });
});

describe("readCredentialStore", () => {
  it("decrypts plaintext, enc:v1, and enc:v2:os entries while skipping unknown enc prefixes", async () => {
    const osKey = randomBytes(32);
    const fallbackSecret = "test-secret";
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v1Key: encryptV1ForTest("v1-secret", fallbackSecret),
      v2Key: encryptV2OsForTest("v2-os-secret", osKey),
      unknownEnc: "enc:v9:future:abc.def.ghi",
    });
    const { deps, asked } = storeDependencies(osKey);

    expect(
      await readCredentialStore(credentialsFile, inDirectory(deps, { [credentialsFile]: rawFile })),
    ).toEqual({
      plainKey: "plain-value",
      v1Key: "v1-secret",
      v2Key: "v2-os-secret",
    });
    expect(asked.loaded).toEqual([credentialsFile]);
  });

  it("skips enc:v2:os entries and keeps the rest when the keyring holds no key", async () => {
    const fallbackSecret = "test-secret";
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v1Key: encryptV1ForTest("v1-secret", fallbackSecret),
      v2Key: encryptV2OsForTest("v2-os-secret", randomBytes(32)),
    });
    const { deps } = storeDependencies(null);

    expect(
      await readCredentialStore(credentialsFile, inDirectory(deps, { [credentialsFile]: rawFile })),
    ).toEqual({
      plainKey: "plain-value",
      v1Key: "v1-secret",
    });
  });

  it("returns an empty record when the credentials file does not exist", async () => {
    const { deps, asked } = storeDependencies(null);

    expect(await readCredentialStore("/missing/credentials.json", deps)).toEqual({});
    expect(asked.loaded).toEqual([]);
  });

  it("does not ask the keyring for an entry whose format it cannot read", async () => {
    const rawFile = JSON.stringify({ broken: "enc:v2:os:not-a-fingerprint:AAAA.BBBB.CCCC" });
    const { deps, asked } = storeDependencies(randomBytes(32));

    expect(
      await readCredentialStore(credentialsFile, inDirectory(deps, { [credentialsFile]: rawFile })),
    ).toEqual({});
    expect(asked.loaded).toEqual([]);
  });

  it("reads the key again when an entry was sealed with a key other than the one loaded", async () => {
    const sealingKey = randomBytes(32);
    const rawFile = JSON.stringify({
      first: encryptV2OsForTest("first-value", sealingKey),
      second: encryptV2OsForTest("second-value", sealingKey),
    });
    const { deps, asked } = storeDependencies(randomBytes(32), { reload: () => sealingKey });

    expect(
      await readCredentialStore(credentialsFile, inDirectory(deps, { [credentialsFile]: rawFile })),
    ).toEqual({
      first: "first-value",
      second: "second-value",
    });
    // Both entries name the same key, so the keyring is asked for it once.
    expect(asked.reloaded).toBe(1);
  });

  it("leaves out an entry that the key it read again does not open", async () => {
    const sealingKey = randomBytes(32);
    const loadedKey = randomBytes(32);
    const rawFile = JSON.stringify({
      kept: encryptV2OsForTest("kept-value", loadedKey),
      foreign: encryptV2OsForTest("foreign-value", sealingKey),
    });
    const { deps, asked } = storeDependencies(loadedKey);

    expect(
      await readCredentialStore(credentialsFile, inDirectory(deps, { [credentialsFile]: rawFile })),
    ).toEqual({ kept: "kept-value" });
    expect(asked.reloaded).toBe(1);
  });

  it("opens a value the keyring key sealed in a directory bound to the keyring beside a file ZCode refuses", async () => {
    // ZCode asks for the private file of a directory only while no key of the keyring binds it.
    const { deps, asked } = storeDependencies(keyringKey);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, refusedDiscoveredFile), {
          [sourceFile]: "os\n",
          [credentialsFile]: sealedForKeyring,
        }),
      ),
    ).toEqual({ kept: "kept-value" });
    expect(asked.loaded).toEqual([credentialsFile]);
  });

  it("leaves every sealed entry out, and asks no keyring, in a directory ZCode refuses", async () => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v1Key: encryptV1ForTest("v1-secret", "test-secret"),
      v2Key: encryptV2OsForTest("v2-os-secret", keyringKey),
    });
    const { deps, asked } = storeDependencies(keyringKey);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(deps, { [sourceFile]: "file\n", [credentialsFile]: rawFile }),
      ),
    ).toEqual({ plainKey: "plain-value" });
    expect(asked.loaded).toEqual([]);
  });

  it("decrypts enc:v2:env entries with the managed secret and never asks the keyring for them", async () => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v2Key: encryptV2EnvForTest("v2-env-secret", fileSecret),
    });
    const { deps, asked } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, discoveredSecret), { [credentialsFile]: rawFile }),
      ),
    ).toEqual({ plainKey: "plain-value", v2Key: "v2-env-secret" });
    expect(asked.loaded).toEqual([]);
  });

  it("leaves an enc:v2:env entry out in a directory bound to the keyring", async () => {
    // ZCode takes one key for a credentials file, and answers an unavailable store for a value
    // that names another source, even beside the secret that sealed it.
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v2Key: encryptV2EnvForTest("v2-env-secret", fileSecret),
    });
    const { deps, asked } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, discoveredSecret), {
          [sourceFile]: "os\n",
          [credentialsFile]: rawFile,
        }),
      ),
    ).toEqual({ plainKey: "plain-value" });
    expect(asked.loaded).toEqual([]);
  });

  it.each<[string, ManagedSecretResolution]>([
    ["no managed secret resolves", null],
    [
      "another secret sealed the entry",
      { secret: "0".repeat(64), configured: false } satisfies ManagedSecret,
    ],
    ["ZCode refuses the managed secret", refusedBothWays],
  ])("leaves enc:v2:env entries out when %s", async (_, managed) => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v2Key: encryptV2EnvForTest("v2-env-secret", fileSecret),
    });
    const { deps } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, managed), { [credentialsFile]: rawFile }),
      ),
    ).toEqual({ plainKey: "plain-value" });
  });

  it("opens an enc:v1 entry with each key ZCode tries for its first format", async () => {
    // Old ZCode sealed with the secret as it was named, with that secret without the whitespace
    // around it, and, from before a secret was configured, with the one it derives.
    const named = "  configured-secret  ";
    const rawFile = JSON.stringify({
      asNamed: encryptV1ForTest("named-value", named),
      trimmed: encryptV1ForTest("trimmed-value", named.trim()),
      derived: encryptV1ForTest("derived-value", "test-secret"),
      another: encryptV1ForTest("other-value", "another-secret"),
    });
    const { deps } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, { secret: named, configured: true }), {
          [credentialsFile]: rawFile,
        }),
      ),
    ).toEqual({ asNamed: "named-value", trimmed: "trimmed-value", derived: "derived-value" });
  });

  it("opens an enc:v1 entry that the secret of the private file sealed", async () => {
    const rawFile = JSON.stringify({
      fromFile: encryptV1ForTest("file-value", fileSecret),
      derived: encryptV1ForTest("derived-value", "test-secret"),
    });
    const { deps } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, discoveredSecret), { [credentialsFile]: rawFile }),
      ),
    ).toEqual({ fromFile: "file-value", derived: "derived-value" });
  });

  it("opens an enc:v1 entry in a directory bound to the keyring with the derived secret only", async () => {
    // Where the keyring keeps the key, ZCode takes no secret from a private file, so only the
    // secret it derives from the platform, the home directory, and the user sealed such a value.
    const rawFile = JSON.stringify({
      fromFile: encryptV1ForTest("file-value", fileSecret),
      derived: encryptV1ForTest("derived-value", "test-secret"),
    });
    const { deps } = storeDependencies(null);

    expect(
      await readCredentialStore(
        credentialsFile,
        inDirectory(withManagedSecret(deps, discoveredSecret), {
          [sourceFile]: "os\n",
          [credentialsFile]: rawFile,
        }),
      ),
    ).toEqual({ derived: "derived-value" });
  });
});

describe("readCredentialStoreWithOsKey", () => {
  const osKey = randomBytes(32);

  it("decrypts with the key it is given and never asks the keyring", () => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v1Key: encryptV1ForTest("v1-secret", "test-secret"),
      v2Key: encryptV2OsForTest("v2-os-secret", osKey),
    });
    const { deps, asked } = storeDependencies(osKey);

    expect(
      readCredentialStoreWithOsKey(
        credentialsFile,
        inDirectory(deps, { [credentialsFile]: rawFile }),
        osKey,
      ),
    ).toEqual({
      plainKey: "plain-value",
      v1Key: "v1-secret",
      v2Key: "v2-os-secret",
    });
    expect(asked.loaded).toEqual([]);
  });

  it("leaves enc:v2:os entries out when no key was loaded", () => {
    const rawFile = JSON.stringify({
      plainKey: "plain-value",
      v2Key: encryptV2OsForTest("v2-os-secret", osKey),
    });
    const { deps } = storeDependencies(osKey);

    expect(
      readCredentialStoreWithOsKey(
        credentialsFile,
        inDirectory(deps, { [credentialsFile]: rawFile }),
        null,
      ),
    ).toEqual({
      plainKey: "plain-value",
    });
  });

  it("returns an empty record when the credentials file does not exist", () => {
    const { deps } = storeDependencies(osKey);

    expect(readCredentialStoreWithOsKey("/missing/credentials.json", deps, osKey)).toEqual({});
  });

  it("decrypts enc:v2:env entries with the managed secret and never offers the key it was given", () => {
    const rawFile = JSON.stringify({
      v2EnvKey: encryptV2EnvForTest("v2-env-secret", fileSecret),
    });
    const { deps, asked } = storeDependencies(osKey);

    expect(
      readCredentialStoreWithOsKey(
        credentialsFile,
        inDirectory(withManagedSecret(deps, discoveredSecret), { [credentialsFile]: rawFile }),
        randomBytes(32),
      ),
    ).toEqual({ v2EnvKey: "v2-env-secret" });
    expect(asked.loaded).toEqual([]);
  });
});

describe("waitForStoreOsKey", () => {
  it("waits for the key only in a directory that holds a value the key sealed", async () => {
    const key = Promise.withResolvers<Buffer | null | undefined>();
    const { deps } = storeDependencies(null);
    const waits: string[] = [];
    const waiting = {
      ...deps,
      waitForOsKey(filePath: string) {
        waits.push(filePath);
        return key.promise;
      },
    };

    await expect(waitForStoreOsKey(credentialsFile, waiting, 1_000)).resolves.toBeNull();
    await expect(
      waitForStoreOsKey(
        credentialsFile,
        inDirectory(waiting, { [credentialsFile]: sealedForFile }),
        1_000,
      ),
    ).resolves.toBeNull();
    expect(waits).toEqual([]);

    const bound = waitForStoreOsKey(
      credentialsFile,
      inDirectory(waiting, { [credentialsFile]: sealedForKeyring }),
      1_000,
    );
    key.resolve(keyringKey);
    await expect(bound).resolves.toEqual(keyringKey);
    expect(waits).toEqual([credentialsFile]);
  });
});
