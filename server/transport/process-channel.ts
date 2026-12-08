import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { MANAGED_SECRET_KEYS } from "../auth/credential-secret";

const DEFAULT_GRACEFUL_CLOSE_MS = 1_500;

/**
 * app-server hands its environment on to the MCP servers and tool shells it starts, and has the
 * plugin seal and open every credential, so it can run without the managed secret of the launch.
 */
function withoutManagedSecret(env: ProviderLaunch["env"]): ProviderLaunch["env"] {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !MANAGED_SECRET_KEYS.includes(name)),
  );
}

export interface ProcessChannel {
  /** The id of the ZCode process, or undefined when it did not start. */
  readonly pid: number | undefined;
  writeStdin(chunk: string): void;
  endStdin(): void;
  onStdout(listener: (chunk: Buffer) => void): () => void;
  /**
   * Reports that the output of the process ended, after its last byte was read. Called at once
   * when it ended before the listener came.
   */
  onStdoutEnd(listener: () => void): () => void;
  onStderr(listener: (chunk: Buffer) => void): () => void;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void;
  /**
   * Reports an error of the process that no exit explains, such as a command that could not start.
   * Nothing reaches such a process, and it never exits.
   */
  onError(listener: (error: Error) => void): () => void;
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
    env: withoutManagedSecret(launch.env),
    cwd: options.cwd,
    stdio: "pipe",
  });

  const gracefulCloseMs = options.gracefulCloseMs ?? DEFAULT_GRACEFUL_CLOSE_MS;
  const errorListeners = new Set<(error: Error) => void>();
  // True once nothing is left to wait for: the exit was reported, or the process reported an
  // error. One that could not start does, and never exits.
  let ended = false;
  const exitPromise = new Promise<void>((resolve) => {
    function end(): void {
      ended = true;
      resolve();
    }
    child.once("exit", end);
    child.on("error", (error) => {
      end();
      for (const listener of Array.from(errorListeners)) {
        listener(error);
      }
    });
  });
  // The output can end before or after the exit is reported, and a listener that comes after it
  // ended is told at once rather than never.
  const stdoutEndListeners = new Set<() => void>();
  let stdoutEnded = false;
  child.stdout.once("end", () => {
    stdoutEnded = true;
    for (const listener of Array.from(stdoutEndListeners)) {
      listener();
    }
    stdoutEndListeners.clear();
  });
  // A frame written in the moment between the exit of the child and the event that reports it
  // reaches nobody, and its write fails. An error of the input that nobody listens to would end
  // this process, with every session the daemon runs through the plugin. The exit that follows
  // says what happened.
  child.stdin.on("error", () => {});

  return {
    pid: child.pid,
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
    onStdoutEnd(listener) {
      if (stdoutEnded) {
        listener();
        return () => {};
      }
      stdoutEndListeners.add(listener);
      return () => {
        stdoutEndListeners.delete(listener);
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
    onError(listener) {
      errorListeners.add(listener);
      return () => {
        errorListeners.delete(listener);
      };
    },
    async terminate() {
      if (ended) {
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
      if (!stoppedGracefully && !ended) {
        await terminateProcess(child);
        await exitPromise;
      }
    },
  };
}
