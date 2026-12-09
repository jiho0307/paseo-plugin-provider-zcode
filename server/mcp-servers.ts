import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { zcodeHomeDir } from "./data-base-dir";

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
  oauth?: ZCodeMcpOAuth;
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
  /** File contents, or undefined when the file does not exist. Throws when it cannot be read. */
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

// A looser shape would reach session/create, whose strict wire schema refuses the whole call.
const oauthSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("client_credentials"),
      clientId: z.string().min(1),
      clientSecret: z.string().min(1),
      clientName: z.string().min(1).optional(),
      scope: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("authorization_code"),
      clientId: z.string().min(1).optional(),
      clientSecret: z.string().min(1).optional(),
      clientName: z.string().min(1).optional(),
      redirectPath: z.string().min(1).optional(),
      scope: z.string().optional(),
    })
    .strict(),
]);

type ZCodeMcpOAuth = z.infer<typeof oauthSchema>;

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
      oauth: oauthSchema.optional(),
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

// ZCode skips the invalid entries of a server map and keeps the rest.
function parseServerMap(
  filePath: string,
  key: string,
  servers: unknown,
  warnings: string[],
): Map<string, ConfigServer> {
  const parsed = new Map<string, ConfigServer>();
  if (servers === undefined) {
    return parsed;
  }
  if (!isRecord(servers)) {
    warnings.push(`Ignored MCP servers in ${filePath}: ${key} must be an object`);
    return parsed;
  }
  for (const [name, raw] of Object.entries(servers)) {
    const result = configServerSchema.safeParse(isRecord(raw) ? normalizeLegacyEntry(raw) : raw);
    if (result.success) {
      parsed.set(name, result.data);
    } else {
      warnings.push(`Ignored MCP server "${name}" in ${filePath}: ${describeIssues(result.error)}`);
    }
  }
  return parsed;
}

// Only the fields read here. ZCode ignores a whole file that fails its top-level schema, and reads
// `features` from the user config alone.
const workspaceConfigSchema = z.object({
  mcp: z.object({ servers: z.unknown().optional() }).optional(),
});
const userConfigSchema = workspaceConfigSchema.extend({
  features: z.object({ mcp: z.boolean().optional() }).optional(),
});
const fallbackConfigSchema = z.object({ mcpServers: z.unknown().optional() });

function readConfig<T extends z.ZodType>(
  fs: McpConfigFileSystem,
  filePath: string,
  schema: T,
  warnings: string[],
): z.output<T> | undefined {
  let text: string | undefined;
  try {
    text = fs.readText(filePath);
  } catch (error) {
    // ZCode skips a file it cannot read, such as a directory or one it has no permission for.
    warnings.push(`Ignored ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  if (text === undefined) {
    return undefined;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    warnings.push(`Ignored ${filePath}: invalid JSON`);
    return undefined;
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    warnings.push(`Ignored ${filePath}: ${describeIssues(result.error)}`);
    return undefined;
  }
  return result.data;
}

function readConfigServers(
  fs: McpConfigFileSystem,
  filePath: string,
  schema: typeof workspaceConfigSchema | typeof userConfigSchema,
  warnings: string[],
): Map<string, ConfigServer> {
  const config = readConfig(fs, filePath, schema, warnings);
  return parseServerMap(filePath, "mcp.servers", config?.mcp?.servers, warnings);
}

function readFallbackServers(
  fs: McpConfigFileSystem,
  filePath: string,
  warnings: string[],
): Map<string, ConfigServer> {
  const config = readConfig(fs, filePath, fallbackConfigSchema, warnings);
  return parseServerMap(filePath, "mcpServers", config?.mcpServers ?? {}, warnings);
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
 * then the user config under `homeDir`, each falling back to its `.agents/mcp.json` when it
 * declares no servers. A later file wins a name clash, so the user config overrides workspace
 * configs.
 */
export function loadZCodeMcpConfig(input: {
  cwd: string;
  homeDir: string;
  fs: McpConfigFileSystem;
}): ZCodeMcpConfig {
  const { fs } = input;
  const cwd = path.resolve(input.cwd);
  const warnings: string[] = [];
  const cwdConfigPath = path.join(cwd, ".zcode", "config.json");
  const userConfigPath = path.join(input.homeDir, ".zcode", "cli", "config.json");
  const sources: ConfigSource[] = projectConfigDirectories(fs, cwd).flatMap((dir) =>
    [path.join(dir, "zcode.json"), path.join(dir, ".zcode", "config.json")].map((filePath) => ({
      filePath,
      scope: "workspace",
      baseDir: dir,
      ...(filePath === cwdConfigPath ? { fallback: path.join(cwd, ".agents", "mcp.json") } : {}),
    })),
  );
  sources.push({
    filePath: userConfigPath,
    scope: "user",
    baseDir: path.dirname(userConfigPath),
    fallback: path.join(input.homeDir, ".agents", "mcp.json"),
  });

  const servers = new Map<string, ZCodeMcpServer | null>();
  for (const source of sources) {
    const schema = source.scope === "user" ? userConfigSchema : workspaceConfigSchema;
    let declared = readConfigServers(fs, source.filePath, schema, warnings);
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

  const userConfig = readConfig(fs, userConfigPath, userConfigSchema, []);
  return {
    enabled: userConfig?.features?.mcp !== false,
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
  return loadZCodeMcpConfig({
    cwd,
    homeDir: zcodeHomeDir(env),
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
