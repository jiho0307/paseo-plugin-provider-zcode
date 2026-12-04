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
import { resolveBuiltinConfig } from "./builtin-config";
import { defaultResolveCatalog } from "./catalog";
import {
  DEFAULT_ZCODE_COMMAND,
  defaultCreateTransport,
  defaultPrepareTransport,
  pinBuiltinConfig,
  withBuiltinProviderConfigEnv,
} from "./launch";
import { loadLocalZCodeMcpConfig, type ZCodeMcpConfig } from "./mcp-servers";
import type { createBackgroundWork } from "./session/background-work";
import { createConnection } from "./session/connection";
import type { QueuedInputsFactory } from "./session/queued-inputs";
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

export interface ZCodeProviderDependencies {
  selectBuiltinConfig?: typeof resolveBuiltinConfig;
  pinBuiltinConfig?: typeof pinBuiltinConfig;
  accessBuiltinConfig?(path: string, mode: number): Promise<void>;
  runVersionCommand?: typeof execCommand;
  createTransport?(launch: ProviderLaunch): ZCodeTransport;
  prepareTransport?(transport: ZCodeTransport, launch: ProviderLaunch): Promise<void>;
  resolveCatalog?(launch: ProviderLaunch): ProviderCatalog;
  loadMcpConfig?(cwd: string, launch: ProviderLaunch): ZCodeMcpConfig;
  queuedInputs?: QueuedInputsFactory;
  backgroundWork?: ReturnType<typeof createBackgroundWork>;
}

export function createZCodeProvider(deps: ZCodeProviderDependencies = {}): ProviderRegistration {
  const selectBuiltinConfig = deps.selectBuiltinConfig ?? resolveBuiltinConfig;
  const pin = deps.pinBuiltinConfig ?? pinBuiltinConfig;
  const accessBuiltinConfig = deps.accessBuiltinConfig ?? access;
  const runVersionCommand = deps.runVersionCommand ?? execCommand;
  const createTransport = deps.createTransport ?? defaultCreateTransport;
  const prepareTransport = deps.prepareTransport ?? defaultPrepareTransport;
  const resolveCatalog = deps.resolveCatalog ?? defaultResolveCatalog;
  const loadMcpConfig =
    deps.loadMcpConfig ??
    ((cwd: string, launch: ProviderLaunch) => loadLocalZCodeMcpConfig(cwd, launch.env));

  return {
    id: ZCODE_PROVIDER_ID,
    label: "ZCode",
    description: "ZCode provider connecting directly to ZCode app-server over stdio",
    icon: "icon.svg",
    docsUrl: "https://github.com/jiho0307/paseo-plugin-provider-zcode#requirements",
    command: DEFAULT_ZCODE_COMMAND,
    // The catalogue ignores cwd, so every target with the same launch can share one discovery.
    async getCatalogCacheKey({ launch }) {
      if (!launch) return undefined;
      const env = Object.entries(launch.env).sort(([a], [b]) => a.localeCompare(b));
      const { path, revision } = selectBuiltinConfig(launch);
      return createHash("sha256")
        .update(
          JSON.stringify(["zcode-catalog/2", launch.command, launch.args, env, path, revision]),
        )
        .digest("hex");
    },
    async status({ launch }) {
      if (!launch) {
        return { available: false, diagnostic: "No ZCode launch command is configured" };
      }
      const { path } = selectBuiltinConfig(launch);
      try {
        await accessBuiltinConfig(path, constants.R_OK);
      } catch {
        return {
          available: false,
          diagnostic: `Cannot read ZCode built-in provider configuration: ${path}`,
        };
      }
      return { available: true };
    },
    installation: {
      async inspect({ launch, signal }) {
        if (!launch?.resolved) {
          return { status: "not_installed" };
        }
        const appServerIndex = launch.args.indexOf("app-server");
        const args = appServerIndex < 0 ? launch.args : launch.args.slice(0, appServerIndex);
        const { stdout } = await runVersionCommand(launch.command, [...args, "--version"], {
          env: withBuiltinProviderConfigEnv(launch, selectBuiltinConfig(launch).path).env,
          signal,
          timeout: 10_000,
        });
        return { status: "installed", version: stdout.trim() || undefined };
      },
    },
    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new UnsupportedProviderProtocolError(request.versions);
      }
      const launch = request.launch;
      if (!launch) {
        throw new MissingProviderLaunchError();
      }
      const capabilities = negotiateProviderCapabilities(
        request.capabilities,
        SUPPORTED_CAPABILITIES,
      );
      const pinned = pin(launch, selectBuiltinConfig(launch));
      let transport: ZCodeTransport | undefined;
      try {
        transport = createTransport(pinned.launch);
        await prepareTransport(transport, pinned.launch);
        const connection = createConnection(
          transport,
          capabilities,
          () => resolveCatalog(pinned.launch),
          () =>
            resolveCatalog(withBuiltinProviderConfigEnv(launch, selectBuiltinConfig(launch).path)),
          (cwd) => loadMcpConfig(cwd, launch),
          deps.queuedInputs,
          deps.backgroundWork,
        );
        let closing: Promise<void> | undefined;
        return {
          ...connection,
          close() {
            return (closing ??= connection.close().finally(pinned.dispose));
          },
        };
      } catch (error) {
        try {
          await transport?.close();
        } finally {
          pinned.dispose();
        }
        throw error;
      }
    },
  };
}
