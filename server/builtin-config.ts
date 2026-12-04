import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { builtinProviderConfigSchema } from "./auth/provider-config";

export const DEFAULT_ZCODE_COMMAND = [
  "/usr/lib/zcode/glm/zcode.cjs",
  "app-server",
  "--stdio",
] as const;

const bundledPath = "/usr/lib/zcode/config/provider/zcode-builtin.json";
const releaseRevisionSchema = z.object({ revision: z.int().nonnegative() });
const cachedReleaseSchema = builtinProviderConfigSchema.extend({
  schemaVersion: z.literal(1),
  revision: releaseRevisionSchema.shape.revision,
  config: builtinProviderConfigSchema.shape.config.unwrap().required(),
});
const asarHeaderSchema = z.object({
  files: z.object({
    "package.json": z.object({ offset: z.string().regex(/^\d+$/), size: z.int().positive() }),
  }),
});
const versionSchema = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/) });

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function readDesktopVersion(): string | undefined {
  const desktopPackage = "/usr/lib/zcode/app.asar";
  const virtualVersion = versionSchema.safeParse(
    parseJson(readText(join(desktopPackage, "package.json"))),
  ).data?.version;
  if (virtualVersion) return virtualVersion;
  // The headless CLI reports its own version; Desktop scopes its cache by the app package version.
  try {
    const file = openSync(desktopPackage, "r");
    try {
      const prefix = Buffer.alloc(16);
      if (readSync(file, prefix, 0, prefix.length, 0) !== prefix.length) return undefined;
      const headerSize = prefix.readUInt32LE(4);
      const jsonSize = prefix.readUInt32LE(12);
      if (headerSize < 8 || jsonSize > headerSize - 8 || jsonSize > 16 * 1024 * 1024) {
        return undefined;
      }
      const header = Buffer.alloc(jsonSize);
      if (readSync(file, header, 0, jsonSize, 16) !== jsonSize) return undefined;
      const parsed = asarHeaderSchema.safeParse(parseJson(header.toString("utf8")));
      if (!parsed.success) return undefined;
      const { offset, size } = parsed.data.files["package.json"];
      if (size > 1024 * 1024) return undefined;
      const metadata = Buffer.alloc(size);
      if (readSync(file, metadata, 0, size, 8 + headerSize + Number(offset)) !== size) {
        return undefined;
      }
      return versionSchema.safeParse(parseJson(metadata.toString("utf8"))).data?.version;
    } finally {
      closeSync(file);
    }
  } catch {
    return undefined;
  }
}

function endpointKey(env: ProviderLaunch["env"]): string | undefined {
  const scoped =
    env.ZCODE_ENV?.trim().toLowerCase() === "test"
      ? env.ZCODE_TEST_BASE_URL
      : env.ZCODE_PRODUCTION_BASE_URL;
  try {
    const url = new URL(
      env.ZCODE_BASE_URL?.trim() ||
        env.ZCODE_ENDPOINT_ORIGIN?.trim() ||
        scoped?.trim() ||
        "https://zcode.z.ai",
    );
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return `endpoint-${createHash("sha256").update(url.origin).digest("hex").slice(0, 32)}`;
  } catch {
    return undefined;
  }
}

interface BuiltinConfigSources {
  read(path: string): string | undefined;
  desktopVersion(): string | undefined;
  platform: string;
}

interface BuiltinConfig {
  path: string;
  revision: number | undefined;
  cachedContent?: string;
}

const localSources: BuiltinConfigSources = {
  read: readText,
  desktopVersion: readDesktopVersion,
  platform: `${process.platform}-${process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch}`,
};

export function resolveBuiltinConfig(
  launch: ProviderLaunch,
  sources = localSources,
): BuiltinConfig {
  const explicit = launch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim();
  const path = explicit || bundledPath;
  const raw = parseJson(sources.read(path));
  const revision = releaseRevisionSchema.safeParse(raw).data?.revision;
  const baseline = { path, revision };
  if (explicit || launch.command !== DEFAULT_ZCODE_COMMAND[0]) return baseline;

  const version = sources.desktopVersion();
  const endpoint = endpointKey(launch.env);
  if (!version || !endpoint) return baseline;

  const cachedPath = join(
    launch.env.ZCODE_DATA_BASE_DIR?.trim() || homedir(),
    ".zcode",
    "v2",
    "runtime",
    "provider",
    sources.platform,
    version,
    endpoint,
    "zcode-builtin.json",
  );
  const cachedContent = sources.read(cachedPath);
  if (cachedContent === undefined) return baseline;
  const cached = cachedReleaseSchema.safeParse(parseJson(cachedContent));
  const bundled = cachedReleaseSchema.safeParse(raw);
  if (!cached.success || (bundled.success && cached.data.revision <= bundled.data.revision)) {
    return baseline;
  }
  return { path: cachedPath, revision: cached.data.revision, cachedContent };
}
