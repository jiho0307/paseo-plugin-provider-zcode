import { describe, expect, it } from "vitest";
import { resolveBuiltinConfig } from "./builtin-config";

const builtin = "/usr/lib/zcode/config/provider/zcode-builtin.json";
const cache =
  "/data/.zcode/v2/runtime/provider/linux-x86_64/4.1.2/endpoint-78d7c3bef4024722642626fe3669a799/zcode-builtin.json";
const launch = {
  command: "/usr/lib/zcode/glm/zcode.cjs",
  args: ["app-server", "--stdio"],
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

function dependencies(cached?: string) {
  const files = new Map([[builtin, release(47)]]);
  if (cached !== undefined) files.set(cache, cached);
  return {
    read: (path: string) => files.get(path),
    desktopVersion: () => "4.1.2",
    platform: "linux-x86_64",
  };
}

describe("resolveBuiltinConfig", () => {
  it("selects the newer Desktop cache and retains its bytes for the runtime snapshot", () => {
    expect(resolveBuiltinConfig(launch, dependencies(release(50)))).toEqual({
      path: cache,
      revision: 50,
      cachedContent: release(50),
    });
  });

  it.each([undefined, release(46), release(47), "{", '{"schemaVersion":1,"revision":99}'])(
    "uses the bundled release when the matching cache is unavailable or unsuitable (%s)",
    (candidate) => {
      expect(resolveBuiltinConfig(launch, dependencies(candidate))).toEqual({
        path: builtin,
        revision: 47,
      });
    },
  );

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
      ).path,
    ).toBe("/custom.json");
  });

  it("ignores the cache when the installed Desktop version or platform differs", () => {
    const deps = dependencies(release(50));
    for (const sources of [
      { ...deps, desktopVersion: () => "4.0.0" },
      { ...deps, desktopVersion: () => undefined },
      { ...deps, platform: "linux-aarch64" },
    ]) {
      expect(resolveBuiltinConfig(launch, sources)).toEqual({ path: builtin, revision: 47 });
    }
  });
});
