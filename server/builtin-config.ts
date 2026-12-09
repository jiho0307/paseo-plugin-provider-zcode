import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join, posix, win32 } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { builtinProviderConfigSchema } from "./auth/provider-config";
import { zcodeDataBaseDir } from "./data-base-dir";
import { installationFromLaunch, type ZCodeInstallation } from "./install";

const INFO_PLIST_VERSION_PATTERN =
  /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u;
const releaseRevisionSchema = z.object({ revision: z.int().nonnegative() });
const cachedReleaseSchema = builtinProviderConfigSchema.extend({
  schemaVersion: z.literal(1),
  revision: releaseRevisionSchema.shape.revision,
  config: builtinProviderConfigSchema.shape.config.unwrap().required(),
});
const asarHeaderSchema = z.object({
  files: z.object({
    "package.json": z.object({ offset: z.string().regex(/^\d+$/), size: z.int().positive() }),
  }),
});
const versionSchema = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/) });

export class MissingZCodeEntryError extends Error {
  constructor() {
    super(
      "The ZCode launch names no JavaScript entry such as zcode.cjs. Set agents.providers.zcode.command to run zcode.cjs with node, or set ZCODE_BUILTIN_PROVIDER_CONFIG_FILE in agents.providers.zcode.env",
    );
    this.name = "MissingZCodeEntryError";
  }
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The app version that macOS keeps beside the resources of a bundle. */
export function desktopVersionFromInfoPlist(text: string | undefined): string | undefined {
  const version = INFO_PLIST_VERSION_PATTERN.exec(text ?? "")?.[1]?.trim();
  return versionSchema.safeParse({ version }).data?.version;
}

export interface DesktopBundleSources {
  /** The UTF-8 text of a file, or undefined when it cannot be read. */
  read(path: string): string | undefined;
  /** Exactly `length` bytes of the file from `position`, or undefined when they cannot be read. */
  readBytes(path: string, position: number, length: number): Buffer | undefined;
}

/** The size and the modification time of a file, which change when it is written. */
export interface FileState {
  size: number;
  mtimeMs: number;
}

function desktopVersionFromPackageJson(text: string | undefined): string | undefined {
  return versionSchema.safeParse(parseJson(text)).data?.version;
}

/** package.json taken out of the archive, for a runtime whose fs leaves an .asar file a file. */
function desktopVersionFromArchive(
  archive: string,
  sources: DesktopBundleSources,
): string | undefined {
  const prefix = sources.readBytes(archive, 0, 16);
  if (!prefix) return undefined;
  const headerSize = prefix.readUInt32LE(4);
  const jsonSize = prefix.readUInt32LE(12);
  if (headerSize < 8 || jsonSize > headerSize - 8 || jsonSize > 16 * 1024 * 1024) {
    return undefined;
  }
  const header = sources.readBytes(archive, 16, jsonSize);
  const parsed = asarHeaderSchema.safeParse(parseJson(header?.toString("utf8")));
  if (!header || !parsed.success) return undefined;
  const { offset, size } = parsed.data.files["package.json"];
  if (size > 1024 * 1024) return undefined;
  const metadata = sources.readBytes(archive, 8 + headerSize + Number(offset), size);
  return desktopVersionFromPackageJson(metadata?.toString("utf8"));
}

/** The version from a file read whole, where the runtime reads into the archive as a directory. */
function versionBesideTheArchive(
  installation: ZCodeInstallation,
  sources: DesktopBundleSources,
): string | undefined {
  const plistVersion = desktopVersionFromInfoPlist(
    sources.read(join(dirname(installation.root), "Info.plist")),
  );
  if (plistVersion) return plistVersion;
  // Electron treats an .asar archive as a directory: it reads the files inside and cannot open the
  // archive as a file. Node does the opposite.
  return desktopVersionFromPackageJson(
    sources.read(join(installation.appAsarPath, "package.json")),
  );
}

/**
 * The version of the app that owns an installation. The headless CLI reports its own version;
 * Desktop scopes its cache by the app package version.
 *
 * The version is read from the installation, and what its archive said is remembered for as long
 * as the archive stays as it is. ZCode writes the archive when it updates. Opening it costs tens
 * of milliseconds on a runtime that cannot look into it as a directory, and it is asked for on
 * every catalogue lookup and connection. An archive that holds no version is not remembered,
 * since one being written may hold it a moment later.
 */
export function createDesktopVersionReader(
  sources: DesktopBundleSources & {
    /** The size and modification time of a file, or undefined when they cannot be looked at. */
    state(path: string): FileState | undefined;
  },
): (installation: ZCodeInstallation) => string | undefined {
  const remembered = new Map<string, FileState & { version: string }>();
  return function desktopVersion(installation: ZCodeInstallation): string | undefined {
    const beside = versionBesideTheArchive(installation, sources);
    if (beside) return beside;
    const state = sources.state(installation.appAsarPath);
    const known = state ? remembered.get(installation.appAsarPath) : undefined;
    if (known && state && known.size === state.size && known.mtimeMs === state.mtimeMs) {
      return known.version;
    }
    const version = desktopVersionFromArchive(installation.appAsarPath, sources);
    if (version && state) {
      if (remembered.size >= 32 && !remembered.has(installation.appAsarPath)) {
        const oldest = remembered.keys().next().value;
        if (oldest !== undefined) remembered.delete(oldest);
      }
      remembered.set(installation.appAsarPath, { ...state, version });
    } else {
      remembered.delete(installation.appAsarPath);
    }
    return version;
  };
}

function fileState(path: string): FileState | undefined {
  try {
    const { size, mtimeMs } = statSync(path);
    return { size, mtimeMs };
  } catch {
    return undefined;
  }
}

function readBytes(path: string, position: number, length: number): Buffer | undefined {
  try {
    const file = openSync(path, "r");
    try {
      const bytes = Buffer.alloc(length);
      return readSync(file, bytes, 0, length, position) === length ? bytes : undefined;
    } finally {
      closeSync(file);
    }
  } catch {
    return undefined;
  }
}

/**
 * The origin of the ZCode API that a launch names, as the process of ZCode resolves it from its
 * environment: a base URL, then an endpoint origin, then that of the environment ZCode runs in.
 */
export function zcodeApiOrigin(env: ProviderLaunch["env"]): string | undefined {
  const scoped =
    env.ZCODE_ENV?.trim().toLowerCase() === "test"
      ? env.ZCODE_TEST_BASE_URL
      : env.ZCODE_PRODUCTION_BASE_URL;
  try {
    const url = new URL(
      env.ZCODE_BASE_URL?.trim() ||
        env.ZCODE_ENDPOINT_ORIGIN?.trim() ||
        scoped?.trim() ||
        "https://zcode.z.ai",
    );
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function endpointKey(env: ProviderLaunch["env"]): string | undefined {
  const origin = zcodeApiOrigin(env);
  return origin
    ? `endpoint-${createHash("sha256").update(origin).digest("hex").slice(0, 32)}`
    : undefined;
}

function cachePlatform(sources: BuiltinConfigSources): string {
  // ZCode names the Windows platform `windows` in this directory, not `win32`.
  const target = sources.platform === "win32" ? "windows" : sources.platform;
  const arch =
    sources.arch === "arm64" ? "aarch64" : sources.arch === "x64" ? "x86_64" : sources.arch;
  return `${target}-${arch}`;
}

export interface BuiltinConfigSources {
  platform: NodeJS.Platform;
  arch: string;
  read(path: string): string | undefined;
  desktopVersion(installation: ZCodeInstallation): string | undefined;
}

export interface BuiltinConfig {
  path: string;
  revision: number | undefined;
  /** The version of the Desktop app that owns the bundle, when the entry belongs to one. */
  appVersion?: string;
  cachedContent?: string;
}

export const localBuiltinConfigSources: BuiltinConfigSources = {
  platform: process.platform,
  arch: process.arch,
  read: readText,
  desktopVersion: createDesktopVersionReader({ read: readText, readBytes, state: fileState }),
};

export function resolveBuiltinConfig(
  launch: ProviderLaunch,
  sources = localBuiltinConfigSources,
): BuiltinConfig {
  const explicit = launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim() || undefined;
  const installation = installationFromLaunch(launch, sources.platform);
  const path = explicit ?? installation?.builtinConfigPath;
  if (path === undefined) throw new MissingZCodeEntryError();
  const raw = parseJson(sources.read(path));
  const revision = releaseRevisionSchema.safeParse(raw).data?.revision;
  const baseline = { path, revision };
  // Only a Desktop bundle carries the app version that scopes the cache and labels requests.
  if (!installation) return baseline;
  const version = sources.desktopVersion(installation);
  if (!version) return baseline;
  const desktop = { ...baseline, appVersion: version };

  // An explicit path is the user's choice, so no cache replaces it.
  const endpoint = endpointKey(launch.env);
  if (explicit || !endpoint) return desktop;

  const pathOps = sources.platform === "win32" ? win32 : posix;
  const cachedPath = pathOps.join(
    zcodeDataBaseDir(launch.env, pathOps),
    ".zcode",
    "v2",
    "runtime",
    "provider",
    cachePlatform(sources),
    version,
    endpoint,
    "zcode-builtin.json",
  );
  const cachedContent = sources.read(cachedPath);
  if (cachedContent === undefined) return desktop;
  const cached = cachedReleaseSchema.safeParse(parseJson(cachedContent));
  const bundled = cachedReleaseSchema.safeParse(raw);
  if (!cached.success || (bundled.success && cached.data.revision <= bundled.data.revision)) {
    return desktop;
  }
  return {
    path: cachedPath,
    revision: cached.data.revision,
    appVersion: version,
    cachedContent,
  };
}
