import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadZCodeMcpConfig,
  type McpConfigFileSystem,
  mergeSessionMcpServers,
  toZCodeMcpServers,
  type ZCodeMcpConfig,
} from "./mcp-servers";

/** A file holds JSON, raw text, or the error reading it throws. */
function createMemoryFileSystem(files: Record<string, unknown>, gitDirs: string[] = []) {
  const fs: McpConfigFileSystem = {
    readText(path) {
      const value = files[path];
      if (value === undefined) {
        return undefined;
      }
      if (value instanceof Error) {
        throw value;
      }
      return typeof value === "string" ? value : JSON.stringify(value);
    },
    exists(path) {
      return gitDirs.some((dir) => path === join(resolve(dir), ".git"));
    },
  };
  return fs;
}

const USER_CONFIG = join("/home/u", ".zcode", "cli", "config.json");
const USER_FALLBACK = join("/home/u", ".agents", "mcp.json");
const ROOT_CONFIG = resolve("/repo", "zcode.json");
const PKG_CONFIG = resolve("/repo/pkg", ".zcode", "config.json");
const PKG_ROOT_CONFIG = resolve("/repo/pkg", "zcode.json");
const PKG_FALLBACK = resolve("/repo/pkg", ".agents", "mcp.json");

function load(files: Record<string, unknown>, gitDirs: string[] = []): ZCodeMcpConfig {
  return loadZCodeMcpConfig({
    cwd: "/repo/pkg",
    homeDir: "/home/u",
    fs: createMemoryFileSystem(files, gitDirs),
  });
}

describe("toZCodeMcpServers", () => {
  it("converts Paseo stdio and http servers to the ZCode wire shape", () => {
    expect(
      toZCodeMcpServers({
        paseo: {
          type: "stdio",
          command: "paseo-mcp",
          args: ["--stdio"],
          env: { TOKEN: "t" },
          alwaysLoad: true,
        },
        remote: { type: "http", url: "https://example.test/mcp", headers: { A: "b" } },
        events: { type: "sse", url: "https://example.test/sse" },
      }),
    ).toEqual([
      {
        name: "paseo",
        command: "paseo-mcp",
        args: ["--stdio"],
        env: [{ name: "TOKEN", value: "t" }],
        alwaysLoad: true,
      },
      {
        name: "remote",
        type: "http",
        url: "https://example.test/mcp",
        headers: [{ name: "A", value: "b" }],
      },
      { name: "events", type: "sse", url: "https://example.test/sse", headers: [] },
    ]);
  });
});

describe("loadZCodeMcpConfig", () => {
  it("returns an enabled empty config when no file exists", () => {
    expect(load({})).toEqual({ enabled: true, servers: [], warnings: [] });
  });

  it("converts enabled user servers, folds legacy keys, and skips disabled ones", () => {
    expect(
      load({
        [USER_CONFIG]: {
          mcp: {
            servers: {
              files: { command: "fs-mcp", args: ["/tmp"] },
              graph: { type: "stdio", command: "graph", enabled: false },
              memory: { type: "http", url: "http://h/mcp", headers: { A: "x" }, timeoutMs: 5000 },
              legacy: { type: "remote", url: "http://h2", http_headers: { K: "v" } },
              old: { command: "old", environment: { E: "1" }, enable: true, timeout: 3 },
            },
          },
        },
      }),
    ).toEqual({
      enabled: true,
      warnings: [],
      servers: [
        { name: "files", scope: "user", command: "fs-mcp", args: ["/tmp"], env: [] },
        {
          name: "memory",
          scope: "user",
          type: "http",
          url: "http://h/mcp",
          headers: [{ name: "A", value: "x" }],
          timeoutMs: 5000,
        },
        {
          name: "legacy",
          scope: "user",
          type: "http",
          url: "http://h2",
          headers: [{ name: "K", value: "v" }],
        },
        { name: "old", scope: "user", command: "old", args: [], env: [{ name: "E", value: "1" }] },
      ],
    });
  });

  it("reads workspace configs from the git root down, and user servers win a name clash", () => {
    expect(
      load(
        {
          [ROOT_CONFIG]: {
            mcp: { servers: { root: { command: "root" }, shared: { command: "root-shared" } } },
          },
          [PKG_CONFIG]: {
            mcp: {
              servers: {
                shared: { command: "pkg-shared", cwd: "tools" },
                same: { command: "ws" },
              },
            },
          },
          [USER_CONFIG]: { mcp: { servers: { same: { command: "user" } } } },
        },
        ["/repo"],
      ).servers,
    ).toEqual([
      {
        name: "root",
        scope: "workspace",
        command: "root",
        args: [],
        env: [],
        cwd: resolve("/repo"),
      },
      {
        name: "shared",
        scope: "workspace",
        command: "pkg-shared",
        args: [],
        env: [],
        cwd: resolve("/repo/pkg", "tools"),
      },
      { name: "same", scope: "user", command: "user", args: [], env: [] },
    ]);
  });

  it("reads only the working directory when it is not inside a git worktree", () => {
    expect(
      load({
        [ROOT_CONFIG]: { mcp: { servers: { root: { command: "root" } } } },
        [PKG_ROOT_CONFIG]: { mcp: { servers: { pkg: { url: "http://p" } } } },
      }).servers,
    ).toEqual([{ name: "pkg", scope: "workspace", type: "http", url: "http://p", headers: [] }]);
  });

  it("falls back to .agents/mcp.json for the user and the working directory config", () => {
    expect(
      load({
        [USER_FALLBACK]: { mcpServers: { a: { command: "a" } } },
        [PKG_FALLBACK]: { mcpServers: { b: { command: "b" } } },
      }).servers,
    ).toEqual([
      {
        name: "b",
        scope: "workspace",
        command: "b",
        args: [],
        env: [],
        cwd: resolve("/repo/pkg"),
      },
      { name: "a", scope: "user", command: "a", args: [], env: [] },
    ]);
  });

  it("ignores the fallback when the config file declares servers", () => {
    expect(
      load({
        [USER_CONFIG]: { mcp: { servers: { a: { command: "a" } } } },
        [USER_FALLBACK]: { mcpServers: { b: { command: "b" } } },
      }).servers,
    ).toEqual([{ name: "a", scope: "user", command: "a", args: [], env: [] }]);
  });

  it("skips invalid servers and unreadable files with a warning, as ZCode does", () => {
    expect(
      load({
        [USER_CONFIG]: {
          mcp: { servers: { bad: { command: "x", extra: true }, good: { command: "g" } } },
        },
        [PKG_ROOT_CONFIG]: "{not json",
      }),
    ).toEqual({
      enabled: true,
      servers: [{ name: "good", scope: "user", command: "g", args: [], env: [] }],
      warnings: [
        `Ignored ${PKG_ROOT_CONFIG}: invalid JSON`,
        `Ignored MCP server "bad" in ${USER_CONFIG}: Unrecognized key: "extra"`,
      ],
    });
  });

  it("skips only the invalid servers of a fallback file, as ZCode does", () => {
    expect(
      load({
        [USER_FALLBACK]: { mcpServers: { a: { command: "a" }, b: { args: [] } } },
      }),
    ).toEqual({
      enabled: true,
      servers: [{ name: "a", scope: "user", command: "a", args: [], env: [] }],
      warnings: [
        `Ignored MCP server "b" in ${USER_FALLBACK}: type: Invalid discriminator value. Expected 'stdio' | 'http' | 'sse'`,
      ],
    });
  });

  it("skips a server whose oauth ZCode would reject, so session/create is not refused", () => {
    expect(
      load({
        [USER_CONFIG]: {
          mcp: {
            servers: {
              partial: {
                type: "http",
                url: "http://p",
                oauth: { type: "client_credentials", clientId: "x" },
              },
              loose: { type: "http", url: "http://l", oauth: { token: "t" } },
              signed: {
                type: "sse",
                url: "http://s",
                oauth: { type: "authorization_code", clientId: "c", redirectPath: "/cb" },
              },
            },
          },
        },
      }),
    ).toEqual({
      enabled: true,
      servers: [
        {
          name: "signed",
          scope: "user",
          type: "sse",
          url: "http://s",
          headers: [],
          oauth: { type: "authorization_code", clientId: "c", redirectPath: "/cb" },
        },
      ],
      warnings: [
        `Ignored MCP server "partial" in ${USER_CONFIG}: oauth.clientSecret: Invalid input: expected string, received undefined`,
        `Ignored MCP server "loose" in ${USER_CONFIG}: oauth.type: Invalid discriminator value. Expected 'client_credentials' | 'authorization_code'`,
      ],
    });
  });

  it("skips a config file it cannot read and still falls back, as ZCode does", () => {
    const unreadable = Object.assign(new Error("EISDIR: illegal operation on a directory, read"), {
      code: "EISDIR",
    });
    expect(
      load({
        [PKG_CONFIG]: unreadable,
        [PKG_FALLBACK]: { mcpServers: { b: { command: "b" } } },
      }),
    ).toEqual({
      enabled: true,
      servers: [
        {
          name: "b",
          scope: "workspace",
          command: "b",
          args: [],
          env: [],
          cwd: resolve("/repo/pkg"),
        },
      ],
      warnings: [`Ignored ${PKG_CONFIG}: EISDIR: illegal operation on a directory, read`],
    });
  });

  it("ignores a config file whose fields it reads are invalid, servers and features alike", () => {
    expect(
      load(
        {
          [USER_CONFIG]: {
            mcp: { servers: { u: { command: "u" } } },
            features: { mcp: "off" },
          },
          [USER_FALLBACK]: { mcpServers: { a: { command: "a" } } },
          [ROOT_CONFIG]: [],
          [PKG_ROOT_CONFIG]: { mcp: "none" },
          // ZCode does not read features from a workspace file.
          [PKG_CONFIG]: { features: "on", mcp: { servers: { w: { command: "w" } } } },
        },
        ["/repo"],
      ),
    ).toEqual({
      enabled: true,
      servers: [
        {
          name: "w",
          scope: "workspace",
          command: "w",
          args: [],
          env: [],
          cwd: resolve("/repo/pkg"),
        },
        { name: "a", scope: "user", command: "a", args: [], env: [] },
      ],
      warnings: [
        `Ignored ${ROOT_CONFIG}: Invalid input: expected object, received array`,
        `Ignored ${PKG_ROOT_CONFIG}: mcp: Invalid input: expected object, received string`,
        `Ignored ${USER_CONFIG}: features.mcp: Invalid input: expected boolean, received string`,
      ],
    });
  });

  it("reports MCP disabled only from the user config's features.mcp", () => {
    expect(load({ [USER_CONFIG]: { features: { mcp: false } } }).enabled).toBe(false);
    expect(load({ [PKG_ROOT_CONFIG]: { features: { mcp: false } } }).enabled).toBe(true);
  });
});

describe("mergeSessionMcpServers", () => {
  const user = { name: "files", scope: "user" as const, command: "fs", args: [], env: [] };

  function config(overrides: Partial<ZCodeMcpConfig>): () => ZCodeMcpConfig {
    return () => ({ enabled: true, servers: [user], warnings: [], ...overrides });
  }

  it("sends nothing without Paseo servers so ZCode loads its own config", () => {
    expect(mergeSessionMcpServers({}, config({}))).toEqual({ warnings: [] });
  });

  it("appends ZCode servers after Paseo servers and lets Paseo win a name clash", () => {
    expect(
      mergeSessionMcpServers(
        { files: { type: "stdio", command: "paseo-fs" } },
        config({
          servers: [user, { name: "other", scope: "workspace", command: "o", args: [], env: [] }],
          warnings: ["w"],
        }),
      ),
    ).toEqual({
      servers: [
        { name: "files", command: "paseo-fs", args: [], env: [] },
        { name: "other", scope: "workspace", command: "o", args: [], env: [] },
      ],
      warnings: ["w"],
    });
  });

  it("sends nothing when MCP is disabled in ZCode and says so", () => {
    expect(
      mergeSessionMcpServers({ p: { type: "http", url: "http://p" } }, config({ enabled: false })),
    ).toEqual({
      warnings: ["MCP is disabled in the ZCode config, so Paseo MCP servers were not attached"],
    });
  });
});
