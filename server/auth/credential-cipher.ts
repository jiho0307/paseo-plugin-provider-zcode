import {
  decryptV1Value,
  decryptV2EnvValue,
  decryptV2OsValue,
  encryptV2Sealed,
  keyFingerprint,
  legacyKeys,
  sealedHeader,
  V1_PREFIX,
  V2_OS_PREFIX,
  V2_PREFIX,
  v2Fingerprint,
  type SealedHeader,
} from "./credential-crypto";
import {
  keyForFingerprint,
  readCredentialRecord,
  resolveKeySource,
  type CredentialStoreDependencies,
} from "./credential-store";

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

/** The opened value, or the failure ZCode reports for a payload that the key does not open. */
function opened(decrypt: () => string): CredentialCipherResult {
  try {
    return { ok: true, value: decrypt() };
  } catch {
    return decryptFailed;
  }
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
      // ZCode writes the marker before it seals with the key of the keyring, and its writer refuses
      // a new enc:v2:os value without one. The plugin writes no file of ZCode, so it seals none.
      if (!source.pinned) {
        return unavailableFor(
          "The directory of the credentials file has no credential-source marker, and ZCode writes no new value sealed with the key of the OS keyring without one. ZCode Desktop writes the marker when it opens the credentials.",
        );
      }
      // The cipher creates no key, so a directory that holds none stays a job for ZCode Desktop.
      const osKey = await keyForSealing(filePath, deps);
      return osKey ? { ok: true, value: encryptV2Sealed(value, "os", osKey) } : storageUnavailable;
    },
  };
}
