import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { execCommand } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  type ProviderCatalog,
  type ProviderLaunch,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { MissingZCodeEntryError, resolveBuiltinConfig, type BuiltinConfig } from "./builtin-config";
import { defaultOsKeyFingerprint, defaultResolveCatalog } from "./catalog";
import {
  detectZCodeInstallation,
  installationFromLaunch,
  localZCodeInstallSources,
  type ZCodeInstallSources,
} from "./install";
import { defaultCreateTransport, defaultPrepareTransport, pinBuiltinConfig } from "./launch";
import { loadLocalZCodeMcpConfig, type ZCodeMcpConfig } from "./mcp-servers";
import type { createBackgroundWork } from "./session/background-work";
import { createConnection } from "./session/connection";
import type { QueuedInputsFactory } from "./session/queued-inputs";
import { withoutManagedSecret } from "./transport/process-channel";
import type { ZCodeTransport } from "./transport/stdio";

export const ZCODE_PROVIDER_ID = "zcode";

const SUPPORTED_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.steer",
  "session.persistence",
  "session.can_stop_runtime",
  "session.list",
  "session.metrics",
  "session.configure",
  "session.subsession",
  "permission",
  "permission.tool_policy",
] as const;

export class UnsupportedProviderProtocolError extends Error {
  constructor(versions: readonly number[]) {
    super(`Provider protocol version 1 is required (received: ${versions.join(", ") || "none"})`);
    this.name = "UnsupportedProviderProtocolError";
  }
}

export class MissingProviderLaunchError extends Error {
  constructor() {
    super(`Paseo did not supply a launch configuration for ${ZCODE_PROVIDER_ID}`);
    this.name = "MissingProviderLaunchError";
  }
}

export interface ZCodeRuntime {
  /** The binary that runs `zcode.cjs`, which is the plugin process itself. */
  execPath: string;
  /** True when the plugin process is Paseo Desktop's Electron rather than Node. */
  electron: boolean;
}

export interface ZCodeProviderDependencies {
  installSources?: ZCodeInstallSources;
  runtime?: ZCodeRuntime;
  selectBuiltinConfig?: typeof resolveBuiltinConfig;
  pinBuiltinConfig?: typeof pinBuiltinConfig;
  accessBuiltinConfig?(path: string, mode: number): Promise<void>;
  runVersionCommand?: typeof execCommand;
  createTransport?(launch: ProviderLaunch): ZCodeTransport;
  prepareTransport?(transport: ZCodeTransport, launch: ProviderLaunch): Promise<void>;
  resolveCatalog?(launch: ProviderLaunch): ProviderCatalog;
  /**
   * The fingerprint of the OS keyring key for the credentials of a launch, or null when the keyring
   * holds none or did not answer within its budget. It may wait for the keyring.
   */
  osKeyFingerprint?(launch: ProviderLaunch): Promise<string | null>;
  loadMcpConfig?(cwd: string, launch: ProviderLaunch): ZCodeMcpConfig;
  queuedInputs?: QueuedInputsFactory;
  backgroundWork?: ReturnType<typeof createBackgroundWork>;
  /** Ends a session with nothing to do once it was idle this long, so that ZCode reclaims it. */
  idleSessionMs?: number;
  setTimer?(callback: () => void, ms: number): () => void;
}

function localZCodeRuntime(): ZCodeRuntime {
  return { execPath: process.execPath, electron: process.versions.electron !== undefined };
}

function missingEntryDiagnostic(entry: string, candidates: readonly string[]): string {
  const lines = [`ZCode was not found at ${entry}`];
  if (candidates.includes(entry)) lines.push(`Looked for: ${candidates.join(", ")}`);
  lines.push("Install ZCode Desktop, or point agents.providers.zcode.command at its zcode.cjs.");
  return lines.join("\n");
}

export function createZCodeProvider(deps: ZCodeProviderDependencies = {}): ProviderRegistration {
  const installSources = deps.installSources ?? localZCodeInstallSources();
  const runtime = deps.runtime ?? localZCodeRuntime();
  // Paseo reads `command` once at registration, so the installation is located here and never
  // again. A missing one still registers the first candidate, or a bare entry name where a
  // platform named none, for status() to explain.
  const search = detectZCodeInstallation(installSources);
  const command: readonly [string, ...string[]] = [
    runtime.execPath,
    search.installation?.entry ?? search.candidates[0] ?? "zcode.cjs",
    "app-server",
    "--stdio",
  ];
  // Paseo strips ELECTRON_RUN_AS_NODE from every launch, and Electron runs a script only with it.
  function withRuntime(launch: ProviderLaunch): ProviderLaunch {
    return runtime.electron
      ? { ...launch, env: { ...launch.env, ELECTRON_RUN_AS_NODE: "1" } }
      : launch;
  }

  const selectBuiltinConfig = deps.selectBuiltinConfig ?? resolveBuiltinConfig;
  const pin = deps.pinBuiltinConfig ?? pinBuiltinConfig;
  const accessBuiltinConfig = deps.accessBuiltinConfig ?? access;
  const runVersionCommand = deps.runVersionCommand ?? execCommand;
  const createTransport = deps.createTransport ?? defaultCreateTransport;
  const prepareTransport = deps.prepareTransport ?? defaultPrepareTransport;
  const resolveCatalog = deps.resolveCatalog ?? defaultResolveCatalog;
  const osKeyFingerprint = deps.osKeyFingerprint ?? defaultOsKeyFingerprint;
  const loadMcpConfig =
    deps.loadMcpConfig ??
    ((cwd: string, launch: ProviderLaunch) => loadLocalZCodeMcpConfig(cwd, launch.env));
  // The release each open connection runs, by its launch. The connection answers catalogue
  // requests from it, so the key Paseo files that catalogue under names it too.
  const runningReleases = new Map<string, BuiltinConfig>();
  function launchIdentity(launch: ProviderLaunch): string {
    const env = Object.entries(launch.env).sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify([launch.command, launch.args, env]);
  }

  return {
    id: ZCODE_PROVIDER_ID,
    label: "ZCode",
    description: "ZCode provider connecting directly to ZCode app-server over stdio",
    icon: "icon.svg",
    docsUrl: "https://github.com/jiho0307/paseo-plugin-provider-zcode#quick-start",
    command,
    // The catalogue ignores cwd, so every target with the same launch can share one discovery.
    async getCatalogCacheKey({ launch }) {
      if (!launch) return undefined;
      const env = Object.entries(launch.env).sort(([a], [b]) => a.localeCompare(b));
      const { path, revision } =
        runningReleases.get(launchIdentity(launch)) ?? selectBuiltinConfig(launch);
      // A catalogue lists no account model without a key, or with another one, so a catalogue must
      // not be reused across a missing or rotated key. The key waits for the load of the key that
      // the preparation of a connection waits on, so that Paseo files a catalogue under the key it
      // is read with.
      const osKey = await osKeyFingerprint(launch);
      return createHash("sha256")
        .update(
          JSON.stringify([
            "zcode-catalog/3",
            launch.command,
            launch.args,
            env,
            path,
            revision,
            osKey,
          ]),
        )
        .digest("hex");
    },
    async status({ launch }) {
      if (!launch) {
        return { available: false, diagnostic: "No ZCode launch command is configured" };
      }
      let config: ReturnType<typeof resolveBuiltinConfig>;
      try {
        config = selectBuiltinConfig(launch);
      } catch (error) {
        if (error instanceof MissingZCodeEntryError) {
          return { available: false, diagnostic: error.message };
        }
        throw error;
      }
      const entry = installationFromLaunch(launch, installSources.platform)?.entry;
      if (entry !== undefined && !installSources.exists(entry)) {
        return {
          available: false,
          diagnostic: missingEntryDiagnostic(entry, search.candidates),
        };
      }
      try {
        await accessBuiltinConfig(config.path, constants.R_OK);
      } catch {
        return {
          available: false,
          diagnostic:
            `Cannot read ZCode built-in provider configuration: ${config.path}. ` +
            "Set ZCODE_BUILTIN_PROVIDER_CONFIG_FILE in agents.providers.zcode.env to the " +
            "zcode-builtin.json of a ZCode Desktop installation.",
        };
      }
      return entry === undefined
        ? { available: true }
        : { available: true, diagnostic: `ZCode resolved to ${entry}` };
    },
    installation: {
      async inspect({ launch, signal }) {
        if (!launch?.resolved) {
          return { status: "not_installed" };
        }
        // Paseo resolves only the runtime, which always exists, so the entry decides this.
        const entry = installationFromLaunch(launch, installSources.platform)?.entry;
        if (entry !== undefined && !installSources.exists(entry)) {
          return { status: "not_installed" };
        }
        const appServerIndex = launch.args.indexOf("app-server");
        const args = appServerIndex < 0 ? launch.args : launch.args.slice(0, appServerIndex);
        const runtimeLaunch = withRuntime(launch);
        const pinned = pin(runtimeLaunch, selectBuiltinConfig(runtimeLaunch));
        try {
          const { stdout } = await runVersionCommand(launch.command, [...args, "--version"], {
            env: withoutManagedSecret(pinned.launch.env),
            signal,
            timeout: 10_000,
          });
          return { status: "installed", version: stdout.trim() || undefined };
        } finally {
          pinned.dispose();
        }
      },
    },
    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new UnsupportedProviderProtocolError(request.versions);
      }
      if (!request.launch) {
        throw new MissingProviderLaunchError();
      }
      const launch = withRuntime(request.launch);
      const capabilities = negotiateProviderCapabilities(
        request.capabilities,
        SUPPORTED_CAPABILITIES,
      );
      const release = selectBuiltinConfig(launch);
      const pinned = pin(launch, release);
      const identity = launchIdentity(request.launch);
      runningReleases.set(identity, release);
      function forgetRelease(): void {
        if (runningReleases.get(identity) === release) runningReleases.delete(identity);
      }
      try {
        const connection = await createConnection(
          {
            start: () => createTransport(pinned.launch),
            prepare: (transport) => prepareTransport(transport, pinned.launch),
          },
          capabilities,
          // The list describes what the process of this connection runs, so a release that the
          // cache of Desktop gains meanwhile shows on the next connection.
          () => resolveCatalog(pinned.launch),
          (cwd) => loadMcpConfig(cwd, launch),
          {
            queuedInputs: deps.queuedInputs,
            backgroundWork: deps.backgroundWork,
            idleSessionMs: deps.idleSessionMs,
            setTimer: deps.setTimer,
          },
        );
        let closing: Promise<void> | undefined;
        return {
          ...connection,
          close() {
            return (closing ??= connection.close().finally(() => {
              forgetRelease();
              pinned.dispose();
            }));
          },
        };
      } catch (error) {
        forgetRelease();
        pinned.dispose();
        throw error;
      }
    },
  };
}
