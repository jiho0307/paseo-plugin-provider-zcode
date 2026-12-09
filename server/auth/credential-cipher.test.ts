import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCredentialCipher, type CredentialCipherResult } from "./credential-cipher";
import { decryptV2OsValue } from "./credential-crypto";
import {
  credentialsFile,
  deferred,
  dependencies,
  discoveredSecret,
  encryptV1ForTest,
  encryptV2EnvForTest,
  encryptV2OsForTest,
  fakeSources,
  fileSecret,
  freshMemory,
  inDirectory,
  installation,
  keyOfSecret,
  keyringKey,
  refusedBothWays,
  refusedDiscoveredFile,
  sealedForFile,
  sealedForKeyring,
  sealedParts,
  sourceFile,
  storeDependencies,
  unreadable,
  withManagedSecret,
} from "./credential-fixtures";
import { createDefaultCredentialStoreDependencies } from "./credential-keyring";
import type { CredentialStoreDependencies } from "./credential-store";
import type {
  ManagedSecret,
  ManagedSecretRefusal,
  ManagedSecretResolution,
} from "./credential-secret";

const storageUnavailable: CredentialCipherResult = {
  ok: false,
  error: {
    code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
    message:
      "System credential storage is unavailable. Unlock the OS credential store and restart the application or CLI to retry.",
  },
};
const decryptFailed: CredentialCipherResult = {
  ok: false,
  error: {
    code: "ZCODE_CREDENTIAL_DECRYPT_FAILED",
    message: "凭据解密失败：Invalid encrypted credential",
  },
};

function fingerprintOf(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

/** What a value sealed for `key` under one enc:v2 source looks like. */
function sealingOf(source: "os" | "env", key: Buffer) {
  return expect.stringMatching(
    new RegExp(
      `^enc:v2:${source}:${fingerprintOf(key)}:[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]*$`,
    ),
  );
}

/** The dependencies in a directory whose marker ZCode wrote when it took the key of the keyring. */
function pinned(deps: CredentialStoreDependencies) {
  return inDirectory(deps, { [sourceFile]: "os\n" });
}

describe("createCredentialCipher", () => {
  it("opens an enc:v2:os value that the keyring key sealed", async () => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(key).deps);

    expect(await cipher.run("decrypt", encryptV2OsForTest("secret-token-value", key))).toEqual({
      ok: true,
      value: "secret-token-value",
    });
  });

  it("seals a value as enc:v2:os that the same key opens again", async () => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, pinned(storeDependencies(key).deps));
    const sealed = await cipher.run("encrypt", "secret-token-value");

    expect(sealed.ok && sealed.value).toMatch(
      new RegExp(
        `^enc:v2:os:${fingerprintOf(key)}:[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]+$`,
        "u",
      ),
    );
    const value = sealed.ok ? sealed.value : "";
    expect(decryptV2OsValue(value, key)).toBe("secret-token-value");
    expect(await cipher.run("decrypt", value)).toEqual({ ok: true, value: "secret-token-value" });
  });

  it("opens a value sealed with the key the keyring holds once that key was read again", async () => {
    const loadedKey = randomBytes(32);
    const currentKey = randomBytes(32);
    const { deps, asked } = storeDependencies(loadedKey, { reload: () => currentKey });
    const cipher = createCredentialCipher(credentialsFile, deps);

    expect(
      await cipher.run("decrypt", encryptV2OsForTest("secret-token-value", currentKey)),
    ).toEqual({ ok: true, value: "secret-token-value" });
    expect(asked.reloaded).toBe(1);
  });

  it("opens legacy values with the fallback secret and returns plain values", async () => {
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(randomBytes(32)).deps);

    expect(await cipher.run("decrypt", encryptV1ForTest("v1-secret", "test-secret"))).toEqual({
      ok: true,
      value: "v1-secret",
    });
    expect(await cipher.run("decrypt", "plain-value")).toEqual({ ok: true, value: "plain-value" });
  });

  it.each<[string, ManagedSecretResolution, string]>([
    [
      "a secret the launch names",
      { secret: "  configured-secret  ", configured: true },
      "  configured-secret  ",
    ],
    ["the private file ZCode fell back to", discoveredSecret, fileSecret],
  ])(
    "opens a value of ZCode's first format with each key ZCode tries, from %s",
    async (_, managed, secret) => {
      const { deps } = storeDependencies(randomBytes(32));
      const cipher = createCredentialCipher(
        credentialsFile,
        inDirectory(withManagedSecret(deps, managed), {}),
      );

      // ZCode answers a failed decrypt with a code that makes its OAuth recovery delete the stored
      // login, so every key it tries has to open the value here as well.
      expect(await cipher.run("decrypt", encryptV1ForTest("as-named", secret))).toEqual({
        ok: true,
        value: "as-named",
      });
      expect(await cipher.run("decrypt", encryptV1ForTest("trimmed", secret.trim()))).toEqual({
        ok: true,
        value: "trimmed",
      });
      expect(await cipher.run("decrypt", encryptV1ForTest("derived", "test-secret"))).toEqual({
        ok: true,
        value: "derived",
      });
      expect(await cipher.run("decrypt", encryptV1ForTest("other", "another-secret"))).toEqual(
        decryptFailed,
      );
    },
  );

  it("opens a value of ZCode's first format in a directory bound to the keyring with the derived secret only", async () => {
    // Where the keyring keeps the key, ZCode takes no secret from a private file, so only the
    // secret it derives from the platform, the home directory, and the user sealed such a value.
    const { deps } = storeDependencies(keyringKey);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, discoveredSecret), { [sourceFile]: "os\n" }),
    );

    expect(await cipher.run("decrypt", encryptV1ForTest("derived", "test-secret"))).toEqual({
      ok: true,
      value: "derived",
    });
    expect(await cipher.run("decrypt", encryptV1ForTest("from-file", fileSecret))).toEqual(
      decryptFailed,
    );
  });

  // ZCode takes the key of the keyring before it opens a value of its first format, and answers an
  // unavailable store for a directory bound to the keyring when the keyring holds no key.
  it.each<[string, Record<string, string | Error>]>([
    ["a value sealed for the keyring", { [credentialsFile]: sealedForKeyring }],
    ["its source marker", { [sourceFile]: "os\n" }],
  ])(
    "answers an unavailable store for a value of ZCode's first format in a directory bound to the keyring by %s, when the keyring holds no key",
    async (_, files) => {
      const cipher = createCredentialCipher(
        credentialsFile,
        inDirectory(storeDependencies(null).deps, files),
      );

      expect(await cipher.run("decrypt", encryptV1ForTest("kept-value", "test-secret"))).toEqual(
        storageUnavailable,
      );
    },
  );

  it("reads the key of the keyring before it opens a value of ZCode's first format in a directory bound to it", async () => {
    const { deps, asked } = storeDependencies(keyringKey);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(deps, { [sourceFile]: "os\n" }),
    );

    expect(await cipher.run("decrypt", encryptV1ForTest("derived", "test-secret"))).toEqual({
      ok: true,
      value: "derived",
    });
    expect(asked.loaded).toEqual([credentialsFile]);
  });

  it("opens a value of ZCode's first format without the keyring in a directory bound to no key", async () => {
    // ZCode makes a key for a directory bound to none, which stays a job for ZCode Desktop here, and
    // opens such a value with the secret it derives without that key.
    const { deps, asked } = storeDependencies(null);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(deps, {
        [credentialsFile]: JSON.stringify({ legacy: encryptV1ForTest("derived", "test-secret") }),
      }),
    );

    expect(await cipher.run("decrypt", encryptV1ForTest("derived", "test-secret"))).toEqual({
      ok: true,
      value: "derived",
    });
    expect(asked.loaded).toEqual([]);
  });

  it("seals and opens an empty plaintext across enc:v2:os, enc:v2:env, and enc:v1", async () => {
    const osKey = randomBytes(32);
    const osCipher = createCredentialCipher(credentialsFile, pinned(storeDependencies(osKey).deps));
    const sealedOs = await osCipher.run("encrypt", "");
    expect(sealedOs).toEqual({ ok: true, value: sealingOf("os", osKey) });
    expect(await osCipher.run("decrypt", sealedOs.ok ? sealedOs.value : "")).toEqual({
      ok: true,
      value: "",
    });

    const envCipher = createCredentialCipher(
      credentialsFile,
      withManagedSecret(storeDependencies(null).deps, discoveredSecret),
    );
    const sealedEnv = await envCipher.run("encrypt", "");
    expect(sealedEnv).toEqual({ ok: true, value: sealingOf("env", keyOfSecret(fileSecret)) });
    expect(await envCipher.run("decrypt", sealedEnv.ok ? sealedEnv.value : "")).toEqual({
      ok: true,
      value: "",
    });

    expect(await osCipher.run("decrypt", encryptV1ForTest("", "test-secret"))).toEqual({
      ok: true,
      value: "",
    });
  });

  it.each([
    ["a value under an enc prefix this cipher does not know", "enc:v9:future:abc.def.ghi"],
    ["a fingerprint that is not 24 hex digits", "enc:v2:os:not-a-fingerprint:AAAA.BBBB.CCCC"],
    ["a payload of fewer than three parts", "enc:v2:os:%fingerprint%:AAAA"],
    ["a payload the key does not open", "enc:v2:os:%fingerprint%:AAAA.BBBB.CCCC"],
  ])("reports a decrypt failure for %s", async (_, template) => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(key).deps);

    expect(
      await cipher.run("decrypt", template.replace("%fingerprint%", fingerprintOf(key))),
    ).toEqual(decryptFailed);
  });

  // Node drops characters outside base64url as it decodes, and Node 22 still takes a GCM tag of
  // four bytes, so each of these would open without ZCode's checks of the parts.
  it.each<[string, (key: Buffer) => string]>([
    [
      "a part with a character outside base64url",
      (key) => {
        const { iv, tag, text } = sealedParts(key, 12);
        return `${iv}.${tag.toString("base64url")}!.${text}`;
      },
    ],
    [
      "an authentication tag of four bytes",
      (key) => {
        const { iv, tag, text } = sealedParts(key, 12);
        return `${iv}.${tag.subarray(0, 4).toString("base64url")}.${text}`;
      },
    ],
    [
      "an IV of eight bytes",
      (key) => {
        const { iv, tag, text } = sealedParts(key, 8);
        return `${iv}.${tag.toString("base64url")}.${text}`;
      },
    ],
  ])("reports a decrypt failure for %s that the key would open", async (_, payload) => {
    const key = randomBytes(32);
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(key).deps);

    expect(await cipher.run("decrypt", `enc:v2:os:${fingerprintOf(key)}:${payload(key)}`)).toEqual(
      decryptFailed,
    );
  });

  it("reports the storage as unavailable for a value sealed for a managed secret that cannot be read", async () => {
    const { deps, asked } = storeDependencies(randomBytes(32));
    const cipher = createCredentialCipher(credentialsFile, deps);

    expect(await cipher.run("decrypt", encryptV2EnvForTest("v2-env-secret", fileSecret))).toEqual(
      storageUnavailable,
    );
    // ZCode keeps no managed secret in the keyring, so the keyring is not asked for one.
    expect(asked.loaded).toEqual([]);
  });

  it.each<[string, ManagedSecret]>([
    ["a private file it fell back to", discoveredSecret],
    ["a secret the launch names", { secret: fileSecret, configured: true }],
  ])("opens an enc:v2:env value that the managed secret from %s sealed", async (_, managed) => {
    const { deps, asked } = storeDependencies(randomBytes(32));
    const cipher = createCredentialCipher(credentialsFile, withManagedSecret(deps, managed));

    expect(await cipher.run("decrypt", encryptV2EnvForTest("v2-env-secret", fileSecret))).toEqual({
      ok: true,
      value: "v2-env-secret",
    });
    expect(asked.loaded).toEqual([]);
  });

  it("reports the storage as unavailable for an enc:v2:env value that another secret sealed", async () => {
    const { deps } = storeDependencies(null);
    const cipher = createCredentialCipher(
      credentialsFile,
      withManagedSecret(deps, discoveredSecret),
    );

    expect(
      await cipher.run("decrypt", encryptV2EnvForTest("v2-env-secret", "0".repeat(64))),
    ).toEqual(storageUnavailable);
  });

  it("reports a decrypt failure for an enc:v2:env payload that the managed secret does not open", async () => {
    const { deps } = storeDependencies(null);
    const cipher = createCredentialCipher(
      credentialsFile,
      withManagedSecret(deps, discoveredSecret),
    );

    expect(
      await cipher.run(
        "decrypt",
        `enc:v2:env:${fingerprintOf(keyOfSecret(fileSecret))}:AAAA.BBBB.CCCC`,
      ),
    ).toEqual(decryptFailed);
  });

  it("seals as enc:v2:env when the launch names the secret, and never asks the keyring", async () => {
    const named: ManagedSecret = { secret: fileSecret, configured: true };
    const { deps, asked } = storeDependencies(keyringKey);
    // ZCode puts a named secret before the keyring in a directory that is bound to it as well.
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, named), { [credentialsFile]: sealedForKeyring }),
    );

    const sealed = await cipher.run("encrypt", "secret-token-value");
    expect(sealed).toEqual({ ok: true, value: sealingOf("env", keyOfSecret(fileSecret)) });
    expect(await cipher.run("decrypt", sealed.ok ? sealed.value : "")).toEqual({
      ok: true,
      value: "secret-token-value",
    });
    expect(asked.loaded).toEqual([]);
  });

  it("seals as enc:v2:env with the private file while the directory is bound to no keyring key", async () => {
    const { deps, asked } = storeDependencies(keyringKey);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, discoveredSecret), { [credentialsFile]: sealedForFile }),
    );

    const sealed = await cipher.run("encrypt", "secret-token-value");
    expect(sealed).toEqual({ ok: true, value: sealingOf("env", keyOfSecret(fileSecret)) });
    // ZCode puts the file before the keyring in such a directory, so a key in the keyring is not read.
    expect(asked.loaded).toEqual([]);
  });

  it.each<[string, Record<string, string | Error>]>([
    ["alone", { [sourceFile]: "os\n" }],
    [
      "beside a value sealed for the keyring",
      { [sourceFile]: "os\n", [credentialsFile]: sealedForKeyring },
    ],
  ])(
    "seals as enc:v2:os in a directory bound to the keyring by its source marker %s",
    async (_, files) => {
      const { deps } = storeDependencies(keyringKey);
      const cipher = createCredentialCipher(
        credentialsFile,
        inDirectory(withManagedSecret(deps, discoveredSecret), files),
      );

      const sealed = await cipher.run("encrypt", "secret-token-value");
      expect(sealed).toEqual({ ok: true, value: sealingOf("os", keyringKey) });
    },
  );

  // ZCode writes the marker before it seals with the key of the keyring, and refuses to write a new
  // enc:v2:os value into a directory without one. The plugin writes no file of ZCode.
  it.each<[string, Record<string, string | Error>]>([
    [
      "bound to the keyring by a value sealed for it alone",
      { [credentialsFile]: sealedForKeyring },
    ],
    ["bound to no key at all", {}],
  ])(
    "answers an unavailable store for sealing with the key of the keyring in a directory %s",
    async (_, files) => {
      const { deps, asked } = storeDependencies(keyringKey);
      const warnings: string[] = [];
      const cipher = createCredentialCipher(credentialsFile, inDirectory(deps, files), (message) =>
        warnings.push(message),
      );

      expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
      // Nobody is asked to unlock the keyring for a value ZCode would not write.
      expect(asked.loaded).toEqual([]);
      expect(warnings).toEqual([
        "ZCode answers an unavailable store, so this cipher does: The directory of the credentials file has no credential-source marker, and ZCode writes no new value sealed with the key of the OS keyring without one. ZCode Desktop writes the marker when it opens the credentials.",
      ]);
      expect(await cipher.run("decrypt", encryptV2OsForTest("kept-value", keyringKey))).toEqual({
        ok: true,
        value: "kept-value",
      });
    },
  );

  // ZCode answers an unavailable store for each of these directories, whatever key the keyring
  // holds. It never writes a value of another source beside the values that are already there.
  it.each<[string, ManagedSecretResolution, Record<string, string | Error>, string]>([
    [
      "whose source marker names a source other than the keyring",
      discoveredSecret,
      { [sourceFile]: "file\n" },
      "The file credential-source next to the credentials file names a source other than the OS keyring",
    ],
    [
      "whose source marker cannot be read",
      discoveredSecret,
      { [sourceFile]: unreadable("EACCES") },
      "The file credential-source next to the credentials file cannot be read: EACCES",
    ],
    [
      "whose credentials file cannot be read",
      discoveredSecret,
      { [credentialsFile]: unreadable("EACCES") },
      "The credentials file cannot be read: EACCES",
    ],
    [
      "that holds values a managed secret sealed, with no secret to be found",
      null,
      { [credentialsFile]: sealedForFile },
      "The credentials file holds values that a managed secret sealed, and ZCode finds none",
    ],
    [
      "bound to no key of the keyring, beside a private file that is no secret ZCode takes",
      refusedDiscoveredFile,
      {},
      "The file credential-secret next to the credentials file is no secret ZCode takes",
    ],
  ])("answers an unavailable store in a directory %s", async (_, managed, files, reason) => {
    const { deps, asked } = storeDependencies(keyringKey);
    const warnings: string[] = [];
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, managed), files),
      (message) => warnings.push(message),
    );

    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
    expect(await cipher.run("decrypt", encryptV2EnvForTest("kept-value", fileSecret))).toEqual(
      storageUnavailable,
    );
    // ZCode takes its key before it opens a value of its first format as well.
    expect(await cipher.run("decrypt", encryptV1ForTest("kept-value", "test-secret"))).toEqual(
      storageUnavailable,
    );
    // The keyring is not asked for a directory ZCode refuses, so nobody is asked to unlock it.
    expect(asked.loaded).toEqual([]);
    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
    // A person who finds a store unavailable needs the reason, and one warning names it.
    expect(warnings).toEqual([
      `ZCode answers an unavailable store, so this cipher does: ${reason}`,
    ]);
  });

  // ZCode decides the secret a launch names before it looks at the directory, so what it refuses
  // there refuses a directory that holds a value the keyring key sealed as well.
  it.each<[string, ManagedSecretRefusal]>([
    [
      "a file the launch names that holds no secret",
      {
        refused: "The file ZCODE_CREDENTIAL_SECRET_FILE names holds no managed secret",
        configured: true,
      },
    ],
    ["a launch that names the secret both ways", refusedBothWays],
  ])(
    "answers an unavailable store for %s, even for a value the keyring key sealed",
    async (_, managed) => {
      const { deps, asked } = storeDependencies(keyringKey);
      const warnings: string[] = [];
      const cipher = createCredentialCipher(
        credentialsFile,
        inDirectory(withManagedSecret(deps, managed), { [credentialsFile]: sealedForKeyring }),
        (message) => warnings.push(message),
      );

      expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
      expect(await cipher.run("decrypt", encryptV2OsForTest("kept-value", keyringKey))).toEqual(
        storageUnavailable,
      );
      expect(asked.loaded).toEqual([]);
      // A person who finds a store unavailable needs the reason, and one warning names it.
      expect(warnings).toEqual([
        `ZCode answers an unavailable store, so this cipher does: ${managed.refused}`,
      ]);
    },
  );

  // ZCode asks for the private file of a directory only while no key of the keyring binds it, so
  // a file it refuses changes nothing in a directory bound to the keyring.
  it.each<[string, Record<string, string | Error>]>([
    ["a value sealed for the keyring", { [credentialsFile]: sealedForKeyring }],
    ["its source marker", { [sourceFile]: "os\n" }],
  ])(
    "takes the key of the keyring in a directory bound to it by %s, beside a private file ZCode refuses",
    async (_, files) => {
      const { deps, asked } = storeDependencies(keyringKey);
      const warnings: string[] = [];
      const cipher = createCredentialCipher(
        credentialsFile,
        inDirectory(withManagedSecret(deps, refusedDiscoveredFile), files),
        (message) => warnings.push(message),
      );

      expect(await cipher.run("decrypt", encryptV2OsForTest("kept-value", keyringKey))).toEqual({
        ok: true,
        value: "kept-value",
      });
      expect(asked.loaded).toEqual([credentialsFile]);
      expect(warnings).toEqual([]);
    },
  );

  // ZCode takes one key for a credentials file, and refuses a value that names another source.
  it.each<[string, ManagedSecretResolution, Record<string, string | Error>, string]>([
    [
      "an enc:v2:env value in a directory bound to the keyring",
      discoveredSecret,
      { [sourceFile]: "os\n" },
      encryptV2EnvForTest("kept-value", fileSecret),
    ],
    [
      "an enc:v2:os value under a secret the launch names",
      { secret: fileSecret, configured: true },
      {},
      encryptV2OsForTest("kept-value", keyringKey),
    ],
  ])("answers an unavailable store for %s", async (_, managed, files, value) => {
    const { deps, asked } = storeDependencies(keyringKey);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, managed), files),
    );

    expect(await cipher.run("decrypt", value)).toEqual(storageUnavailable);
    expect(asked.loaded).toEqual([]);
  });

  it("reports the storage as unavailable for sealing a directory bound to the keyring when the keyring holds no key", async () => {
    const { deps } = storeDependencies(null);
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(withManagedSecret(deps, discoveredSecret), { [sourceFile]: "os\n" }),
    );

    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
  });

  it("reports the storage as unavailable for sealing when there is no key and no managed secret", async () => {
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(null).deps);

    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
  });

  // ZCode Desktop makes a new key when it resets a store. A value sealed with the key that was
  // read before that opens for nobody once the keyring no longer holds it.
  it("seals with the key the keyring holds now when the file names a key other than the one it read before", async () => {
    const replacedKey = randomBytes(32);
    const currentKey = randomBytes(32);
    const { deps, asked } = storeDependencies(replacedKey, { reload: () => currentKey });
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(deps, {
        [sourceFile]: "os\n",
        [credentialsFile]: JSON.stringify({
          kept: encryptV2OsForTest("kept-value", currentKey),
        }),
      }),
    );

    const sealed = await cipher.run("encrypt", "secret-token-value");

    expect(sealed).toEqual({ ok: true, value: sealingOf("os", currentKey) });
    expect(asked.loaded).toEqual([credentialsFile, credentialsFile]);
    expect(asked.reloaded).toBe(1);
  });

  // ZCode Desktop writes another generation when it resets a store, and keeps no key it read before
  // that. A value sealed with that key opens for nobody after the reset.
  it("seals with the key the keyring holds now once ZCode reset the directory since the key was read", async () => {
    const readBefore = randomBytes(32);
    const madeAfterwards = randomBytes(32);
    let generation = "";
    let password = readBefore.toString("base64url");
    const fake = fakeSources({
      password: () => password,
      recoveryGeneration: () => generation,
    });
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(dependencies(fake), { [sourceFile]: "os\n" }),
    );
    expect(await cipher.run("decrypt", encryptV2OsForTest("kept-value", readBefore))).toEqual({
      ok: true,
      value: "kept-value",
    });

    // ZCode emptied the file and left the directory pinned, for the key of the next sign-in.
    generation = "generation-of-the-reset";
    password = madeAfterwards.toString("base64url");

    const sealed = await cipher.run("encrypt", "secret-token-value");

    expect(sealed).toEqual({ ok: true, value: sealingOf("os", madeAfterwards) });
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("seals with the new key when encryption joins a read started before a reset", async () => {
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    const oldRead = deferred<string | null>();
    let generation = "";
    const fake = fakeSources({
      read: () =>
        generation === "" ? oldRead.promise : Promise.resolve(newKey.toString("base64url")),
      recoveryGeneration: () => generation,
    });
    const memory = freshMemory();
    const first = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const second = createDefaultCredentialStoreDependencies({}, installation, fake.sources, memory);
    const cipher = createCredentialCipher(credentialsFile, pinned(second));

    const pending = first.loadOsKey(credentialsFile);
    generation = "reset";
    const sealed = cipher.run("encrypt", "secret-token-value");
    oldRead.settle(oldKey.toString("base64url"));

    expect(await sealed).toEqual({ ok: true, value: sealingOf("os", newKey) });
    expect(await pending).toEqual(newKey);
    expect(fake.asked.constructed).toHaveLength(2);
  });

  it("reports the storage as unavailable for sealing when the file names another key and the keyring cannot be read again", async () => {
    const { deps, asked } = storeDependencies(randomBytes(32), { reload: () => null });
    const cipher = createCredentialCipher(
      credentialsFile,
      inDirectory(deps, {
        [sourceFile]: "os\n",
        [credentialsFile]: JSON.stringify({
          kept: encryptV2OsForTest("kept-value", randomBytes(32)),
        }),
      }),
    );

    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
    expect(asked.reloaded).toBe(1);
  });

  it("reports the storage as unavailable for a value sealed with a key the keyring does not hold", async () => {
    const key = randomBytes(32);
    const { deps, asked } = storeDependencies(key);
    const cipher = createCredentialCipher(credentialsFile, deps);

    expect(
      await cipher.run("decrypt", `enc:v2:os:${fingerprintOf(randomBytes(32))}:AAAA.BBBB.CCCC`),
    ).toEqual(storageUnavailable);
    expect(asked.reloaded).toBe(1);
  });

  it("reports the storage as unavailable when the keyring holds no key", async () => {
    const cipher = createCredentialCipher(credentialsFile, storeDependencies(null).deps);

    expect(
      await cipher.run("decrypt", encryptV2OsForTest("secret-token-value", randomBytes(32))),
    ).toEqual(storageUnavailable);
    expect(await cipher.run("encrypt", "secret-token-value")).toEqual(storageUnavailable);
    expect(await cipher.run("decrypt", "plain-value")).toEqual({ ok: true, value: "plain-value" });
  });

  it("answers only once the keyring has answered", async () => {
    const key = randomBytes(32);
    const read = deferred<Buffer | null>();
    const { deps } = storeDependencies(key, { load: () => read.promise });
    const cipher = createCredentialCipher(credentialsFile, pinned(deps));

    let answered = false;
    const running = cipher.run("encrypt", "secret-token-value").then((result) => {
      answered = true;
      return result;
    });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(answered).toBe(false);

    read.settle(key);
    const sealed = await running;
    expect(sealed.ok && decryptV2OsValue(sealed.value, key)).toBe("secret-token-value");
  });
});
