import { win32 } from "node:path";
import type { ProviderEvent, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { installationForLaunch, type ZCodeInstallSources } from "./install";
import { createZCodeProvider, UnsupportedProviderProtocolError } from "./provider";
import {
  createFakeZCodeTransport,
  desktopLaunch,
  flushMicrotasks,
  keepBuiltinConfigInPlace,
} from "./provider-fixtures";

const NODE_RUNTIME = { execPath: "/runtime/node", electron: false };
const CUSTOM_LAUNCH = {
  command: "/custom/node",
  args: ["/custom/zcode.cjs", "app-server", "--stdio"],
  env: {},
};

function installSourcesWith(...entries: string[]): ZCodeInstallSources {
  const files = new Set(entries);
  return {
    platform: "linux",
    env: {},
    homedir: "/home/user",
    exists: (path) => files.has(path),
    readInstallLocation: () => undefined,
  };
}

describe("ZCode provider launch", () => {
  it("registers ZCode metadata and a command that runs the found entry with the runtime", () => {
    const provider = createZCodeProvider({
      installSources: installSourcesWith("/usr/lib/zcode/glm/zcode.cjs"),
      runtime: NODE_RUNTIME,
    });

    expect(provider.id).toBe("zcode");
    expect(provider.label).toBe("ZCode");
    expect(provider.icon).toBe("icon.svg");
    expect(provider.command).toEqual([
      "/runtime/node",
      "/usr/lib/zcode/glm/zcode.cjs",
      "app-server",
      "--stdio",
    ]);
    expect(provider.docsUrl).toBe(
      "https://github.com/jiho0307/paseo-plugin-provider-zcode#quick-start",
    );
  });

  it("searches the machine once for the registration and for a launch that names no entry", () => {
    const checked: string[] = [];
    const sources = installSourcesWith("/usr/lib/zcode/glm/zcode.cjs");
    const counted: ZCodeInstallSources = {
      ...sources,
      exists(path) {
        checked.push(path);
        return sources.exists(path);
      },
    };
    createZCodeProvider({ installSources: counted, runtime: NODE_RUNTIME });

    expect(
      installationForLaunch({ command: "zcode", args: ["app-server"], env: {} }, counted)?.entry,
    ).toBe("/usr/lib/zcode/glm/zcode.cjs");
    expect(checked).toEqual([
      "/opt/ZCode/resources/glm/zcode.cjs",
      "/usr/share/zcode/resources/glm/zcode.cjs",
      "/usr/lib/zcode/glm/zcode.cjs",
    ]);
  });

  it("registers the first candidate when no installation is found", () => {
    const provider = createZCodeProvider({
      installSources: installSourcesWith(),
      runtime: NODE_RUNTIME,
    });

    expect(provider.command).toEqual([
      "/runtime/node",
      "/opt/ZCode/resources/glm/zcode.cjs",
      "app-server",
      "--stdio",
    ]);
  });

  it("registers an entry to explain when a platform names no candidate at all", async () => {
    // Windows names no fixed directory without LOCALAPPDATA and ProgramFiles, and its registry
    // may hold no install directory either.
    const provider = createZCodeProvider({
      installSources: {
        platform: "win32",
        env: {},
        homedir: "C:\\Users\\user",
        exists: () => false,
        readInstallLocation: () => undefined,
      },
      runtime: NODE_RUNTIME,
    });

    expect(provider.command).toEqual(["/runtime/node", "zcode.cjs", "app-server", "--stdio"]);
    await expect(
      provider.status?.({
        launch: { command: "/runtime/node", args: ["zcode.cjs", "app-server", "--stdio"], env: {} },
      }),
    ).resolves.toEqual({
      available: false,
      diagnostic:
        `ZCode was not found at ${win32.resolve("zcode.cjs")}\n` +
        "Install ZCode Desktop, or point agents.providers.zcode.command at its zcode.cjs.",
    });
  });

  it("reports an unreadable built-in configuration from the effective launch", async () => {
    const configPath = "/custom/zcode-builtin.json";
    const provider = createZCodeProvider({
      installSources: installSourcesWith("/usr/lib/zcode/glm/zcode.cjs"),
      async accessBuiltinConfig(path) {
        expect(path).toBe(configPath);
        return Promise.reject(new Error("File is unreadable"));
      },
    });

    await expect(
      provider.status?.({
        launch: {
          ...desktopLaunch(),
          env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: ` ${configPath} ` },
        },
      }),
    ).resolves.toEqual({
      available: false,
      diagnostic:
        `Cannot read ZCode built-in provider configuration: ${configPath}. ` +
        "Set ZCODE_BUILTIN_PROVIDER_CONFIG_FILE in agents.providers.zcode.env to the " +
        "zcode-builtin.json of a ZCode Desktop installation.",
    });
  });

  it("names the entry and every path it checked when ZCode is not installed", async () => {
    const provider = createZCodeProvider({
      installSources: installSourcesWith(),
      runtime: NODE_RUNTIME,
    });
    const entry = "/opt/ZCode/resources/glm/zcode.cjs";

    await expect(
      provider.status?.({
        launch: { command: "/runtime/node", args: [entry, "app-server", "--stdio"], env: {} },
      }),
    ).resolves.toEqual({
      available: false,
      diagnostic:
        `ZCode was not found at ${entry}\n` +
        "Looked for: /opt/ZCode/resources/glm/zcode.cjs, /usr/share/zcode/resources/glm/zcode.cjs, /usr/lib/zcode/glm/zcode.cjs, /home/user/.zcode/runtime/current/agent/zcode.cjs\n" +
        "Install ZCode Desktop, or point agents.providers.zcode.command at its zcode.cjs.",
    });
  });

  it("reports an absent entry of an overridden command without the candidate list", async () => {
    const provider = createZCodeProvider({
      installSources: installSourcesWith(),
      runtime: NODE_RUNTIME,
    });

    await expect(provider.status?.({ launch: CUSTOM_LAUNCH })).resolves.toEqual({
      available: false,
      diagnostic:
        "ZCode was not found at /custom/zcode.cjs\n" +
        "Install ZCode Desktop, or point agents.providers.zcode.command at its zcode.cjs.",
    });
  });

  it("explains a launch that names no entry", async () => {
    const provider = createZCodeProvider({
      installSources: installSourcesWith(),
      runtime: NODE_RUNTIME,
    });

    await expect(
      provider.status?.({ launch: { command: "zcode", args: ["app-server", "--stdio"], env: {} } }),
    ).resolves.toEqual({
      available: false,
      diagnostic:
        "The ZCode launch names no JavaScript entry such as zcode.cjs. Set agents.providers.zcode.command to run zcode.cjs with node, or set ZCODE_BUILTIN_PROVIDER_CONFIG_FILE in agents.providers.zcode.env",
    });
  });

  it("names the entry it resolved when the launch is ready", async () => {
    const provider = createZCodeProvider({
      installSources: installSourcesWith("/custom/zcode.cjs"),
      accessBuiltinConfig: async () => {},
    });

    await expect(
      provider.status?.({
        launch: {
          ...CUSTOM_LAUNCH,
          env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/custom/zcode-builtin.json" },
        },
      }),
    ).resolves.toEqual({ available: true, diagnostic: "ZCode resolved to /custom/zcode.cjs" });
  });

  it("inspects the CLI version using the resolved launch and its environment", async () => {
    const signal = new AbortController().signal;
    const provider = createZCodeProvider({
      installSources: installSourcesWith("/custom/zcode.cjs"),
      async runVersionCommand(command, args, options) {
        expect(command).toBe("/custom/node");
        expect(args).toEqual(["/custom/zcode.cjs", "--version"]);
        expect(options).toMatchObject({
          env: { PATH: "/custom/bin", ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/custom/provider.json" },
          signal,
        });
        return { stdout: "0.18.3\n", stderr: "" };
      },
    });

    await expect(
      provider.installation?.inspect?.({
        launch: {
          resolved: true,
          command: "/custom/node",
          args: ["/custom/zcode.cjs", "app-server", "--stdio"],
          env: { PATH: "/custom/bin", ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/custom/provider.json" },
        },
        signal,
      }),
    ).resolves.toEqual({ status: "installed", version: "0.18.3" });
  });

  it("sets ELECTRON_RUN_AS_NODE in the version probe under an Electron runtime", async () => {
    const provider = createZCodeProvider({
      installSources: installSourcesWith("/custom/zcode.cjs"),
      runtime: { execPath: "/runtime/paseo", electron: true },
      async runVersionCommand(_command, _args, options) {
        return { stdout: `${options?.env?.ELECTRON_RUN_AS_NODE}\n`, stderr: "" };
      },
    });

    await expect(
      provider.installation?.inspect?.({
        launch: { ...CUSTOM_LAUNCH, resolved: true, command: "/runtime/paseo" },
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ status: "installed", version: "1" });
  });

  it("reports a resolved runtime as not installed when the entry is missing", async () => {
    const provider = createZCodeProvider({
      installSources: installSourcesWith(),
      async runVersionCommand() {
        throw new Error("A missing entry cannot be probed");
      },
    });

    await expect(
      provider.installation?.inspect?.({
        launch: { ...CUSTOM_LAUNCH, resolved: true },
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ status: "not_installed" });
  });

  it("reports an unresolved CLI as not installed", async () => {
    const provider = createZCodeProvider({
      async runVersionCommand() {
        throw new Error("An unresolved CLI cannot be probed");
      },
    });

    await expect(
      provider.installation?.inspect?.({
        launch: { resolved: false, command: "zcode", args: [], env: {} },
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ status: "not_installed" });
  });

  it.each([
    { runtime: "Electron", electron: true, expected: "1" },
    { runtime: "Node", electron: false, expected: undefined },
  ])(
    "sets ELECTRON_RUN_AS_NODE to $expected in the app-server environment under $runtime",
    async ({ electron, expected }) => {
      const fake = createFakeZCodeTransport();
      let spawned: ProviderLaunch | undefined;
      const provider = createZCodeProvider({
        installSources: installSourcesWith(),
        runtime: { execPath: "/runtime/paseo", electron },
        createTransport(launch) {
          spawned = launch;
          return fake.transport;
        },
        prepareTransport: async () => {},
        pinBuiltinConfig: keepBuiltinConfigInPlace,
        resolveCatalog: () => ({ models: [], modes: [] }),
      });

      const connection = await provider.connect({
        versions: [1],
        capabilities: ["prompt.message"],
        launch: { ...desktopLaunch(), env: { PATH: "/usr/bin" } },
      });
      await connection.close();

      expect(spawned?.command).toBe("/runtime/node");
      expect(spawned?.env.PATH).toBe("/usr/bin");
      expect(spawned?.env.ELECTRON_RUN_AS_NODE).toBe(expected);
    },
  );

  it("shares one catalogue key across targets for the same launch", async () => {
    const provider = createZCodeProvider({ osKeyFingerprint: async () => null });
    const launch = {
      command: "/custom/node",
      args: ["/custom/zcode.cjs", "app-server", "--stdio"],
      env: { PATH: "/custom/bin", ZCODE_CREDENTIAL_SECRET: "secret-a" },
    };
    const reorderedLaunch = {
      ...launch,
      env: { ZCODE_CREDENTIAL_SECRET: "secret-a", PATH: "/custom/bin" },
    };

    const globalKey = await provider.getCatalogCacheKey?.({ scope: "global", launch });
    const workspaceKey = await provider.getCatalogCacheKey?.({
      scope: "workspace",
      cwd: "/repo",
      force: true,
      launch: reorderedLaunch,
    });
    const otherSecretKey = await provider.getCatalogCacheKey?.({
      scope: "global",
      launch: { ...launch, env: { ...launch.env, ZCODE_CREDENTIAL_SECRET: "secret-b" } },
    });

    expect(globalKey).toMatch(/^[0-9a-f]{64}$/);
    expect(workspaceKey).toBe(globalKey);
    expect(otherSecretKey).not.toBe(globalKey);
    expect(globalKey).not.toContain("secret-a");
  });

  it("keeps target-specific catalogue caching without a launch", async () => {
    const provider = createZCodeProvider();

    await expect(provider.getCatalogCacheKey?.({ scope: "global" })).resolves.toBeUndefined();
  });

  // A catalogue lists no account model before the key is on hand or after ZCode rotates it.
  it("keeps catalogues apart across a missing, loaded, and rotated OS keyring key", async () => {
    let fingerprint: string | null = null;
    const launch = {
      command: "/custom/node",
      args: ["/custom/zcode.cjs", "app-server", "--stdio"],
      env: {},
    };
    const provider = createZCodeProvider({
      selectBuiltinConfig: () => ({ path: "/fixture/bundled.json", revision: 47 }),
      osKeyFingerprint: async () => fingerprint,
    });

    const keyBefore = await provider.getCatalogCacheKey?.({ scope: "global", launch });
    fingerprint = "a".repeat(24);
    const keyAfter = await provider.getCatalogCacheKey?.({ scope: "global", launch });
    fingerprint = "b".repeat(24);
    const keyRotated = await provider.getCatalogCacheKey?.({ scope: "global", launch });

    expect(keyBefore).toMatch(/^[0-9a-f]{64}$/);
    expect(keyAfter).not.toBe(keyBefore);
    expect(keyRotated).not.toBe(keyBefore);
    expect(keyRotated).not.toBe(keyAfter);
    expect(await provider.getCatalogCacheKey?.({ scope: "global", launch })).toBe(keyRotated);
  });

  // The key of a catalogue waits for the load of the OS keyring key, as the preparation of a
  // connection does, so that Paseo files a catalogue under the key it is read with.
  it("waits for the fingerprint of the OS keyring key before it names the key of a catalogue", async () => {
    const fingerprint = Promise.withResolvers<string | null>();
    const provider = createZCodeProvider({
      selectBuiltinConfig: () => ({ path: "/fixture/bundled.json", revision: 47 }),
      osKeyFingerprint: () => fingerprint.promise,
    });
    const launch = {
      command: "/custom/node",
      args: ["/custom/zcode.cjs", "app-server", "--stdio"],
      env: {},
    };

    let key: string | undefined;
    const computing = provider.getCatalogCacheKey?.({ scope: "global", launch }).then((value) => {
      key = value;
      return value;
    });
    await flushMicrotasks();
    expect(key).toBeUndefined();

    fingerprint.resolve(null);
    await expect(computing).resolves.toMatch(/^[0-9a-f]{64}$/);
  });

  it("answers a catalog request from the configuration the process of the connection runs", async () => {
    const { transport } = createFakeZCodeTransport();
    const launch = { command: "/fixture/zcode", args: [], env: {} };
    const startedPath = "/fixture/bundled.json";
    const newerPath = "/fixture/cache.json";
    let selection = { path: startedPath, revision: 47 };
    const catalogPaths: (string | undefined)[] = [];
    const provider = createZCodeProvider({
      selectBuiltinConfig: () => selection,
      osKeyFingerprint: async () => null,
      createTransport(runtimeLaunch) {
        expect(runtimeLaunch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(startedPath);
        return transport;
      },
      async prepareTransport(_transport, runtimeLaunch) {
        expect(runtimeLaunch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(startedPath);
      },
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog(catalogLaunch) {
        catalogPaths.push(catalogLaunch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
        return { models: [], modes: [] };
      },
    });
    const oldKey = await provider.getCatalogCacheKey?.({ scope: "global", launch });
    const connection = await provider.connect({ versions: [1], capabilities: [], launch });
    let newerKey: string | undefined;
    try {
      // The cache of Desktop holds a newer release while the connection is open. Paseo files the
      // list the connection answers under the key, so the key names the release it runs.
      selection = { path: newerPath, revision: 50 };
      expect(await provider.getCatalogCacheKey?.({ scope: "global", launch })).toBe(oldKey);
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      await connection.send({ type: "catalog", requestId: "refreshed" });
      await flushMicrotasks();
      expect(events).toEqual([
        { type: "catalog", requestId: "refreshed", catalog: { models: [], modes: [] } },
        { type: "request.completed", requestId: "refreshed" },
      ]);
      // The process still runs the release it started with, so the list describes that one.
      expect(catalogPaths).toEqual([startedPath]);
    } finally {
      await connection.close();
      newerKey = await provider.getCatalogCacheKey?.({ scope: "global", launch });
    }
    // The next connection runs the newer release, which a key of its own keeps apart.
    expect(newerKey).not.toBe(oldKey);
  });

  it("removes the pinned built-in configuration once the connection is closed", async () => {
    const { transport } = createFakeZCodeTransport();
    let disposals = 0;
    const provider = createZCodeProvider({
      selectBuiltinConfig: () => ({ path: "/fixture/bundled.json", revision: 47 }),
      pinBuiltinConfig: (launch) => ({
        launch,
        dispose: () => {
          disposals += 1;
        },
      }),
      createTransport: () => transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: [] }),
    });
    const launch = { command: "/fixture/zcode", args: [], env: {} };

    const connection = await provider.connect({ versions: [1], capabilities: [], launch });
    expect(disposals).toBe(0);

    await connection.close();
    await connection.close();

    expect(disposals).toBe(1);
  });

  it("removes the pinned built-in configuration when preparing the transport fails", async () => {
    const { transport, isClosed } = createFakeZCodeTransport();
    const failure = new Error("ZCode did not accept the account configuration");
    let disposals = 0;
    const provider = createZCodeProvider({
      selectBuiltinConfig: () => ({ path: "/fixture/bundled.json", revision: 47 }),
      pinBuiltinConfig: (launch) => ({
        launch,
        dispose: () => {
          disposals += 1;
        },
      }),
      createTransport: () => transport,
      prepareTransport: async () => {
        throw failure;
      },
      resolveCatalog: () => ({ models: [], modes: [] }),
    });

    await expect(
      provider.connect({
        versions: [1],
        capabilities: [],
        launch: { command: "/fixture/zcode", args: [], env: {} },
      }),
    ).rejects.toBe(failure);

    expect(isClosed()).toBe(true);
    expect(disposals).toBe(1);
  });

  it("rejects connect when protocol version 1 is not offered", async () => {
    const provider = createZCodeProvider();

    await expect(
      provider.connect({
        versions: [2],
        capabilities: ["prompt.message"],
        launch: desktopLaunch(),
      }),
    ).rejects.toThrow(UnsupportedProviderProtocolError);
  });
});
