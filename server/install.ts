import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

const ENTRY_PATTERN = /\.(?:cjs|mjs|js)$/u;
const MACOS_SYSTEM_BUNDLE = "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";
const LINUX_CANDIDATES = [
  "/opt/ZCode/resources/glm/zcode.cjs",
  "/usr/share/zcode/resources/glm/zcode.cjs",
  "/usr/lib/zcode/glm/zcode.cjs",
] as const;
// ZCode's `install.sh`, and a build from source installed the same way, keep the entry, its
// provider config, and its modules in `agent/`, where Desktop keeps the entry alone in `glm/`.
const INSTALL_SCRIPT_ENTRY_DIR = "agent";
const INSTALL_SCRIPT_ENTRY = ".zcode/runtime/current/agent/zcode.cjs";

export type WindowsRegistryRoot = "HKCU" | "HKLM";

// electron-builder derives this key from the appId `dev.zcode.app`. The official installer writes
// `InstallLocation` there, so the key survives an upgrade and filters out ZCode Preview by itself.
const WINDOWS_INSTALL_KEY = "Software\\268ce9e6-a30b-5890-ad18-d4b3ebba5377";
const WINDOWS_REGISTRY_ROOTS: readonly WindowsRegistryRoot[] = ["HKCU", "HKLM"];
const REG_EXPORT_TIMEOUT_MS = 5_000;
// reg.exe writes a file it exports as UTF-16LE with a byte order mark, in every system locale.
const REG_FILE_BOM = Buffer.from([0xff, 0xfe]);
// The file writes a backslash of a path twice.
const REG_FILE_LOCATION_PATTERN = /^"InstallLocation"="((?:\\\\|[^"\\\r\n])*)"\r?$/mu;

export interface ZCodeInstallation {
  /** The directory that holds `glm`, `config`, `app.asar`, and `app.asar.unpacked`. */
  root: string;
  entry: string;
  builtinConfigPath: string;
  /** Undefined for the layout of the install script, which has no Desktop archive. */
  appAsarPath: string | undefined;
  unpackedNodeModulesDir: string;
}

export interface ZCodeInstallSources {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  homedir: string;
  exists(path: string): boolean;
  /**
   * The directory that the registry of `root` names, or undefined when the key or the value is
   * absent or cannot be read.
   */
  readInstallLocation(root: WindowsRegistryRoot): string | undefined;
}

export interface ZCodeInstallSearch {
  installation: ZCodeInstallation | undefined;
  /** Every entry path that was checked, in priority order and without repeats. */
  candidates: readonly string[];
}

export function installationFromEntry(entry: string, platform: NodeJS.Platform): ZCodeInstallation {
  const { basename, dirname, join, resolve } = platform === "win32" ? win32 : posix;
  const entryPath = resolve(entry);
  const entryDir = dirname(entryPath);
  const root = dirname(entryDir);
  if (basename(entryDir) === INSTALL_SCRIPT_ENTRY_DIR) {
    return {
      root,
      entry: entryPath,
      builtinConfigPath: join(entryDir, "provider", "zcode-builtin.json"),
      appAsarPath: undefined,
      unpackedNodeModulesDir: join(entryDir, "node_modules"),
    };
  }
  return {
    root,
    entry: entryPath,
    builtinConfigPath: join(root, "config", "provider", "zcode-builtin.json"),
    appAsarPath: join(root, "app.asar"),
    unpackedNodeModulesDir: join(root, "app.asar.unpacked", "node_modules"),
  };
}

export function entryFromArgs(argv: readonly string[]): string | undefined {
  return argv.find((arg) => ENTRY_PATTERN.test(arg));
}

function entryCandidates(sources: ZCodeInstallSources): string[] {
  const { join } = sources.platform === "win32" ? win32 : posix;
  switch (sources.platform) {
    case "darwin":
      return [
        MACOS_SYSTEM_BUNDLE,
        join(sources.homedir, "Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"),
      ];
    case "win32": {
      const candidates: string[] = [];
      const { LOCALAPPDATA, ProgramFiles } = sources.env;
      if (LOCALAPPDATA) {
        candidates.push(join(LOCALAPPDATA, "Programs", "ZCode", "resources", "glm", "zcode.cjs"));
      }
      if (ProgramFiles) {
        candidates.push(join(ProgramFiles, "ZCode", "resources", "glm", "zcode.cjs"));
      }
      return candidates;
    }
    // Every other platform gets the Linux layouts: the registration always needs an entry.
    default:
      return [...LINUX_CANDIDATES, join(sources.homedir, INSTALL_SCRIPT_ENTRY)];
  }
}

/** The installation that a launch runs, or undefined when no argument names an entry. */
export function installationFromLaunch(
  launch: ProviderLaunch,
  platform: NodeJS.Platform,
): ZCodeInstallation | undefined {
  const entry = entryFromArgs([launch.command, ...launch.args]);
  return entry === undefined ? undefined : installationFromEntry(entry, platform);
}

/**
 * The install directory of a file that `reg export` wrote, or undefined when the file is not one
 * or names none. reg.exe names no code page for what it writes to a pipe, so the value is taken
 * from a file it exports, which is Unicode in every system locale.
 */
export function installLocationFromRegFile(file: Buffer): string | undefined {
  if (!file.subarray(0, 2).equals(REG_FILE_BOM)) {
    return undefined;
  }
  const location = REG_FILE_LOCATION_PATTERN.exec(file.subarray(2).toString("utf16le"))?.[1];
  return location?.replace(/\\\\/gu, "\\");
}

export function searchZCodeInstallation(sources: ZCodeInstallSources): ZCodeInstallSearch {
  const candidates: string[] = [];
  const seen = new Set<string>();

  function check(candidate: string): ZCodeInstallation | undefined {
    const key = candidate.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(candidate);
    }
    return sources.exists(candidate)
      ? installationFromEntry(candidate, sources.platform)
      : undefined;
  }

  for (const candidate of entryCandidates(sources)) {
    const installation = check(candidate);
    if (installation) return { installation, candidates };
  }
  if (sources.platform !== "win32") return { installation: undefined, candidates };

  // The registry matters only for a directory chosen in the installer, which the fixed paths miss.
  for (const root of WINDOWS_REGISTRY_ROOTS) {
    const location = sources.readInstallLocation(root);
    if (!location) continue;
    const installation = check(win32.join(location, "resources", "glm", "zcode.cjs"));
    if (installation) return { installation, candidates };
  }
  return { installation: undefined, candidates };
}

let localSources: ZCodeInstallSources | undefined;

export function localZCodeInstallSources(): ZCodeInstallSources {
  // One object for the process, because what the sources find is remembered per object.
  localSources ??= {
    platform: process.platform,
    env: process.env,
    homedir: homedir(),
    // Windows grants X_OK only to files that carry a POSIX execute bit, so presence is the check.
    exists: existsSync,
    readInstallLocation: readLocalInstallLocation,
  };
  return localSources;
}

const detections = new WeakMap<ZCodeInstallSources, ZCodeInstallSearch>();

/** What the sources find, searched once because a process sees one layout. */
export function detectZCodeInstallation(sources = localZCodeInstallSources()): ZCodeInstallSearch {
  let detection = detections.get(sources);
  if (detection === undefined) {
    detection = searchZCodeInstallation(sources);
    detections.set(sources, detection);
  }
  return detection;
}

/** The installation that a launch runs, or else the one found on this machine. */
export function installationForLaunch(
  launch: ProviderLaunch | undefined,
  sources = localZCodeInstallSources(),
): ZCodeInstallation | undefined {
  return (
    (launch && installationFromLaunch(launch, sources.platform)) ??
    detectZCodeInstallation(sources).installation
  );
}

/**
 * How the install key of one root is exported to a file. reg.exe is named by its path, because a
 * name without a directory is looked up in the working directory of the process before System32.
 */
export function regExportCommand(
  root: WindowsRegistryRoot,
  file: string,
  systemRoot: string | undefined,
): { command: string; args: string[] } {
  return {
    command: win32.join(systemRoot?.trim() || "C:\\Windows", "System32", "reg.exe"),
    args: ["export", `${root}\\${WINDOWS_INSTALL_KEY}`, file, "/y"],
  };
}

function readLocalInstallLocation(root: WindowsRegistryRoot): string | undefined {
  let directory: string | undefined;
  try {
    directory = mkdtempSync(join(tmpdir(), "paseo-zcode-registry-"));
    const file = join(directory, "install-location.reg");
    const { command, args } = regExportCommand(root, file, process.env.SystemRoot);
    execFileSync(command, args, {
      timeout: REG_EXPORT_TIMEOUT_MS,
      windowsHide: true,
      // reg.exe reports an absent key on stderr, which would otherwise reach the daemon log.
      stdio: "ignore",
    });
    return installLocationFromRegFile(readFileSync(file));
  } catch {
    // reg.exe exits with code 1 when the key is absent. Nothing found leaves the fixed locations.
    return undefined;
  } finally {
    if (directory !== undefined) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // A scanner may still hold the file. A directory left in the temp folder costs nothing,
        // while an error here would fail the registration of the provider.
      }
    }
  }
}
