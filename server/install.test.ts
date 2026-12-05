import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  entryFromArgs,
  installationFromEntry,
  installationForLaunch,
  installationFromLaunch,
  searchZCodeInstallation,
  type WindowsRegistryRoot,
  type ZCodeInstallSources,
} from "./install";

const registryKey = "Software\\268ce9e6-a30b-5890-ad18-d4b3ebba5377";

function sources(
  overrides: Partial<ZCodeInstallSources> = {},
  existing: readonly string[] = [],
): ZCodeInstallSources {
  const files = new Set(existing);
  return {
    platform: "linux",
    env: {},
    homedir: "/home/user",
    exists: (path) => files.has(path),
    readInstallLocation: () => undefined,
    ...overrides,
  };
}

describe("installationFromEntry", () => {
  it("derives every Desktop path from two directories above the entry", () => {
    expect(installationFromEntry("/opt/ZCode/resources/glm/zcode.cjs", "linux")).toEqual({
      root: "/opt/ZCode/resources",
      entry: "/opt/ZCode/resources/glm/zcode.cjs",
      builtinConfigPath: "/opt/ZCode/resources/config/provider/zcode-builtin.json",
      appAsarPath: "/opt/ZCode/resources/app.asar",
      unpackedNodeModulesDir: "/opt/ZCode/resources/app.asar.unpacked/node_modules",
    });
    expect(installationFromEntry("D:\\Apps\\ZCode\\resources\\glm\\zcode.cjs", "win32")).toEqual({
      root: "D:\\Apps\\ZCode\\resources",
      entry: "D:\\Apps\\ZCode\\resources\\glm\\zcode.cjs",
      builtinConfigPath: "D:\\Apps\\ZCode\\resources\\config\\provider\\zcode-builtin.json",
      appAsarPath: "D:\\Apps\\ZCode\\resources\\app.asar",
      unpackedNodeModulesDir: "D:\\Apps\\ZCode\\resources\\app.asar.unpacked\\node_modules",
    });
    expect(
      installationFromEntry("/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs", "darwin"),
    ).toEqual({
      root: "/Applications/ZCode.app/Contents/Resources",
      entry: "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
      builtinConfigPath:
        "/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json",
      appAsarPath: "/Applications/ZCode.app/Contents/Resources/app.asar",
      unpackedNodeModulesDir:
        "/Applications/ZCode.app/Contents/Resources/app.asar.unpacked/node_modules",
    });
  });

  it("resolves a relative entry against the working directory of the plugin", () => {
    const root = resolve("resources");
    expect(installationFromEntry("resources/glm/zcode.cjs", process.platform)).toEqual({
      root,
      entry: resolve("resources/glm/zcode.cjs"),
      builtinConfigPath: join(root, "config", "provider", "zcode-builtin.json"),
      appAsarPath: join(root, "app.asar"),
      unpackedNodeModulesDir: join(root, "app.asar.unpacked", "node_modules"),
    });
  });
});

describe("installationFromLaunch", () => {
  it("derives the installation from the entry that follows the runtime", () => {
    expect(
      installationFromLaunch(
        {
          command: "/runtime/node",
          args: ["/opt/ZCode/resources/glm/zcode.cjs", "app-server"],
          env: {},
        },
        "linux",
      ),
    ).toEqual({
      root: "/opt/ZCode/resources",
      entry: "/opt/ZCode/resources/glm/zcode.cjs",
      builtinConfigPath: "/opt/ZCode/resources/config/provider/zcode-builtin.json",
      appAsarPath: "/opt/ZCode/resources/app.asar",
      unpackedNodeModulesDir: "/opt/ZCode/resources/app.asar.unpacked/node_modules",
    });
  });

  it("accepts an entry that is the command itself", () => {
    expect(
      installationFromLaunch(
        { command: "D:\\Apps\\ZCode\\resources\\glm\\zcode.cjs", args: ["app-server"], env: {} },
        "win32",
      )?.root,
    ).toBe("D:\\Apps\\ZCode\\resources");
  });

  it("returns undefined when no argument names an entry", () => {
    expect(
      installationFromLaunch(
        { command: "zcode", args: ["app-server", "--stdio"], env: {} },
        "linux",
      ),
    ).toBeUndefined();
  });
});

describe("installationForLaunch", () => {
  it("prefers the launch's own installation and otherwise answers with the machine's, once found", () => {
    let checks = 0;
    const files = new Set(["/usr/lib/zcode/glm/zcode.cjs"]);
    const machine = sources({
      exists: (path) => {
        checks += 1;
        return files.has(path);
      },
    });

    expect(
      installationForLaunch(
        { command: "/runtime/node", args: ["/custom/glm/zcode.cjs"], env: {} },
        machine,
      )?.root,
    ).toBe("/custom");
    expect(
      installationForLaunch({ command: "zcode", args: ["app-server"], env: {} }, machine)?.root,
    ).toBe("/usr/lib/zcode");
    expect(installationForLaunch(undefined, machine)?.root).toBe("/usr/lib/zcode");
    expect(checks).toBe(3);
  });
});

describe("entryFromArgs", () => {
  it("returns the first argument that names a JavaScript file", () => {
    expect(
      entryFromArgs(["/runtime", "/opt/ZCode/resources/glm/zcode.cjs", "app-server", "--stdio"]),
    ).toBe("/opt/ZCode/resources/glm/zcode.cjs");
    expect(entryFromArgs(["node", "--require", "./hook.js", "zcode.cjs"])).toBe("./hook.js");
    expect(entryFromArgs(["node", "loader.mjs", "zcode.cjs"])).toBe("loader.mjs");
  });

  it("returns undefined when no argument names a JavaScript file", () => {
    expect(entryFromArgs(["zcode", "app-server", "--stdio"])).toBeUndefined();
    expect(entryFromArgs([])).toBeUndefined();
  });
});

describe("searchZCodeInstallation", () => {
  const linuxCandidates = [
    "/opt/ZCode/resources/glm/zcode.cjs",
    "/usr/share/zcode/resources/glm/zcode.cjs",
    "/usr/lib/zcode/glm/zcode.cjs",
  ];

  it("prefers official Linux packages over the AUR layout", () => {
    const search = searchZCodeInstallation(sources({}, [linuxCandidates[2], linuxCandidates[1]]));
    expect(search.installation).toEqual({
      root: "/usr/share/zcode/resources",
      entry: "/usr/share/zcode/resources/glm/zcode.cjs",
      builtinConfigPath: "/usr/share/zcode/resources/config/provider/zcode-builtin.json",
      appAsarPath: "/usr/share/zcode/resources/app.asar",
      unpackedNodeModulesDir: "/usr/share/zcode/resources/app.asar.unpacked/node_modules",
    });
    expect(search.candidates).toEqual(linuxCandidates.slice(0, 2));
  });

  it("stops checking at the first candidate present", () => {
    const checked: string[] = [];
    const search = searchZCodeInstallation({
      ...sources(),
      exists: (path) => {
        checked.push(path);
        return path === linuxCandidates[0];
      },
    });
    expect(search.installation?.root).toBe("/opt/ZCode/resources");
    expect(checked).toEqual([linuxCandidates[0]]);
  });

  it("finds the AUR layout when it is the only candidate present", () => {
    expect(searchZCodeInstallation(sources({}, [linuxCandidates[2]])).installation?.root).toBe(
      "/usr/lib/zcode",
    );
  });

  it("reports every candidate and no installation when none exists", () => {
    const search = searchZCodeInstallation(sources());
    expect(search.installation).toBeUndefined();
    expect(search.candidates).toEqual(linuxCandidates);
  });

  it("checks the system-wide macOS bundle before the one in the home directory", () => {
    const userBundle = "/Users/user/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";
    const search = searchZCodeInstallation(
      sources({ platform: "darwin", homedir: "/Users/user" }, [userBundle]),
    );
    expect(search.installation).toEqual({
      root: "/Users/user/Applications/ZCode.app/Contents/Resources",
      entry: userBundle,
      builtinConfigPath:
        "/Users/user/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json",
      appAsarPath: "/Users/user/Applications/ZCode.app/Contents/Resources/app.asar",
      unpackedNodeModulesDir:
        "/Users/user/Applications/ZCode.app/Contents/Resources/app.asar.unpacked/node_modules",
    });
    expect(search.candidates).toEqual([
      "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
      userBundle,
    ]);
  });

  it("checks the Linux layouts on every other platform", () => {
    const search = searchZCodeInstallation(sources({ platform: "freebsd" }));
    expect(search.installation).toBeUndefined();
    expect(search.candidates).toEqual(linuxCandidates);
  });

  const perUser = "C:\\Users\\user\\AppData\\Local\\Programs\\ZCode\\resources\\glm\\zcode.cjs";
  const perMachine = "C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs";
  const windowsEnv = {
    LOCALAPPDATA: "C:\\Users\\user\\AppData\\Local",
    ProgramFiles: "C:\\Program Files",
  };

  function windowsSources(
    readInstallLocation: ZCodeInstallSources["readInstallLocation"],
    existing: readonly string[] = [],
  ) {
    return sources({ platform: "win32", env: windowsEnv, readInstallLocation }, existing);
  }

  function regOutput(location: string | Buffer): Buffer {
    return Buffer.concat([
      Buffer.from(
        `\r\nHKEY_CURRENT_USER\\${registryKey}\r\n    InstallLocation    REG_SZ    `,
        "latin1",
      ),
      typeof location === "string" ? Buffer.from(location, "latin1") : location,
      Buffer.from("\r\n\r\n", "latin1"),
    ]);
  }

  it("reads the fixed Windows locations from the environment without touching the registry", () => {
    const reads: WindowsRegistryRoot[] = [];
    const search = searchZCodeInstallation(
      windowsSources(
        (root) => {
          reads.push(root);
          return undefined;
        },
        [perMachine],
      ),
    );
    expect(search.installation?.root).toBe("C:\\Program Files\\ZCode\\resources");
    expect(search.candidates).toEqual([perUser, perMachine]);
    expect(reads).toEqual([]);
  });

  it("omits a fixed Windows location when its environment variable is unset", () => {
    const search = searchZCodeInstallation(
      sources({
        platform: "win32",
        env: { ProgramFiles: "C:\\Program Files" },
        readInstallLocation: () => undefined,
      }),
    );
    expect(search.installation).toBeUndefined();
    expect(search.candidates).toEqual([perMachine]);
  });

  it("reads a custom install directory from the per-user registry key", () => {
    const reads: WindowsRegistryRoot[] = [];
    const custom = "D:\\Apps\\ZCode\\resources\\glm\\zcode.cjs";
    const search = searchZCodeInstallation(
      windowsSources(
        (root) => {
          reads.push(root);
          return root === "HKCU" ? regOutput("D:\\Apps\\ZCode") : undefined;
        },
        [custom],
      ),
    );
    expect(search.installation).toEqual({
      root: "D:\\Apps\\ZCode\\resources",
      entry: custom,
      builtinConfigPath: "D:\\Apps\\ZCode\\resources\\config\\provider\\zcode-builtin.json",
      appAsarPath: "D:\\Apps\\ZCode\\resources\\app.asar",
      unpackedNodeModulesDir: "D:\\Apps\\ZCode\\resources\\app.asar.unpacked\\node_modules",
    });
    expect(search.candidates).toEqual([perUser, perMachine, custom]);
    expect(reads).toEqual(["HKCU"]);
  });

  it("decodes a Korean install directory written in the system code page", () => {
    const reads: WindowsRegistryRoot[] = [];
    // `C:\Users\사용자\AppData\Local\Programs\ZCode` encoded in CP949.
    const cp949 = Buffer.from(
      "433a5c55736572735cbbe7bfebc0da5c417070446174615c4c6f63616c5c50726f6772616d735c5a436f6465",
      "hex",
    );
    const korean = "C:\\Users\\사용자\\AppData\\Local\\Programs\\ZCode\\resources\\glm\\zcode.cjs";
    const search = searchZCodeInstallation(
      windowsSources(
        (root) => {
          reads.push(root);
          return root === "HKLM" ? regOutput(cp949) : undefined;
        },
        [korean],
      ),
    );
    expect(search.installation?.entry).toBe(korean);
    expect(search.candidates).toEqual([perUser, perMachine, korean]);
    expect(reads).toEqual(["HKCU", "HKLM"]);
  });

  it("falls back to the per-machine registry key when the per-user key is absent", () => {
    const search = searchZCodeInstallation(
      windowsSources(
        (root) => (root === "HKLM" ? regOutput("E:\\Tools\\ZCode") : undefined),
        ["E:\\Tools\\ZCode\\resources\\glm\\zcode.cjs"],
      ),
    );
    expect(search.installation?.root).toBe("E:\\Tools\\ZCode\\resources");
  });

  it("records a registry directory as a candidate even when its entry is missing", () => {
    const search = searchZCodeInstallation(
      windowsSources((root) => (root === "HKCU" ? regOutput("D:\\Removed\\ZCode") : undefined)),
    );
    expect(search.installation).toBeUndefined();
    expect(search.candidates).toEqual([
      perUser,
      perMachine,
      "D:\\Removed\\ZCode\\resources\\glm\\zcode.cjs",
    ]);
  });

  it("does not list a registry directory twice when it matches a fixed location", () => {
    const search = searchZCodeInstallation(
      windowsSources(() => regOutput("C:\\Program Files\\ZCode")),
    );
    expect(search.installation).toBeUndefined();
    expect(search.candidates).toEqual([perUser, perMachine]);
  });

  it("stops after both registry keys when neither yields an existing entry", () => {
    const reads: WindowsRegistryRoot[] = [];
    const search = searchZCodeInstallation(
      windowsSources((root) => {
        reads.push(root);
        return undefined;
      }),
    );
    expect(search.installation).toBeUndefined();
    expect(search.candidates).toEqual([perUser, perMachine]);
    expect(reads).toEqual(["HKCU", "HKLM"]);
  });
});
