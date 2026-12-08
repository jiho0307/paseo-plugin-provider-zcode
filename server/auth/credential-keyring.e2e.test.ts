import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { localZCodeInstallSources, searchZCodeInstallation } from "../install";
import { keyringBindingPath } from "./credential-keyring";

const run = promisify(execFile);

// The install-check workflow unpacks the package it downloaded. A local run looks where macOS keeps
// what a person installed.
const desktopApp = process.env.PASEO_TEST_DESKTOP_APP ?? "/Applications/Paseo.app";
const installed = process.platform === "darwin" && existsSync(desktopApp);

// Starting a helper takes about a second on a GitHub runner. A helper outlives no test, so one that
// never answers fails on this limit instead of holding the worker.
const HELPER_TIMEOUT_MS = 30_000;

// ZCode's key owner stores the key of a credentials file under this service, in an account that
// hashes the path of that file. No keychain holds a key in an account that was made up here.
const KEYRING_SERVICE = "ZCode Credential Encryption";
const LIBRARY_VALIDATION = "com.apple.security.cs.disable-library-validation";

const frameworks = join(desktopApp, "Contents", "Frameworks");
// The CLI of Paseo Desktop starts the daemon in this helper, and the daemon forks its plugin
// workers from it. The generic helper is signed the same way but for one entitlement.
const pluginHelper = join(frameworks, "Paseo Helper (Plugin).app");
const genericHelper = join(frameworks, "Paseo Helper.app");

interface Signing {
  /** True when the code runs under the hardened runtime. */
  readonly hardened: boolean;
  /** True when the code may load a native module that another team signed. */
  readonly loadsOtherTeams: boolean;
}

/** What the code signature of a bundle lets its process do. */
async function signingOf(bundle: string): Promise<Signing> {
  // The flags of the signature go to stderr and the entitlements to stdout.
  const { stderr } = await run("codesign", ["-dv", bundle]);
  const { stdout } = await run("codesign", ["-d", "--entitlements", ":-", bundle]);
  return {
    hardened: /flags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/.test(stderr),
    loadsOtherTeams: new RegExp(`<key>${LIBRARY_VALIDATION}</key>\\s*<true/>`).test(stdout),
  };
}

function executableOf(bundle: string): string {
  return join(bundle, "Contents", "MacOS", basename(bundle, ".app"));
}

/** The keyring binding that ZCode Desktop ships for this machine, which the plugin loads by path. */
function bindingOfInstalledZCode(): string {
  const { installation, candidates } = searchZCodeInstallation(localZCodeInstallSources());
  if (!installation) {
    throw new Error(`ZCode Desktop was not found. Looked for: ${candidates.join(", ")}`);
  }
  const binding = keyringBindingPath(
    process.platform,
    process.arch,
    installation.unpackedNodeModulesDir,
  );
  if (binding === undefined) {
    throw new Error("ZCode Desktop ships no keyring binding for this platform");
  }
  return binding;
}

interface Answer {
  /** The status the helper exited with, or null when a signal ended it or it did not start. */
  readonly status: number | null;
  readonly signal: string | null;
  readonly stdout: string;
}

// What the plugin does to read a key of ZCode, run by a helper of Paseo Desktop as Node: the
// binding is loaded the way the plugin loads it, and is asked for the key of an account that holds
// none.
const READ_KEY = `
const { createRequire } = require("node:module");
const [binding, service, account] = process.argv.slice(1);
const keyring = createRequire(binding)(binding);
new keyring.AsyncEntry(service, account, { linux: { store: "secret-service" } })
  .getPassword()
  .then(
    (password) => console.log(password === null ? "null" : "a password"),
    (error) => {
      console.error(error);
      process.exitCode = 2;
    },
  );
`;

/** How a helper of Paseo Desktop answered the read of a key the plugin makes, run as Node. */
function readKeyIn(executable: string, args: string[]): Promise<Answer> {
  return new Promise((resolve) => {
    execFile(
      executable,
      ["-e", READ_KEY, ...args],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, timeout: HELPER_TIMEOUT_MS },
      (error, stdout) => {
        resolve({
          status: error === null ? 0 : typeof error.code === "number" ? error.code : null,
          signal: error?.signal ?? null,
          stdout,
        });
      },
    );
  });
}

describe("an installed Paseo Desktop on macOS", () => {
  it.runIf(installed)(
    "signs only the helper that runs the daemon to load the native modules of other teams",
    { timeout: HELPER_TIMEOUT_MS },
    async () => {
      expect({
        pluginHelper: await signingOf(pluginHelper),
        genericHelper: await signingOf(genericHelper),
      }).toEqual({
        pluginHelper: { hardened: true, loadsOtherTeams: true },
        genericHelper: { hardened: true, loadsOtherTeams: false },
      });
    },
  );

  // The macOS runners of GitHub have SIP disabled, where the kernel enforces no library
  // validation, so a helper loads the binding there with or without the entitlement. That the
  // entitlement is what allows it on a Mac with SIP on is read from the signing above.
  it.runIf(installed)(
    "loads the keyring binding of ZCode Desktop in that helper, and reads the keychain with it",
    { timeout: HELPER_TIMEOUT_MS + 5_000 },
    async () => {
      const answer = await readKeyIn(executableOf(pluginHelper), [
        bindingOfInstalledZCode(),
        KEYRING_SERVICE,
        randomUUID(),
      ]);

      expect(answer).toEqual({ status: 0, signal: null, stdout: "null\n" });
    },
  );
});
