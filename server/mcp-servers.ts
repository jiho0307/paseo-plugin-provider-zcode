import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

interface ZCodeMcpEntry {
  name: string;
  value: string;
}

interface ZCodeMcpServerOptions {
  scope?: "user" | "workspace";
  alwaysLoad?: boolean;
  timeoutMs?: number;
  isolation?: "session" | "workspace";
  protocolVersion?: "legacy" | "auto" | "2026-07-28";
}

export interface ZCodeMcpStdioServer extends ZCodeMcpServerOptions {
  name: string;
  command: string;
  cwd?: string;
  args: string[];
  env: ZCodeMcpEntry[];
}

export interface ZCodeMcpHttpServer extends ZCodeMcpServerOptions {
  name: string;
  type: "http" | "sse";
  url: string;
  headers: ZCodeMcpEntry[];
  oauth?: Record<string, string>;
}

/** One entry of `session/create` and `session/resume` `mcpServers`, in ZCode's strict wire shape. */
export type ZCodeMcpServer = ZCodeMcpStdioServer | ZCodeMcpHttpServer;

/** The MCP servers ZCode itself would load for a working directory. */
export interface ZCodeMcpConfig {
  /** False when the user config sets `features.mcp: false`. */
  enabled: boolean;
  servers: ZCodeMcpServer[];
  /** Config entries and files ZCode would skip, with the reason. */
  warnings: string[];
}

export interface McpConfigFileSystem {
  /** File contents, or undefined when the file does not exist. */
  readText(filePath: string): string | undefined;
  exists(filePath: string): boolean;
}

const stringMapSchema = z.record(z.string(), z.string());

// Mirrors ZCode's strict config schema: an entry with an unknown key is skipped, not trimmed.
const serverOptionsShape = {
  enabled: z.boolean().optional(),
  alwaysLoad: z.boolean().optional(),
  timeoutMs: z.number().positive().optional(),
  isolation: z.enum(["session", "workspace"]).optional(),
  protocolVersion: z.enum(["legacy", "auto", "2026-07-28"]).optional(),
};

const configServerSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...serverOptionsShape,
      type: z.literal("stdio"),
      command: z.string().min(1),
      cwd: z.string().min(1).optional(),
      args: z.array(z.string()).default([]),
      env: stringMapSchema.default({}),
    })
    .strict(),
  z
    .object({
      ...serverOptionsShape,
      type: z.enum(["http", "sse"]),
      url: z.string().min(1),
      headers: stringMapSchema.default({}),
      oauth: stringMapSchema.optional(),
    })
    .strict(),
]);

type ConfigServer = z.infer<typeof configServerSchema>;

function toEntries(map: Readonly<Record<string, string>> | undefined): ZCodeMcpEntry[] {
  return Object.entries(map ?? {}).map(([name, value]) => ({ name, value }));
}

export function toZCodeMcpServers(
  servers: Readonly<Record<string, ProviderMcpServerConfig>>,
): ZCodeMcpServer[] {
  return Object.entries(servers).map(([name, server]) => {
    const alwaysLoad = server.alwaysLoad !== undefined ? { alwaysLoad: server.alwaysLoad } : {};
    if (server.type === "stdio") {
      return {
        name,
        command: server.command,
        args: server.args ?? [],
        env: toEntries(server.env),
        ...alwaysLoad,
      };
    }
    return {
      name,
      type: server.type,
      url: server.url,
      headers: toEntries(server.headers),
      ...alwaysLoad,
    };
  });
}

// ZCode folds these legacy spellings before validating a config entry.
function normalizeLegacyEntry(raw: Record<string, unknown>): Record<string, unknown> {
  const { environment, enable, http_headers, timeout: _t, startup_timeout_sec: _s, ...entry } = raw;
  if (entry.env === undefined && environment !== undefined) entry.env = environment;
  if (typeof enable === "boolean" || typeof entry.enabled === "boolean") {
    entry.enabled = enable === false ? false : (entry.enabled ?? true);
  }
  if (entry.headers === undefined && http_headers !== undefined) entry.headers = http_headers;
  if (entry.type === "remote") entry.type = "http";
  if (typeof entry.type !== "string") {
    if (typeof entry.command === "string" && entry.command.trim()) entry.type = "stdio";
    else if (typeof entry.url === "string" && entry.url.trim()) entry.type = "http";
  }
  return entry;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ` : "") + issue.message)
    .join("; ");
}

function parseServerMap(
  servers: Record<string, unknown>,
  onInvalid: (name: string, why: string) => void,
) {
  const parsed = new Map<string, ConfigServer>();
  for (const [name, raw] of Object.entries(servers)) {
    const result = configServerSchema.safeParse(isRecord(raw) ? normalizeLegacyEntry(raw) : raw);
    if (result.success) {
      parsed.set(name, result.data);
    } else {
      onInvalid(name, describeIssues(result.error));
    }
  }
  return parsed;
}

function readJson(fs: McpConfigFileSystem, filePath: string, warnings: string[]): unknown {
  const text = fs.readText(filePath);
  if (text === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    warnings.push(`Ignored ${filePath}: invalid JSON`);
    return undefined;
  }
}

function readConfigServers(
  fs: McpConfigFileSystem,
  filePath: string,
  warnings: string[],
): Map<string, ConfigServer> {
  const config = readJson(fs, filePath, warnings);
  const servers = isRecord(config) && isRecord(config.mcp) ? config.mcp.servers : undefined;
  if (servers === undefined) {
    return new Map();
  }
  if (!isRecord(servers)) {
    warnings.push(`Ignored MCP servers in ${filePath}: mcp.servers must be an object`);
    return new Map();
  }
  return parseServerMap(servers, (name, why) =>
    warnings.push(`Ignored MCP server "${name}" in ${filePath}: ${why}`),
  );
}

// ZCode discards a legacy fallback file whole when any of its servers is invalid.
function readFallbackServers(
  fs: McpConfigFileSystem,
  filePath: string,
  warnings: string[],
): Map<string, ConfigServer> {
  const config = readJson(fs, filePath, warnings);
  const servers = isRecord(config) ? (config.mcpServers ?? {}) : {};
  if (!isRecord(servers)) {
    warnings.push(`Ignored ${filePath}: mcpServers must be an object`);
    return new Map();
  }
  const invalid: string[] = [];
  const parsed = parseServerMap(servers, (name) => invalid.push(name));
  if (invalid.length > 0) {
    warnings.push(`Ignored ${filePath}: invalid MCP server "${invalid[0]}"`);
    return new Map();
  }
  return parsed;
}

/** Directories from the git worktree root down to `cwd`, or just `cwd` outside a worktree. */
function projectConfigDirectories(fs: McpConfigFileSystem, cwd: string): string[] {
  const directories: string[] = [];
  let current = path.resolve(cwd);
  while (true) {
    directories.push(current);
    if (fs.exists(path.join(current, ".git"))) {
      return directories.reverse();
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return [path.resolve(cwd)];
    }
    current = parent;
  }
}

function toWireServer(
  name: string,
  server: ConfigServer,
  scope: "user" | "workspace",
  baseDir: string,
): ZCodeMcpServer {
  const { enabled: _enabled, timeoutMs, ...rest } = server;
  // The wire takes whole milliseconds; ZCode applies its default for anything else.
  const timeout = timeoutMs !== undefined && Number.isInteger(timeoutMs) ? { timeoutMs } : {};
  if (rest.type === "stdio") {
    const { type: _type, env, cwd, ...stdio } = rest;
    // ZCode resolves a workspace server's cwd against the directory that declares it.
    const resolvedCwd = scope === "workspace" ? path.resolve(baseDir, cwd ?? ".") : cwd;
    return {
      name,
      scope,
      ...stdio,
      env: toEntries(env),
      ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
      ...timeout,
    };
  }
  return { name, scope, ...rest, headers: toEntries(rest.headers), ...timeout };
}

interface ConfigSource {
  filePath: string;
  scope: "user" | "workspace";
  baseDir: string;
  fallback?: string;
}

/**
 * Rebuilds the MCP server list ZCode loads on its own: workspace configs from the git root down,
 * then the user config, each falling back to its `.agents/mcp.json` when it declares no servers.
 * A later file wins a name clash, so the user config overrides workspace configs.
 */
export function loadZCodeMcpConfig(input: {
  cwd: string;
  userConfigPath: string;
  homeDir: string;
  fs: McpConfigFileSystem;
}): ZCodeMcpConfig {
  const { fs } = input;
  const cwd = path.resolve(input.cwd);
  const warnings: string[] = [];
  const cwdConfigPath = path.join(cwd, ".zcode", "config.json");
  const sources: ConfigSource[] = projectConfigDirectories(fs, cwd).flatMap((dir) =>
    [path.join(dir, "zcode.json"), path.join(dir, ".zcode", "config.json")].map((filePath) => ({
      filePath,
      scope: "workspace",
      baseDir: dir,
      ...(filePath === cwdConfigPath ? { fallback: path.join(cwd, ".agents", "mcp.json") } : {}),
    })),
  );
  sources.push({
    filePath: input.userConfigPath,
    scope: "user",
    baseDir: path.dirname(input.userConfigPath),
    fallback: path.join(input.homeDir, ".agents", "mcp.json"),
  });

  const servers = new Map<string, ZCodeMcpServer | null>();
  for (const source of sources) {
    let declared = readConfigServers(fs, source.filePath, warnings);
    if (declared.size === 0 && source.fallback) {
      declared = readFallbackServers(fs, source.fallback, warnings);
    }
    for (const [name, server] of declared) {
      servers.set(
        name,
        server.enabled === false ? null : toWireServer(name, server, source.scope, source.baseDir),
      );
    }
  }

  const userConfig = readJson(fs, input.userConfigPath, []);
  const features = isRecord(userConfig) ? userConfig.features : undefined;
  return {
    enabled: !(isRecord(features) && features.mcp === false),
    servers: [...servers.values()].filter((server) => server !== null),
    warnings,
  };
}

/**
 * ZCode replaces its own MCP config with a non-empty `mcpServers` list, so Paseo's servers carry
 * ZCode's servers along. Without Paseo servers nothing is sent and ZCode loads its config.
 */
export function mergeSessionMcpServers(
  paseoServers: Readonly<Record<string, ProviderMcpServerConfig>>,
  loadConfig: () => ZCodeMcpConfig,
): { servers?: ZCodeMcpServer[]; warnings: string[] } {
  const sessionServers = toZCodeMcpServers(paseoServers);
  if (sessionServers.length === 0) {
    return { warnings: [] };
  }
  const config = loadConfig();
  if (!config.enabled) {
    return {
      warnings: ["MCP is disabled in the ZCode config, so Paseo MCP servers were not attached"],
    };
  }
  const taken = new Set(sessionServers.map(({ name }) => name));
  return {
    servers: [...sessionServers, ...config.servers.filter(({ name }) => !taken.has(name))],
    warnings: config.warnings,
  };
}

export function loadLocalZCodeMcpConfig(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): ZCodeMcpConfig {
  const baseDir = env.ZCODE_DATA_BASE_DIR?.trim() || homedir();
  return loadZCodeMcpConfig({
    cwd,
    userConfigPath: path.join(baseDir, ".zcode", "cli", "config.json"),
    homeDir: homedir(),
    fs: {
      readText(filePath) {
        try {
          return readFileSync(filePath, "utf8");
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return undefined;
          }
          throw error;
        }
      },
      exists: existsSync,
    },
  });
}
