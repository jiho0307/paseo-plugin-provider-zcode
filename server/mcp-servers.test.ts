import { describe, expect, it } from "vitest";
import {
  loadZCodeMcpConfig,
  type McpConfigFileSystem,
  mergeSessionMcpServers,
  toZCodeMcpServers,
  type ZCodeMcpConfig,
} from "./mcp-servers";

function createMemoryFileSystem(files: Record<string, unknown>, gitDirs: string[] = []) {
  const fs: McpConfigFileSystem = {
    readText(path) {
      const value = files[path];
      if (value === undefined) {
        return undefined;
      }
      return typeof value === "string" ? value : JSON.stringify(value);
    },
    exists(path) {
      return gitDirs.some((dir) => path === `${dir}/.git`);
    },
  };
  return fs;
}

const USER_CONFIG = "/data/.zcode/cli/config.json";

function load(files: Record<string, unknown>, gitDirs: string[] = []): ZCodeMcpConfig {
  return loadZCodeMcpConfig({
    cwd: "/repo/pkg",
    userConfigPath: USER_CONFIG,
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
          "/repo/zcode.json": {
            mcp: { servers: { root: { command: "root" }, shared: { command: "root-shared" } } },
          },
          "/repo/pkg/.zcode/config.json": {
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
      { name: "root", scope: "workspace", command: "root", args: [], env: [], cwd: "/repo" },
      {
        name: "shared",
        scope: "workspace",
        command: "pkg-shared",
        args: [],
        env: [],
        cwd: "/repo/pkg/tools",
      },
      { name: "same", scope: "user", command: "user", args: [], env: [] },
    ]);
  });

  it("reads only the working directory when it is not inside a git worktree", () => {
    expect(
      load({
        "/repo/zcode.json": { mcp: { servers: { root: { command: "root" } } } },
        "/repo/pkg/zcode.json": { mcp: { servers: { pkg: { url: "http://p" } } } },
      }).servers,
    ).toEqual([{ name: "pkg", scope: "workspace", type: "http", url: "http://p", headers: [] }]);
  });

  it("falls back to .agents/mcp.json for the user and the working directory config", () => {
    expect(
      load({
        "/home/u/.agents/mcp.json": { mcpServers: { a: { command: "a" } } },
        "/repo/pkg/.agents/mcp.json": { mcpServers: { b: { command: "b" } } },
      }).servers,
    ).toEqual([
      { name: "b", scope: "workspace", command: "b", args: [], env: [], cwd: "/repo/pkg" },
      { name: "a", scope: "user", command: "a", args: [], env: [] },
    ]);
  });

  it("ignores the fallback when the config file declares servers", () => {
    expect(
      load({
        [USER_CONFIG]: { mcp: { servers: { a: { command: "a" } } } },
        "/home/u/.agents/mcp.json": { mcpServers: { b: { command: "b" } } },
      }).servers,
    ).toEqual([{ name: "a", scope: "user", command: "a", args: [], env: [] }]);
  });

  it("skips invalid servers and unreadable files with a warning, as ZCode does", () => {
    expect(
      load({
        [USER_CONFIG]: {
          mcp: { servers: { bad: { command: "x", extra: true }, good: { command: "g" } } },
        },
        "/repo/pkg/zcode.json": "{not json",
      }),
    ).toEqual({
      enabled: true,
      servers: [{ name: "good", scope: "user", command: "g", args: [], env: [] }],
      warnings: [
        "Ignored /repo/pkg/zcode.json: invalid JSON",
        `Ignored MCP server "bad" in ${USER_CONFIG}: Unrecognized key: "extra"`,
      ],
    });
  });

  it("drops a fallback file whole when one of its servers is invalid", () => {
    expect(
      load({
        "/home/u/.agents/mcp.json": { mcpServers: { a: { command: "a" }, b: { args: [] } } },
      }),
    ).toMatchObject({
      servers: [],
      warnings: ['Ignored /home/u/.agents/mcp.json: invalid MCP server "b"'],
    });
  });

  it("reports MCP disabled only from the user config's features.mcp", () => {
    expect(load({ [USER_CONFIG]: { features: { mcp: false } } }).enabled).toBe(false);
    expect(load({ "/repo/pkg/zcode.json": { features: { mcp: false } } }).enabled).toBe(true);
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
