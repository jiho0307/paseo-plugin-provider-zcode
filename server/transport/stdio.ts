import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import type { z } from "zod";
import {
  isErrorResponse,
  isNotification,
  isServerRequest,
  isSuccessResponse,
  zcodeIncomingMessageSchema,
  type ZCodeNotification,
  type ZCodeRequestId,
  type ZCodeServerRequest,
} from "./protocol";

const DEFAULT_GRACEFUL_CLOSE_MS = 1_500;

export class ZCodeTransportClosedError extends Error {
  constructor(message = "ZCode transport is closed") {
    super(message);
    this.name = "ZCodeTransportClosedError";
  }
}

export class ZCodeRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "ZCodeRpcError";
    this.code = code;
    this.data = data;
  }
}

export class ZCodeRequestAbortedError extends Error {
  constructor(method: string) {
    super(`ZCode RPC request aborted: ${method}`);
    this.name = "ZCodeRequestAbortedError";
  }
}

export class ZCodeRequestTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`ZCode RPC request timed out after ${timeoutMs}ms: ${method}`);
    this.name = "ZCodeRequestTimeoutError";
  }
}

export class ZCodeProtocolFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZCodeProtocolFrameError";
  }
}

export interface ZCodeRequestOptions<TResult = unknown> {
  signal?: AbortSignal;
  timeoutMs?: number;
  resultSchema?: z.ZodType<TResult>;
}

export interface ZCodeTransport {
  request<TResult>(
    method: string,
    params: unknown,
    options: ZCodeRequestOptions<TResult> & { resultSchema: z.ZodType<TResult> },
  ): Promise<TResult>;
  request(
    method: string,
    params?: unknown,
    options?: ZCodeRequestOptions<unknown>,
  ): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  respond(id: ZCodeRequestId, result: unknown): void;
  respondError(id: ZCodeRequestId, code: number, message: string, data?: unknown): void;
  onNotification(listener: (notification: ZCodeNotification) => void): () => void;
  onServerRequest(listener: (request: ZCodeServerRequest) => void): () => void;
  onStderr(listener: (text: string) => void): () => void;
  onClose(listener: (error?: Error) => void): () => void;
  close(): Promise<void>;
}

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

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

export function createStdioTransport(channel: ProcessChannel): ZCodeTransport {
  let nextRequestId = 1;
  let closed = false;
  let stdoutRemainder = Buffer.alloc(0);

  const pending = new Map<ZCodeRequestId, PendingRequest>();
  const notificationListeners = new Set<(notification: ZCodeNotification) => void>();
  const serverRequestListeners = new Set<(request: ZCodeServerRequest) => void>();
  const stderrListeners = new Set<(text: string) => void>();
  const closeListeners = new Set<(error?: Error) => void>();

  function writeFrame(payload: Record<string, unknown>): void {
    if (closed) {
      throw new ZCodeTransportClosedError();
    }
    channel.writeStdin(`${JSON.stringify(payload)}\n`);
  }

  function failAllPending(error: Error): void {
    for (const entry of pending.values()) {
      entry.cleanup();
      entry.reject(error);
    }
    pending.clear();
  }

  function finalizeClose(error?: Error): void {
    if (closed) {
      return;
    }
    closed = true;
    offStdout();
    offStderr();
    offExit();
    failAllPending(error ?? new ZCodeTransportClosedError());
    for (const listener of Array.from(closeListeners)) {
      listener(error);
    }
  }

  function handleLine(rawLine: string): void {
    // NDJSON frames are LF-delimited; strip only a trailing CR without altering inner content.
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      finalizeClose(new ZCodeProtocolFrameError("Received invalid JSON frame from ZCode"));
      return;
    }

    const validated = zcodeIncomingMessageSchema.safeParse(parsedJson);
    if (!validated.success) {
      finalizeClose(
        new ZCodeProtocolFrameError(
          `Received invalid ZCode protocol message: ${validated.error.message}`,
        ),
      );
      return;
    }

    const message = validated.data;
    if (isSuccessResponse(message)) {
      const entry = pending.get(message.id);
      if (entry) {
        pending.delete(message.id);
        entry.cleanup();
        entry.resolve(message.result);
      }
      return;
    }

    if (isErrorResponse(message)) {
      const entry = pending.get(message.id);
      if (entry) {
        pending.delete(message.id);
        entry.cleanup();
        entry.reject(
          new ZCodeRpcError(message.error.code, message.error.message, message.error.data),
        );
      }
      return;
    }

    if (isServerRequest(message)) {
      for (const listener of Array.from(serverRequestListeners)) {
        listener(message);
      }
      return;
    }

    if (isNotification(message)) {
      for (const listener of Array.from(notificationListeners)) {
        listener(message);
      }
    }
  }

  const offStdout = channel.onStdout((chunk) => {
    const combined = stdoutRemainder.length > 0 ? Buffer.concat([stdoutRemainder, chunk]) : chunk;
    let start = 0;
    let newlineIndex = combined.indexOf(0x0a, start);
    while (newlineIndex !== -1) {
      const line = combined.subarray(start, newlineIndex).toString("utf8");
      handleLine(line);
      if (closed) {
        stdoutRemainder = Buffer.alloc(0);
        return;
      }
      start = newlineIndex + 1;
      newlineIndex = combined.indexOf(0x0a, start);
    }
    stdoutRemainder =
      start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
  });

  const offStderr = channel.onStderr((chunk) => {
    const text = chunk.toString("utf8");
    for (const listener of Array.from(stderrListeners)) {
      listener(text);
    }
  });

  const offExit = channel.onExit((code, signal) => {
    const reason =
      signal !== null
        ? `ZCode process exited with signal ${signal}`
        : `ZCode process exited with code ${code ?? "unknown"}`;
    finalizeClose(new ZCodeTransportClosedError(reason));
  });

  function sendRequest<TResult>(
    method: string,
    params: unknown,
    options: ZCodeRequestOptions<TResult> & { resultSchema: z.ZodType<TResult> },
  ): Promise<TResult>;
  function sendRequest(
    method: string,
    params?: unknown,
    options?: ZCodeRequestOptions<unknown>,
  ): Promise<unknown>;
  function sendRequest<TResult>(
    method: string,
    params?: unknown,
    options: ZCodeRequestOptions<TResult> = {},
  ): Promise<TResult | unknown> {
    if (closed) {
      return Promise.reject(new ZCodeTransportClosedError());
    }
    if (options.signal?.aborted) {
      return Promise.reject(new ZCodeRequestAbortedError(method));
    }

    const id = nextRequestId++;
    return new Promise<TResult | unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      function onAbort(): void {
        pending.delete(id);
        cleanup();
        reject(new ZCodeRequestAbortedError(method));
      }

      function cleanup(): void {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        options.signal?.removeEventListener("abort", onAbort);
      }

      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          pending.delete(id);
          cleanup();
          reject(new ZCodeRequestTimeoutError(method, options.timeoutMs ?? 0));
        }, options.timeoutMs);
      }

      pending.set(id, {
        method,
        resolve(value) {
          if (options.resultSchema) {
            const parsed = options.resultSchema.safeParse(value);
            if (!parsed.success) {
              reject(
                new ZCodeProtocolFrameError(
                  `Invalid result for ${method}: ${parsed.error.message}`,
                ),
              );
              return;
            }
            resolve(parsed.data);
            return;
          }
          resolve(value);
        },
        reject,
        cleanup,
      });

      const payload: Record<string, unknown> =
        params === undefined ? { id, method } : { id, method, params };
      try {
        writeFrame(payload);
      } catch (error) {
        pending.delete(id);
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  return {
    request: sendRequest,

    notify(method, params) {
      const payload: Record<string, unknown> =
        params === undefined ? { method } : { method, params };
      writeFrame(payload);
    },

    respond(id, result) {
      writeFrame({ id, result });
    },

    respondError(id, code, message, data) {
      const errorPayload: Record<string, unknown> =
        data === undefined ? { code, message } : { code, message, data };
      writeFrame({ id, error: errorPayload });
    },

    onNotification(listener) {
      notificationListeners.add(listener);
      return () => {
        notificationListeners.delete(listener);
      };
    },

    onServerRequest(listener) {
      serverRequestListeners.add(listener);
      return () => {
        serverRequestListeners.delete(listener);
      };
    },

    onStderr(listener) {
      stderrListeners.add(listener);
      return () => {
        stderrListeners.delete(listener);
      };
    },

    onClose(listener) {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },

    async close() {
      const wasClosed = closed;
      finalizeClose();
      if (!wasClosed) {
        channel.endStdin();
      }
      await channel.terminate();
    },
  };
}
