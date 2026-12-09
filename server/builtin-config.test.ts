import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDesktopVersionReader,
  desktopVersionFromInfoPlist,
  MissingZCodeEntryError,
  resolveBuiltinConfig,
  zcodeApiOrigin,
  type BuiltinConfigSources,
  type DesktopBundleSources,
} from "./builtin-config";
import type { ZCodeInstallation } from "./install";

const entry = "/usr/lib/zcode/glm/zcode.cjs";
const builtin = "/usr/lib/zcode/config/provider/zcode-builtin.json";
const endpoint = "endpoint-78d7c3bef4024722642626fe3669a799";
const cache = posix.join(
  "/data",
  ".zcode",
  "v2",
  "runtime",
  "provider",
  "linux-x86_64",
  "4.1.2",
  endpoint,
  "zcode-builtin.json",
);
const launch = {
  command: "/runtime/node",
  args: [entry, "app-server", "--stdio"],
  env: { ZCODE_DATA_BASE_DIR: "/data" },
};

function release(revision: number) {
  return JSON.stringify({
    schemaVersion: 1,
    revision,
    config: {
      providerConfigRules: { templateRules: [], providerRules: [] },
      modelConfigRules: { modelRules: [] },
    },
  });
}

function dependencies(cached?: string): BuiltinConfigSources {
  const files = new Map([[builtin, release(47)]]);
  if (cached !== undefined) files.set(cache, cached);
  return {
    read: (path: string) => files.get(path),
    desktopVersion: () => "4.1.2",
    platform: "linux",
    arch: "x64",
  };
}

describe("desktopVersionFromInfoPlist", () => {
  it("reads the short version string of a bundle", () => {
    expect(
      desktopVersionFromInfoPlist(`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleShortVersionString</key>
  <string>4.1.2</string>
  <key>CFBundleVersion</key>
  <string>4.1.2.11125</string>
</dict></plist>`),
    ).toBe("4.1.2");
  });

  it.each([
    undefined,
    "",
    "<key>CFBundleVersion</key><string>4.1.2.11125</string>",
    "<key>CFBundleShortVersionString</key><string></string>",
    "<key>CFBundleShortVersionString</key><string>../../elsewhere</string>",
  ])("returns undefined without a valid short version (%s)", (text) => {
    expect(desktopVersionFromInfoPlist(text)).toBeUndefined();
  });
});

const appAsar = "/usr/lib/zcode/app.asar";
const installation: ZCodeInstallation = {
  root: "/usr/lib/zcode",
  entry,
  builtinConfigPath: builtin,
  appAsarPath: appAsar,
  unpackedNodeModulesDir: "/usr/lib/zcode/app.asar.unpacked/node_modules",
};
const packageJson = '{"name":"zcode","version":"4.1.2"}';
const plist = join(installation.root, "..", "Info.plist");
const plistWithVersion = "<key>CFBundleShortVersionString</key><string>4.1.2</string>";

function header(size: number): string {
  return `{"files":{"package.json":{"size":${size},"offset":"0"}}}`;
}

/** An .asar file: its size fields, then the JSON header, then the files the header points at. */
function archive(
  json: string,
  metadata = "",
  headerSize = 8 + Buffer.byteLength(json),
  jsonSize = Buffer.byteLength(json),
): Buffer {
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSize, 4);
  prefix.writeUInt32LE(4 + jsonSize, 8);
  prefix.writeUInt32LE(jsonSize, 12);
  return Buffer.concat([prefix, Buffer.from(json), Buffer.from(metadata)]);
}

/** An .asar file whose only file is `metadata`, stored as package.json. */
function archiveOf(metadata: string): Buffer {
  return archive(header(Buffer.byteLength(metadata)), metadata);
}

/** One runtime's view of a bundle: the text files it can read, and the bytes when it can open it. */
function runtime(
  texts: Readonly<Record<string, string>> = {},
  bytes?: Buffer,
): DesktopBundleSources {
  return {
    read: (path) => texts[path],
    readBytes: (path, position, length) => {
      if (!bytes || path !== installation.appAsarPath || position + length > bytes.length) {
        return undefined;
      }
      return bytes.subarray(position, position + length);
    },
  };
}

/** The version read once, from a bundle whose files cannot be told apart from new ones. */
function versionFrom(runtime: DesktopBundleSources): string | undefined {
  return createDesktopVersionReader({ ...runtime, state: () => undefined })(installation);
}

describe("the Desktop version of an installation", () => {
  it("reads package.json out of the archive on Node, which opens an .asar file as a file", () => {
    expect(versionFrom(runtime({}, archiveOf(packageJson)))).toBe("4.1.2");
  });

  it("reads package.json inside the archive on Electron, which treats an .asar file as a directory", () => {
    expect(versionFrom(runtime({ [join(appAsar, "package.json")]: packageJson }))).toBe("4.1.2");
  });

  it("takes the version from Info.plist and leaves the archive alone", () => {
    const version = versionFrom({
      read: (path) => (path === plist ? plistWithVersion : undefined),
      readBytes: () => {
        throw new Error("The archive was read");
      },
    });
    expect(version).toBe("4.1.2");
  });

  it("reads nothing for the layout of the install script, which has no Desktop archive", () => {
    const reader = createDesktopVersionReader({
      read: () => {
        throw new Error("A file was read");
      },
      readBytes: () => {
        throw new Error("The archive was read");
      },
      state: () => {
        throw new Error("The archive was looked at");
      },
    });
    expect(reader({ ...installation, appAsarPath: undefined })).toBeUndefined();
  });

  it("returns undefined when no file of the bundle holds a version", () => {
    expect(versionFrom(runtime())).toBeUndefined();
  });

  it.each([
    ["a file shorter than its size fields", Buffer.alloc(8)],
    ["size fields that leave no room for the JSON", archive("{", packageJson, 8, 2)],
    ["a header that is not JSON", archive("{", packageJson)],
    ["a header without package.json", archive('{"files":{"other.json":{"size":1,"offset":"0"}}}')],
    ["a package.json beyond the end of the file", archive(header(9999), packageJson)],
    ["a package.json larger than 1 MiB", archive(header(2 * 1024 * 1024), packageJson)],
    ["a package.json without a version", archiveOf('{"name":"zcode"}')],
    ["a package.json with a malformed version", archiveOf('{"version":"4.1"}')],
  ])("returns undefined for %s", (_, bytes) => {
    expect(versionFrom(runtime({}, bytes))).toBeUndefined();
  });
});

describe("a reader of the Desktop version", () => {
  /** A bundle on Node whose archive a test rewrites, which notes every read of the archive. */
  function nodeBundle() {
    let archive: Buffer = Buffer.alloc(0);
    let state = { size: 0, mtimeMs: 0 };
    const reads: string[] = [];
    const sources = {
      read: () => undefined,
      readBytes: (path: string, position: number, length: number) => {
        if (path !== installation.appAsarPath) return undefined;
        reads.push(`${position}:${length}`);
        return archive.subarray(position, position + length);
      },
      state: (path: string) => (path === installation.appAsarPath ? state : undefined),
    };
    return {
      sources,
      reads,
      /** Writes the archive as ZCode writes it when it updates: new bytes, new time. */
      write(bytes: Buffer, mtimeMs: number) {
        archive = bytes;
        state = { size: bytes.length, mtimeMs };
      },
    };
  }

  it("opens the archive once for as long as it stays as it is", () => {
    const bundle = nodeBundle();
    bundle.write(archiveOf(packageJson), 1);
    const desktopVersion = createDesktopVersionReader(bundle.sources);

    expect([
      desktopVersion(installation),
      desktopVersion(installation),
      desktopVersion(installation),
    ]).toEqual(["4.1.2", "4.1.2", "4.1.2"]);
    // The prefix, the header, and package.json: once.
    expect(bundle.reads).toEqual([
      "0:16",
      `16:${Buffer.byteLength(header(packageJson.length))}`,
      `${16 + Buffer.byteLength(header(packageJson.length))}:${packageJson.length}`,
    ]);
  });

  it("opens the archive again once it was written", () => {
    const bundle = nodeBundle();
    bundle.write(archiveOf(packageJson), 1);
    const desktopVersion = createDesktopVersionReader(bundle.sources);
    const before = desktopVersion(installation);

    bundle.write(archiveOf('{"version":"4.2.0"}'), 2);

    expect([before, desktopVersion(installation)]).toEqual(["4.1.2", "4.2.0"]);
    expect(bundle.reads).toHaveLength(6);
  });

  it("remembers no version from an archive that holds none", () => {
    const bundle = nodeBundle();
    bundle.write(archiveOf('{"name":"zcode"}'), 1);
    const desktopVersion = createDesktopVersionReader(bundle.sources);

    expect([desktopVersion(installation), desktopVersion(installation)]).toEqual([
      undefined,
      undefined,
    ]);
    // A file that is still being written may hold the version a moment later.
    expect(bundle.reads).toHaveLength(6);
  });

  it("opens the archive every time when its state cannot be looked at", () => {
    const bundle = nodeBundle();
    bundle.write(archiveOf(packageJson), 1);
    const desktopVersion = createDesktopVersionReader({
      ...bundle.sources,
      state: () => undefined,
    });

    expect([desktopVersion(installation), desktopVersion(installation)]).toEqual([
      "4.1.2",
      "4.1.2",
    ]);
    expect(bundle.reads).toHaveLength(6);
  });
});

describe("zcodeApiOrigin", () => {
  it.each<{ what: string; env: Record<string, string>; origin: string }>([
    { what: "the origin ZCode is served from", env: {}, origin: "https://zcode.z.ai" },
    {
      what: "the base URL the launch names, by its origin",
      env: { ZCODE_BASE_URL: "https://zcode.example/api" },
      origin: "https://zcode.example",
    },
    {
      what: "the base URL the launch names without the user and the password in it",
      env: { ZCODE_BASE_URL: "https://user:pass@zcode.example/api" },
      origin: "https://zcode.example",
    },
    {
      what: "the endpoint origin the launch names when it names no base URL",
      env: { ZCODE_ENDPOINT_ORIGIN: "https://endpoint.example" },
      origin: "https://endpoint.example",
    },
    {
      what: "a base URL over the endpoint origin",
      env: {
        ZCODE_BASE_URL: "https://zcode.example",
        ZCODE_ENDPOINT_ORIGIN: "https://endpoint.example",
      },
      origin: "https://zcode.example",
    },
    {
      what: "the base URL of the production environment",
      env: {
        ZCODE_PRODUCTION_BASE_URL: "https://prod.example",
        ZCODE_TEST_BASE_URL: "https://test.example",
      },
      origin: "https://prod.example",
    },
    {
      what: "the base URL of the test environment, which the launch names with space and capitals",
      env: {
        ZCODE_ENV: " Test ",
        ZCODE_PRODUCTION_BASE_URL: "https://prod.example",
        ZCODE_TEST_BASE_URL: "https://test.example",
      },
      origin: "https://test.example",
    },
    {
      what: "a base URL over the base URL of the environment",
      env: {
        ZCODE_ENV: "test",
        ZCODE_BASE_URL: "https://zcode.example",
        ZCODE_TEST_BASE_URL: "https://test.example",
      },
      origin: "https://zcode.example",
    },
    {
      what: "the endpoint origin while the base URL is blank",
      env: { ZCODE_BASE_URL: "  ", ZCODE_ENDPOINT_ORIGIN: "https://endpoint.example" },
      origin: "https://endpoint.example",
    },
  ])("resolves $what", ({ env, origin }) => {
    expect(zcodeApiOrigin(env)).toBe(origin);
  });

  it.each<{ what: string; env: Record<string, string> }>([
    {
      what: "names a protocol other than http and https",
      env: { ZCODE_BASE_URL: "ftp://zcode.example" },
    },
    { what: "names no URL", env: { ZCODE_BASE_URL: "zcode.example" } },
  ])("resolves no origin while the launch $what", ({ env }) => {
    expect(zcodeApiOrigin(env)).toBeUndefined();
  });
});

describe("resolveBuiltinConfig", () => {
  it("selects the newer Desktop cache and retains its bytes for the runtime snapshot", () => {
    expect(resolveBuiltinConfig(launch, dependencies(release(50)))).toEqual({
      path: cache,
      revision: 50,
      appVersion: "4.1.2",
      cachedContent: release(50),
    });
  });

  it("looks for the cache in the data directory ZCode takes, below the home directory for ~/", () => {
    const homeCache = posix.join(homedir(), "zc", posix.relative("/data", cache));
    const deps: BuiltinConfigSources = {
      ...dependencies(),
      read: (path) =>
        path === homeCache ? release(50) : path === builtin ? release(47) : undefined,
    };

    expect(resolveBuiltinConfig({ ...launch, env: { ZCODE_DATA_BASE_DIR: "~/zc" } }, deps)).toEqual(
      { path: homeCache, revision: 50, appVersion: "4.1.2", cachedContent: release(50) },
    );
  });

  it.each([undefined, release(46), release(47), "{", '{"schemaVersion":1,"revision":99}'])(
    "uses the bundled release when the matching cache is unavailable or unsuitable (%s)",
    (candidate) => {
      expect(resolveBuiltinConfig(launch, dependencies(candidate))).toEqual({
        path: builtin,
        revision: 47,
        appVersion: "4.1.2",
      });
    },
  );

  it("takes the Desktop version from the installation the launch runs", () => {
    let inspected: ZCodeInstallation | undefined;
    const result = resolveBuiltinConfig(launch, {
      ...dependencies(),
      desktopVersion(installation) {
        inspected = installation;
        return undefined;
      },
    });
    expect(result).toEqual({ path: builtin, revision: 47 });
    expect(inspected).toEqual({
      root: "/usr/lib/zcode",
      entry,
      builtinConfigPath: builtin,
      appAsarPath: "/usr/lib/zcode/app.asar",
      unpackedNodeModulesDir: "/usr/lib/zcode/app.asar.unpacked/node_modules",
    });
  });

  it("derives the bundled path and the cache name from a launch on Windows", () => {
    const windowsLaunch = {
      command: "C:\\runtime\\node.exe",
      args: ["D:\\Apps\\ZCode\\resources\\glm\\zcode.cjs", "app-server", "--stdio"],
      env: { ZCODE_DATA_BASE_DIR: "D:\\data" },
    };
    const windowsBuiltin = "D:\\Apps\\ZCode\\resources\\config\\provider\\zcode-builtin.json";
    const windowsCache = win32.join(
      "D:\\data",
      ".zcode",
      "v2",
      "runtime",
      "provider",
      "windows-x86_64",
      "4.1.2",
      endpoint,
      "zcode-builtin.json",
    );
    const deps: BuiltinConfigSources = {
      read: (path) => {
        if (path === windowsBuiltin) return release(47);
        if (path === windowsCache) return release(50);
        return undefined;
      },
      desktopVersion: () => "4.1.2",
      platform: "win32",
      arch: "x64",
    };
    expect(resolveBuiltinConfig(windowsLaunch, deps)).toEqual({
      path: windowsCache,
      revision: 50,
      appVersion: "4.1.2",
      cachedContent: release(50),
    });
  });

  it.each<Record<string, string>>([
    { ZCODE_DATA_BASE_DIR: "/other" },
    { ZCODE_TEST_BASE_URL: "https://example.com", ZCODE_ENV: "test" },
    { ZCODE_BASE_URL: "https://example.com", ZCODE_ENDPOINT_ORIGIN: "https://zcode.z.ai" },
  ])("isolates cache lookup to the launch data directory and endpoint (%j)", (env) => {
    expect(
      resolveBuiltinConfig(
        { ...launch, env: { ...launch.env, ...env } },
        dependencies(release(50)),
      ),
    ).toEqual({
      path: builtin,
      revision: 47,
      appVersion: "4.1.2",
    });
  });

  it("normalizes the endpoint origin and honors the explicit path", () => {
    const deps = dependencies(release(50));
    expect(
      resolveBuiltinConfig(
        { ...launch, env: { ...launch.env, ZCODE_BASE_URL: "https://ZCODE.Z.AI/ignored" } },
        deps,
      ).path,
    ).toBe(cache);
    expect(
      resolveBuiltinConfig(
        { ...launch, env: { ...launch.env, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: " /custom.json " } },
        deps,
      ),
    ).toEqual({ path: "/custom.json", appVersion: "4.1.2" });
  });

  it("ignores the cache when the installed Desktop version or platform differs", () => {
    const deps = dependencies(release(50));
    const variants: Array<{ sources: BuiltinConfigSources; appVersion?: string }> = [
      { sources: { ...deps, desktopVersion: () => "4.0.0" }, appVersion: "4.0.0" },
      { sources: { ...deps, desktopVersion: () => undefined } },
      { sources: { ...deps, platform: "darwin" }, appVersion: "4.1.2" },
    ];
    for (const { sources, appVersion } of variants) {
      expect(resolveBuiltinConfig(launch, sources)).toEqual({
        path: builtin,
        revision: 47,
        appVersion,
      });
    }
  });

  it("fails with MissingZCodeEntryError when the launch names no entry", () => {
    expect(() =>
      resolveBuiltinConfig(
        { command: "zcode", args: ["app-server", "--stdio"], env: {} },
        dependencies(),
      ),
    ).toThrow(MissingZCodeEntryError);
  });

  it("keeps an explicit path working for a launch that names no entry", () => {
    expect(
      resolveBuiltinConfig(
        {
          command: "zcode",
          args: ["app-server", "--stdio"],
          env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/custom.json" },
        },
        { ...dependencies(), read: (path) => (path === "/custom.json" ? release(47) : undefined) },
      ),
    ).toEqual({ path: "/custom.json", revision: 47 });
  });

  it("treats a blank explicit path as unset", () => {
    expect(
      resolveBuiltinConfig(
        { ...launch, env: { ...launch.env, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "   " } },
        dependencies(),
      ),
    ).toEqual({ path: builtin, revision: 47, appVersion: "4.1.2" });
    expect(() =>
      resolveBuiltinConfig(
        {
          command: "zcode",
          args: ["app-server", "--stdio"],
          env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "" },
        },
        dependencies(),
      ),
    ).toThrow(MissingZCodeEntryError);
  });
});
