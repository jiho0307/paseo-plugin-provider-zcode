import { readFileSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { z } from "zod";

// The file in which ZCode keeps the secret of a directory that has no key in the OS keyring.
const CREDENTIAL_SECRET_FILE = "credential-secret";
// The length ZCode asks of its managed secret, in bytes.
const MANAGED_SECRET_MIN_BYTES = 32;
const MANAGED_SECRET_MAX_BYTES = 4096;

/** The variables by which a launch names the managed secret instead of that file. */
export const MANAGED_SECRET_KEYS: readonly string[] = [
  "ZCODE_CREDENTIAL_SECRET",
  "ZCODE_CREDENTIAL_SECRET_FILE",
];

const errnoSchema = z.object({ code: z.string() });

export function isEnoent(error: unknown): boolean {
  const parsed = errnoSchema.safeParse(error);
  return parsed.success && parsed.data.code === "ENOENT";
}

function failureOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
export interface RefusedDirectory {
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

export function localSecretFile(filePath: string): PrivateSecretFile | null {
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
  if (!stats.isFile() || stats.size > MANAGED_SECRET_MAX_BYTES) {
    return { isFile: stats.isFile(), mode: stats.mode, content: "" };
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

export function resolveManagedSecret(
  filePath: string,
  env: Readonly<Record<string, string | undefined>>,
  readSecretFile: (secretPath: string) => PrivateSecretFile | null,
  platform: NodeJS.Platform,
): ManagedSecretResolution {
  const named = env.ZCODE_CREDENTIAL_SECRET;
  const namedFile = env.ZCODE_CREDENTIAL_SECRET_FILE;
  // ZCode refuses a launch that names the secret both ways.
  if (named && namedFile) {
    return {
      refused: "ZCODE_CREDENTIAL_SECRET and ZCODE_CREDENTIAL_SECRET_FILE name the secret both ways",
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
    file = readSecretFile(secretPath);
  } catch (error) {
    // ZCode refuses a file it cannot look at, and takes none from one that is absent.
    return {
      refused: `The managed secret of ZCode cannot be read: ${failureOf(error)}`,
      configured: Boolean(namedFile),
    };
  }
  const secret = secretFromFile(file, Boolean(namedFile), platform);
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
        refused: "The file credential-secret next to the credentials file is no secret ZCode takes",
        configured: false,
      };
}
