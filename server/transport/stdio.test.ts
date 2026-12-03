import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createStdioTransport,
  type ProcessChannel,
  ZCodeRpcError,
  ZCodeTransportClosedError,
} from "./stdio";

class FakeProcessChannel implements ProcessChannel {
  readonly written: string[] = [];
  stdinEnded = false;
  terminated = false;

  private readonly stdoutEmitter = new EventEmitter();
  private readonly stderrEmitter = new EventEmitter();
  private readonly exitListeners: Array<
    (code: number | null, signal: NodeJS.Signals | null) => void
  > = [];

  writeStdin(chunk: string): void {
    this.written.push(chunk);
  }

  endStdin(): void {
    this.stdinEnded = true;
  }

  onStdout(listener: (chunk: Buffer) => void): () => void {
    this.stdoutEmitter.on("data", listener);
    return () => {
      this.stdoutEmitter.off("data", listener);
    };
  }

  onStderr(listener: (chunk: Buffer) => void): () => void {
    this.stderrEmitter.on("data", listener);
    return () => {
      this.stderrEmitter.off("data", listener);
    };
  }

  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void {
    this.exitListeners.push(listener);
    return () => {
      const idx = this.exitListeners.indexOf(listener);
      if (idx >= 0) {
        this.exitListeners.splice(idx, 1);
      }
    };
  }

  async terminate(): Promise<void> {
    this.terminated = true;
    this.emitExit(0, null);
  }

  pushStdout(text: string): void {
    this.stdoutEmitter.emit("data", Buffer.from(text, "utf8"));
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null): void {
    for (const listener of Array.from(this.exitListeners)) {
      listener(code, signal);
    }
  }
}

describe("createStdioTransport", () => {
  it("sends strict NDJSON requests without a jsonrpc field and correlates responses across split chunks", async () => {
    const channel = new FakeProcessChannel();
    const transport = createStdioTransport(channel);

    const pending = transport.request(
      "runtime/capabilities",
      { probe: true },
      { resultSchema: z.object({ ok: z.boolean() }) },
    );

    expect(channel.written).toEqual([
      `${JSON.stringify({ id: 1, method: "runtime/capabilities", params: { probe: true } })}\n`,
    ]);

    const responseLine = `${JSON.stringify({ id: 1, result: { ok: true } })}\r\n`;
    channel.pushStdout(responseLine.slice(0, 12));
    channel.pushStdout(responseLine.slice(12));

    await expect(pending).resolves.toEqual({ ok: true });
    await transport.close();
  });

  it("rejects with ZCodeRpcError when the server returns an error frame", async () => {
    const channel = new FakeProcessChannel();
    const transport = createStdioTransport(channel);

    const pending = transport.request("v4/command", { type: "stop" });
    channel.pushStdout(
      `${JSON.stringify({
        id: 1,
        error: { code: -32602, message: "Invalid params", data: { field: "sessionId" } },
      })}\n`,
    );

    await expect(pending).rejects.toEqual(
      new ZCodeRpcError(-32602, "Invalid params", { field: "sessionId" }),
    );
    await transport.close();
  });

  it("dispatches notifications and reverse server requests and sends responses back", async () => {
    const channel = new FakeProcessChannel();
    const transport = createStdioTransport(channel);
    const notifications: Array<{ method: string; params?: unknown }> = [];
    const serverRequests: Array<{ id: string | number; method: string; params?: unknown }> = [];

    transport.onNotification((notification) => {
      notifications.push(notification);
    });
    transport.onServerRequest((request) => {
      serverRequests.push(request);
      transport.respond(request.id, { headersApplied: true });
    });

    channel.pushStdout(
      `${JSON.stringify({ method: "startup/storageState", params: { phase: "ready" } })}\n` +
        `${JSON.stringify({
          id: "srv-1",
          method: "interaction/requestProviderRuntimeHeaders",
          params: { providerId: "zai" },
        })}\n`,
    );

    expect(notifications).toEqual([{ method: "startup/storageState", params: { phase: "ready" } }]);
    expect(serverRequests).toEqual([
      {
        id: "srv-1",
        method: "interaction/requestProviderRuntimeHeaders",
        params: { providerId: "zai" },
      },
    ]);
    expect(channel.written).toEqual([
      `${JSON.stringify({ id: "srv-1", result: { headersApplied: true } })}\n`,
    ]);

    await transport.close();
  });

  it("rejects pending requests and cleans up the channel on close", async () => {
    const channel = new FakeProcessChannel();
    const transport = createStdioTransport(channel);

    const pending = transport.request("runtime/capabilities");
    await transport.close();

    await expect(pending).rejects.toBeInstanceOf(ZCodeTransportClosedError);
    expect(channel.stdinEnded).toBe(true);
    expect(channel.terminated).toBe(true);
  });

  it("rejects pending requests and notifies close listeners when the process exits unexpectedly", async () => {
    const channel = new FakeProcessChannel();
    const transport = createStdioTransport(channel);
    const closeErrors: Array<Error | undefined> = [];

    transport.onClose((error) => {
      closeErrors.push(error);
    });

    const pending = transport.request("runtime/capabilities");
    channel.emitExit(1, null);

    await expect(pending).rejects.toBeInstanceOf(ZCodeTransportClosedError);
    expect(closeErrors).toHaveLength(1);
    expect(closeErrors[0]).toBeInstanceOf(ZCodeTransportClosedError);
  });
});
