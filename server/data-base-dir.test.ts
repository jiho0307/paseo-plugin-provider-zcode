import { join, resolve, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { zcodeDataBaseDir, zcodeHomeDir } from "./data-base-dir";

describe("zcodeHomeDir", () => {
  const env = { HOME: "/home/u", USERPROFILE: "C:\\Users\\u", ZCODE_DATA_BASE_DIR: "/data" };
  function accountHomeDir() {
    return "/home/account";
  }

  it("takes the home ZCode's os.homedir() reads from its launch env, not its data directory", () => {
    expect([
      zcodeHomeDir(env, "linux", accountHomeDir),
      zcodeHomeDir(env, "win32", accountHomeDir),
    ]).toEqual(["/home/u", "C:\\Users\\u"]);
  });

  it("falls back to the account's home directory when the launch env names none", () => {
    expect(zcodeHomeDir({ ZCODE_DATA_BASE_DIR: "/data" }, "linux", accountHomeDir)).toBe(
      "/home/account",
    );
  });
});

describe("zcodeDataBaseDir", () => {
  // The launch names the home on every platform, so ZCode's home is known here.
  const home = { HOME: "/home/u", USERPROFILE: "/home/u" };

  it.each<[string, Record<string, string>, string]>([
    ["the home directory when the launch names none", home, "/home/u"],
    ["the home directory for ~", { ...home, ZCODE_DATA_BASE_DIR: "~" }, "/home/u"],
    [
      "a directory below the home directory for ~/",
      { ...home, ZCODE_DATA_BASE_DIR: "~/zc" },
      join("/home/u", "zc"),
    ],
    [
      "a relative directory against the working directory",
      { ...home, ZCODE_DATA_BASE_DIR: "zc" },
      resolve("zc"),
    ],
    [
      "the home of another user as a relative directory",
      { ...home, ZCODE_DATA_BASE_DIR: "~other/zc" },
      resolve("~other/zc"),
    ],
    // ZCode neither trims the value nor takes an empty one for the home directory.
    ["an empty value as the working directory", { ...home, ZCODE_DATA_BASE_DIR: "" }, resolve("")],
  ])("resolves %s, as the process of ZCode does", (_, env, expected) => {
    expect(zcodeDataBaseDir(env)).toBe(expected);
  });

  it("resolves with the path rules of the platform it is given", () => {
    expect(zcodeDataBaseDir({ ZCODE_DATA_BASE_DIR: "D:\\data" }, win32)).toBe("D:\\data");
  });
});
