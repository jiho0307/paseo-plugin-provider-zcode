import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

const DEFAULT_GRACEFUL_CLOSE_MS = 1_500;

export interface ProcessChannel {
  writeStdin(chunk: string): void;
  endStdin(): void;
  onStdout(listener: (chunk: Buffer) => void): () => void;
  onStderr(listener: (chunk: Buffer) => void): () => void;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void;
  terminate(): Promise<void>;
}

export interface SpawnProcessChannelOptions {
  cwd?: string;
  gracefulCloseMs?: number;
}

export function spawnZCodeProcessChannel(
  launch: ProviderLaunch,
  options: SpawnProcessChannelOptions = {},
): ProcessChannel {
  const child = spawnProcess(launch.command, [...launch.args], {
    env: launch.env,
    cwd: options.cwd,
    stdio: "pipe",
  });

  const gracefulCloseMs = options.gracefulCloseMs ?? DEFAULT_GRACEFUL_CLOSE_MS;
  let exited = false;
  const exitPromise = new Promise<void>((resolve) => {
    child.once("exit", () => {
      exited = true;
      resolve();
    });
  });

  return {
    writeStdin(chunk) {
      child.stdin.write(chunk, "utf8");
    },
    endStdin() {
      if (!child.stdin.writableEnded) {
        child.stdin.end();
      }
    },
    onStdout(listener) {
      child.stdout.on("data", listener);
      return () => {
        child.stdout.off("data", listener);
      };
    },
    onStderr(listener) {
      child.stderr.on("data", listener);
      return () => {
        child.stderr.off("data", listener);
      };
    },
    onExit(listener) {
      child.on("exit", listener);
      return () => {
        child.off("exit", listener);
      };
    },
    async terminate() {
      if (exited) {
        return;
      }
      if (!child.stdin.writableEnded) {
        child.stdin.end();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const graceful = Promise.race([
        exitPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            resolve(false);
          }, gracefulCloseMs);
        }),
      ]);
      const stoppedGracefully = await graceful;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (!stoppedGracefully && !exited) {
        await terminateProcess(child);
        await exitPromise;
      }
    },
  };
}
