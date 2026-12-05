import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { keyringBindingPath } from "./auth/credential-store";
import { resolveBuiltinConfig } from "./builtin-config";
import {
  localZCodeInstallSources,
  searchZCodeInstallation,
  type ZCodeInstallation,
} from "./install";

const run = promisify(execFile);

// The install-check workflow names the package it installed. A local run checks what it finds.
const expectedRoot = process.env.ZCODE_TEST_INSTALL_ROOT ?? "";
const expectedVersion = process.env.ZCODE_TEST_INSTALL_VERSION ?? "";

// Starting the bundle takes about a second on a GitHub runner and several times that on a slow
// one. The test outlives its process, so an entry that never answers fails on the process limit.
const ENTRY_TIMEOUT_MS = 60_000;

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

  it("runs its entry as app-server", { timeout: ENTRY_TIMEOUT_MS + 5_000 }, async () => {
    const installation = foundInstallation();
    const dataDirectory = mkdtempSync(join(tmpdir(), "zcode-install-e2e-"));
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
  });
});
