import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { personalProviderConfigFilePath } from "./launch";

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
