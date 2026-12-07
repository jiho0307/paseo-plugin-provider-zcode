import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  desktopVersionFromInfoPlist,
  desktopVersionFromInstallation,
  MissingZCodeEntryError,
  resolveBuiltinConfig,
  type BuiltinConfigSources,
  type DesktopBundleSources,
} from "./builtin-config";
import type { ZCodeInstallation } from "./install";

const entry = "/usr/lib/zcode/glm/zcode.cjs";
const builtin = "/usr/lib/zcode/config/provider/zcode-builtin.json";
const endpoint = "endpoint-78d7c3bef4024722642626fe3669a799";
const cache = join(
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

const installation: ZCodeInstallation = {
  root: "/usr/lib/zcode",
  entry,
  builtinConfigPath: builtin,
  appAsarPath: "/usr/lib/zcode/app.asar",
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

describe("desktopVersionFromInstallation", () => {
  it("reads package.json out of the archive on Node, which opens an .asar file as a file", () => {
    expect(desktopVersionFromInstallation(installation, runtime({}, archiveOf(packageJson)))).toBe(
      "4.1.2",
    );
  });

  it("reads package.json inside the archive on Electron, which treats an .asar file as a directory", () => {
    expect(
      desktopVersionFromInstallation(
        installation,
        runtime({ [join(installation.appAsarPath, "package.json")]: packageJson }),
      ),
    ).toBe("4.1.2");
  });

  it("takes the version from Info.plist and leaves the archive alone", () => {
    const version = desktopVersionFromInstallation(installation, {
      read: (path) => (path === plist ? plistWithVersion : undefined),
      readBytes: () => {
        throw new Error("The archive was read");
      },
    });
    expect(version).toBe("4.1.2");
  });

  it("returns undefined when no file of the bundle holds a version", () => {
    expect(desktopVersionFromInstallation(installation, runtime())).toBeUndefined();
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
    expect(desktopVersionFromInstallation(installation, runtime({}, bytes))).toBeUndefined();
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
    const windowsCache = join(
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
