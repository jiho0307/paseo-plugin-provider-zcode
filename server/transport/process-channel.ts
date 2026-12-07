import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { MANAGED_SECRET_KEYS } from "../auth/credential-secret";

const DEFAULT_GRACEFUL_CLOSE_MS = 1_500;
// A process that was stopped by force ends at once, unless the kernel cannot end it yet, which no
// wait changes. Paseo gives the close of an agent five seconds in all.
const DEFAULT_FORCED_CLOSE_MS = 2_000;

/** The process reported no end in time after it was stopped by force. */
export class ZCodeProcessDidNotEndError extends Error {
  constructor(waitedMs: number) {
    super(`ZCode process did not end within ${waitedMs}ms of its forced stop`);
    this.name = "ZCodeProcessDidNotEndError";
  }
}

/**
 * app-server hands its environment on to the MCP servers and tool shells it starts, and has the
 * plugin seal and open every credential, so it can run without the managed secret of the launch.
 * Matched case-insensitively because Windows environment variable names are case-insensitive.
 */
export function withoutManagedSecret(env: ProviderLaunch["env"]): ProviderLaunch["env"] {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !MANAGED_SECRET_KEYS.includes(name.toUpperCase())),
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
  /** How long the end of the process is waited for once it was stopped by force. */
  forcedCloseMs?: number;
  /** Stops the process by force. A test brings one that does not end its process. */
  terminate?: typeof terminateProcess;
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
  const forcedCloseMs = options.forcedCloseMs ?? DEFAULT_FORCED_CLOSE_MS;
  const forceStop = options.terminate ?? terminateProcess;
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
  // Output streams can end in either order before or after the exit is reported, and a listener
  // that comes after both ended is told at once rather than never. Waiting for both stdout and
  // stderr avoids dropping crash diagnostics buffered on stderr when stdout hits EOF first.
  const outputEndListeners = new Set<() => void>();
  let stdoutEnded = false;
  let stderrEnded = false;
  function notifyOutputEnded(): void {
    if (!stdoutEnded || !stderrEnded) {
      return;
    }
    const listeners = Array.from(outputEndListeners);
    outputEndListeners.clear();
    for (const listener of listeners) {
      listener();
    }
  }
  child.stdout.once("end", () => {
    stdoutEnded = true;
    notifyOutputEnded();
  });
  child.stderr.once("end", () => {
    stderrEnded = true;
    notifyOutputEnded();
  });
  let terminating: Promise<void> | undefined;
  // A frame written in the moment between the exit of the child and the event that reports it
  // reaches nobody, and its write fails. An error of the input that nobody listens to would end
  // this process, with every session the daemon runs through the plugin. The exit that follows
  // says what happened.
  child.stdin.on("error", () => {});

  /** Whether the process reported its end within the time, which it also may have done before. */
  async function endedWithin(ms: number): Promise<boolean> {
    if (ended) {
      return true;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const endedFirst = await Promise.race([
      exitPromise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          resolve(false);
        }, ms);
      }),
    ]);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    return endedFirst;
  }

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
      if (stdoutEnded && stderrEnded) {
        listener();
        return () => {};
      }
      outputEndListeners.add(listener);
      return () => {
        outputEndListeners.delete(listener);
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
    terminate() {
      if (ended) {
        return Promise.resolve();
      }
      terminating ??= (async () => {
        if (!child.stdin.writableEnded) {
          child.stdin.end();
        }
        if ((await endedWithin(gracefulCloseMs)) || ended) {
          return;
        }
        await forceStop(child);
        if (!(await endedWithin(forcedCloseMs))) {
          throw new ZCodeProcessDidNotEndError(forcedCloseMs);
        }
      })().finally(() => {
        terminating = undefined;
      });
      return terminating;
    },
  };
}
