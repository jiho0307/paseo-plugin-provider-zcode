import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { personalProviderConfigFilePath, withBuiltinProviderConfigEnv } from "./launch";

describe("personalProviderConfigFilePath", () => {
  it("prefers the launch override over the data base directory default", () => {
    expect(personalProviderConfigFilePath({ ZCODE_DATA_BASE_DIR: "/data" })).toBe(
      join("/data", ".zcode", "v2", "provider_config.json"),
    );
    expect(
      personalProviderConfigFilePath({
        ZCODE_DATA_BASE_DIR: "/data",
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "/custom/provider_config.json",
      }),
    ).toBe("/custom/provider_config.json");
  });
});

describe("withBuiltinProviderConfigEnv", () => {
  const launch = {
    command: "/runtime/node",
    args: [],
    env: { PATH: "/usr/bin", ZCODE_DATA_BASE_DIR: "/data" },
  };

  it("passes both configuration paths and the Desktop version to app-server", () => {
    expect(
      withBuiltinProviderConfigEnv(launch, {
        path: "/builtin.json",
        revision: 47,
        appVersion: "4.1.2",
      }),
    ).toEqual({
      ...launch,
      env: {
        PATH: "/usr/bin",
        ZCODE_DATA_BASE_DIR: "/data",
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/builtin.json",
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join("/data", ".zcode", "v2", "provider_config.json"),
        ZCODE_APP_VERSION: "4.1.2",
      },
    });
  });

  it("leaves ZCODE_APP_VERSION alone when the Desktop version is unknown", () => {
    const prepared = withBuiltinProviderConfigEnv(launch, { path: "/builtin.json", revision: 47 });
    expect(prepared.env.ZCODE_APP_VERSION).toBeUndefined();
    expect(prepared.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe("/builtin.json");
  });

  it("keeps a ZCODE_APP_VERSION that the launch names over the Desktop version", () => {
    const prepared = withBuiltinProviderConfigEnv(
      { ...launch, env: { ...launch.env, ZCODE_APP_VERSION: "9.9.9" } },
      { path: "/builtin.json", revision: 47, appVersion: "4.1.2" },
    );
    expect(prepared.env.ZCODE_APP_VERSION).toBe("9.9.9");
  });
});
