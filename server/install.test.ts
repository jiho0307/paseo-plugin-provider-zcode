import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  entryFromArgs,
  installationFromEntry,
  installationForLaunch,
  installationFromLaunch,
  installLocationFromRegFile,
  localZCodeInstallSources,
  regExportCommand,
  searchZCodeInstallation,
  type WindowsRegistryRoot,
  type ZCodeInstallSources,
} from "./install";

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

  it("takes the provider config and modules beside the entry of the install script layout", () => {
    expect(
      installationFromEntry("/home/user/.zcode/runtime/current/agent/zcode.cjs", "linux"),
    ).toEqual({
      root: "/home/user/.zcode/runtime/current",
      entry: "/home/user/.zcode/runtime/current/agent/zcode.cjs",
      builtinConfigPath: "/home/user/.zcode/runtime/current/agent/provider/zcode-builtin.json",
      appAsarPath: undefined,
      unpackedNodeModulesDir: "/home/user/.zcode/runtime/current/agent/node_modules",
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

  it("answers a second machine from its own files", () => {
    const official = sources({}, ["/opt/ZCode/resources/glm/zcode.cjs"]);
    const aur = sources({}, ["/usr/lib/zcode/glm/zcode.cjs"]);

    expect(installationForLaunch(undefined, official)?.root).toBe("/opt/ZCode/resources");
    expect(installationForLaunch(undefined, aur)?.root).toBe("/usr/lib/zcode");
  });
});

describe("localZCodeInstallSources", () => {
  it("names the machine through one object, so that what was found on it is remembered", () => {
    expect(localZCodeInstallSources()).toBe(localZCodeInstallSources());
  });
});

describe("regExportCommand", () => {
  it("runs reg.exe by its path, and exports the install key of the root to the file", () => {
    expect(
      regExportCommand(
        "HKCU",
        "C:\\Temp\\paseo-zcode-registry-x\\install-location.reg",
        "D:\\Windows",
      ),
    ).toEqual({
      command: "D:\\Windows\\System32\\reg.exe",
      args: [
        "export",
        "HKCU\\Software\\268ce9e6-a30b-5890-ad18-d4b3ebba5377",
        "C:\\Temp\\paseo-zcode-registry-x\\install-location.reg",
        "/y",
      ],
    });
  });

  it("names the directory that Windows occupies when the runtime names none", () => {
    expect(regExportCommand("HKLM", "C:\\Temp\\x.reg", undefined).command).toBe(
      "C:\\Windows\\System32\\reg.exe",
    );
    expect(regExportCommand("HKLM", "C:\\Temp\\x.reg", "").command).toBe(
      "C:\\Windows\\System32\\reg.exe",
    );
    expect(regExportCommand("HKLM", "C:\\Temp\\x.reg", "   ").command).toBe(
      "C:\\Windows\\System32\\reg.exe",
    );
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

describe("installLocationFromRegFile", () => {
  // reg.exe writes an exported file as UTF-16LE with a byte order mark.
  function regFile(text: string): Buffer {
    return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  }
  const exported =
    "Windows Registry Editor Version 5.00\r\n\r\n" +
    "[HKEY_CURRENT_USER\\Software\\268ce9e6-a30b-5890-ad18-d4b3ebba5377]\r\n" +
    '"KeepShortcuts"="yes"\r\n' +
    '"InstallLocation"="C:\\\\ZCode 설정"\r\n' +
    '"ShortcutName"="ZCode.lnk"\r\n';

  it("reads the install directory of the file, in any system locale", () => {
    expect(installLocationFromRegFile(regFile(exported))).toBe("C:\\ZCode 설정");
  });

  it("returns undefined when the file names no install directory", () => {
    expect(
      installLocationFromRegFile(
        regFile("Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software]"),
      ),
    ).toBeUndefined();
  });

  it("returns undefined for a file that is not one reg.exe writes as Unicode", () => {
    // Windows 2000 wrote the REGEDIT4 format in the ANSI code page.
    expect(
      installLocationFromRegFile(
        Buffer.from('REGEDIT4\r\n"InstallLocation"="C:\\\\ZCode"\r\n', "latin1"),
      ),
    ).toBeUndefined();
    expect(installLocationFromRegFile(Buffer.alloc(0))).toBeUndefined();
  });
});

describe("searchZCodeInstallation", () => {
  const linuxCandidates = [
    "/opt/ZCode/resources/glm/zcode.cjs",
    "/usr/share/zcode/resources/glm/zcode.cjs",
    "/usr/lib/zcode/glm/zcode.cjs",
    "/home/user/.zcode/runtime/current/agent/zcode.cjs",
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

  it("finds the install script layout after the Desktop packages", () => {
    const search = searchZCodeInstallation(sources({}, [linuxCandidates[3]]));
    expect(search.installation?.root).toBe("/home/user/.zcode/runtime/current");
    expect(search.candidates).toEqual(linuxCandidates);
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
          return root === "HKCU" ? "D:\\Apps\\ZCode" : undefined;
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

  it("falls back to the per-machine registry key when the per-user key is absent", () => {
    // A name in Hangul, which the code pages 1252 and 437 of an English Windows cannot write.
    const korean = "C:\\Users\\사용자\\AppData\\Local\\Programs\\ZCode";
    const search = searchZCodeInstallation(
      windowsSources(
        (root) => (root === "HKLM" ? korean : undefined),
        [`${korean}\\resources\\glm\\zcode.cjs`],
      ),
    );
    expect(search.installation?.entry).toBe(`${korean}\\resources\\glm\\zcode.cjs`);
    expect(search.candidates).toEqual([
      perUser,
      perMachine,
      `${korean}\\resources\\glm\\zcode.cjs`,
    ]);
  });

  it("records a registry directory as a candidate even when its entry is missing", () => {
    const search = searchZCodeInstallation(
      windowsSources((root) => (root === "HKCU" ? "D:\\Removed\\ZCode" : undefined)),
    );
    expect(search.installation).toBeUndefined();
    expect(search.candidates).toEqual([
      perUser,
      perMachine,
      "D:\\Removed\\ZCode\\resources\\glm\\zcode.cjs",
    ]);
  });

  it("does not list a registry directory twice when it matches a fixed location", () => {
    const search = searchZCodeInstallation(windowsSources(() => "C:\\Program Files\\ZCode"));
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
