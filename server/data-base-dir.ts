import { userInfo } from "node:os";
import path, { type PlatformPath } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The directory `os.homedir()` returns in a ZCode process spawned with `env`. Node takes it from
 * `HOME` (`USERPROFILE` on Windows) before the account's home directory.
 */
export function zcodeHomeDir(
  env: Env,
  platform: NodeJS.Platform = process.platform,
  accountHomeDir: () => string = () => userInfo().homedir,
): string {
  return (platform === "win32" ? env.USERPROFILE : env.HOME) ?? accountHomeDir();
}

/**
 * The data directory that the process of ZCode takes from `env`, the way it finds its credentials
 * there. ZCode expands `~` and `~/`, resolves any other value against the working directory, which
 * its process shares with the plugin, and neither trims the value nor skips an empty one.
 */
export function zcodeDataBaseDir(env: Env, paths: PlatformPath = path): string {
  const value = env.ZCODE_DATA_BASE_DIR;
  if (value === undefined || value === "~") return zcodeHomeDir(env);
  if (value.startsWith("~/")) return paths.join(zcodeHomeDir(env), value.slice(2));
  return paths.resolve(value);
}
