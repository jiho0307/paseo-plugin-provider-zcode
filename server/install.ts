import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

const ENTRY_PATTERN = /\.(?:cjs|mjs|js)$/u;
const MACOS_SYSTEM_BUNDLE = "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";
const LINUX_CANDIDATES = [
  "/opt/ZCode/resources/glm/zcode.cjs",
  "/usr/share/zcode/resources/glm/zcode.cjs",
  "/usr/lib/zcode/glm/zcode.cjs",
] as const;

export type WindowsRegistryRoot = "HKCU" | "HKLM";

// electron-builder derives this key from the appId `dev.zcode.app`. The official installer writes
// `InstallLocation` there, so the key survives an upgrade and filters out ZCode Preview by itself.
const WINDOWS_INSTALL_KEY = "Software\\268ce9e6-a30b-5890-ad18-d4b3ebba5377";
const WINDOWS_REGISTRY_ROOTS: readonly WindowsRegistryRoot[] = ["HKCU", "HKLM"];
const REG_QUERY_TIMEOUT_MS = 5_000;
const REG_VALUE_PATTERN = /^\s*InstallLocation\s+REG_SZ\s+(.*?)\s*$/u;
// reg.exe writes the ANSI code page of the system locale, not UTF-8.
const REG_OUTPUT_LABELS = ["utf-8", "windows-949", "gbk", "shift_jis", "big5", "windows-1252"];

export interface ZCodeInstallation {
  /** The directory that holds `glm`, `config`, `app.asar`, and `app.asar.unpacked`. */
  root: string;
  entry: string;
  builtinConfigPath: string;
  appAsarPath: string;
  unpackedNodeModulesDir: string;
}

export interface ZCodeInstallSources {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  homedir: string;
  exists(path: string): boolean;
  /** The raw `reg.exe query` bytes for `InstallLocation`, or undefined when they cannot be read. */
  readInstallLocation(root: WindowsRegistryRoot): Buffer | undefined;
}

export interface ZCodeInstallSearch {
  installation: ZCodeInstallation | undefined;
  /** Every entry path that was checked, in priority order and without repeats. */
  candidates: readonly string[];
}

export function installationFromEntry(entry: string, platform: NodeJS.Platform): ZCodeInstallation {
  const { dirname, join, resolve } = platform === "win32" ? win32 : posix;
  const entryPath = resolve(entry);
  const root = dirname(dirname(entryPath));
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
      return [...LINUX_CANDIDATES];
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
 * Every directory that `reg.exe` reported, once per distinct decoding. A label is used only when
 * it accepts all the bytes, so a directory in the system code page yields one real candidate
 * next to a few unreadable ones, and existence picks the real one.
 */
function installLocationsFromRegOutput(output: Buffer): string[] {
  const locations = new Set<string>();
  for (const label of REG_OUTPUT_LABELS) {
    let text: string;
    try {
      text = new TextDecoder(label, { fatal: true }).decode(output);
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      const location = REG_VALUE_PATTERN.exec(line)?.[1];
      if (location) {
        locations.add(location);
        break;
      }
    }
  }
  return [...locations];
}

export function searchZCodeInstallation(sources: ZCodeInstallSources): ZCodeInstallSearch {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const check = (candidate: string): ZCodeInstallation | undefined => {
    const key = candidate.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(candidate);
    }
    return sources.exists(candidate)
      ? installationFromEntry(candidate, sources.platform)
      : undefined;
  };

  for (const candidate of entryCandidates(sources)) {
    const installation = check(candidate);
    if (installation) return { installation, candidates };
  }
  if (sources.platform !== "win32") return { installation: undefined, candidates };

  // The registry matters only for a directory chosen in the installer, which the fixed paths miss.
  for (const root of WINDOWS_REGISTRY_ROOTS) {
    const output = sources.readInstallLocation(root);
    if (!output) continue;
    for (const location of installLocationsFromRegOutput(output)) {
      const installation = check(win32.join(location, "resources", "glm", "zcode.cjs"));
      if (installation) return { installation, candidates };
    }
  }
  return { installation: undefined, candidates };
}

export function localZCodeInstallSources(): ZCodeInstallSources {
  return {
    platform: process.platform,
    env: process.env,
    homedir: homedir(),
    // Windows grants X_OK only to files that carry a POSIX execute bit, so presence is the check.
    exists: existsSync,
    readInstallLocation: readLocalInstallLocation,
  };
}

let detection: ZCodeInstallSearch | undefined;

/** The installation found on this machine, searched once because a process sees one layout. */
export function detectedZCodeInstallation(
  sources = localZCodeInstallSources(),
): ZCodeInstallation | undefined {
  detection ??= searchZCodeInstallation(sources);
  return detection.installation;
}

/** The installation that a launch runs, or else the one found on this machine. */
export function installationForLaunch(
  launch: ProviderLaunch | undefined,
  sources = localZCodeInstallSources(),
): ZCodeInstallation | undefined {
  return (
    (launch && installationFromLaunch(launch, sources.platform)) ??
    detectedZCodeInstallation(sources)
  );
}

function readLocalInstallLocation(root: WindowsRegistryRoot): Buffer | undefined {
  try {
    return execFileSync(
      "reg.exe",
      ["query", `${root}\\${WINDOWS_INSTALL_KEY}`, "/v", "InstallLocation"],
      { encoding: "buffer", timeout: REG_QUERY_TIMEOUT_MS, windowsHide: true },
    );
  } catch {
    // reg.exe exits with code 1 when the key or the value is absent.
    return undefined;
  }
}
