import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ProcessChannel } from "./process-channel";
import {
  createStdioTransport,
  ZCodeProtocolFrameError,
  ZCodeRpcError,
  ZCodeTransportClosedError,
  type ZCodeTransport,
} from "./stdio";

class FakeProcessChannel implements ProcessChannel {
  readonly pid = 4242;
  readonly written: string[] = [];
  stdinEnded = false;
  terminated = false;

  private readonly stdoutEmitter = new EventEmitter();
  private readonly stderrEmitter = new EventEmitter();
  private readonly stdoutEndListeners: Array<() => void> = [];
  private readonly exitListeners: Array<
    (code: number | null, signal: NodeJS.Signals | null) => void
  > = [];
  private readonly errorListeners: Array<(error: Error) => void> = [];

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

  onStdoutEnd(listener: () => void): () => void {
    this.stdoutEndListeners.push(listener);
    return () => {
      const idx = this.stdoutEndListeners.indexOf(listener);
      if (idx >= 0) {
        this.stdoutEndListeners.splice(idx, 1);
      }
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

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.push(listener);
    return () => {
      const idx = this.errorListeners.indexOf(listener);
      if (idx >= 0) {
        this.errorListeners.splice(idx, 1);
      }
    };
  }

  async terminate(): Promise<void> {
    this.terminated = true;
    this.emitExit(0, null);
  }

  emitError(error: Error): void {
    for (const listener of Array.from(this.errorListeners)) {
      listener(error);
    }
  }

  pushStdout(text: string): void {
    this.stdoutEmitter.emit("data", Buffer.from(text, "utf8"));
  }

  pushStderr(chunk: Buffer): void {
    this.stderrEmitter.emit("data", chunk);
  }

  /** The exit, followed by the end of the output the way a pipe ends it when its writer left. */
  emitExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.emitExitHoldingOutput(code, signal);
    this.emitStdoutEnd();
  }

  /** The exit alone, while output of the process is still to be read. */
  emitExitHoldingOutput(code: number | null, signal: NodeJS.Signals | null): void {
    for (const listener of Array.from(this.exitListeners)) {
      listener(code, signal);
    }
  }

  emitStdoutEnd(): void {
    for (const listener of Array.from(this.stdoutEndListeners)) {
      listener();
    }
  }
}

describe("the exit of the ZCode process", () => {
  function requestOf(transport: ZCodeTransport) {
    return transport.request(
      "runtime/capabilities",
      { probe: true },
      { resultSchema: z.object({ ok: z.boolean() }) },
    );
  }

  it("reads an answer that was still on its way before it reports the exit", async () => {
    const channel = new FakeProcessChannel();
    const transport = createStdioTransport(channel);
    const pending = requestOf(transport);
    const closed: Array<Error | undefined> = [];
    transport.onClose((error) => closed.push(error));

    // Node reports the exit of a child while its output may still be on its way.
    channel.emitExitHoldingOutput(0, null);
    channel.pushStdout(`${JSON.stringify({ id: 1, result: { ok: true } })}\n`);
    expect(closed).toEqual([]);

    channel.emitStdoutEnd();

    await expect(pending).resolves.toEqual({ ok: true });
    expect(closed).toEqual([new ZCodeTransportClosedError("ZCode process exited with code 0")]);
  });

  it("reports the exit without the rest of the output once a moment passed", async () => {
    const channel = new FakeProcessChannel();
    const transport = createStdioTransport(channel, { outputEndMs: 20 });
    const pending = requestOf(transport);
    const closed = Promise.withResolvers<Error | undefined>();
    transport.onClose((error) => closed.resolve(error));
    // A process that handed its output on to another never ends it.
    channel.emitExitHoldingOutput(1, null);

    await expect(closed.promise).resolves.toEqual(
      new ZCodeTransportClosedError("ZCode process exited with code 1"),
    );
    await expect(pending).rejects.toThrow("ZCode process exited with code 1");

    // What arrives after that belongs to a transport that is closed.
    channel.pushStdout(`${JSON.stringify({ id: 1, result: { ok: true } })}\n`);
    channel.emitStdoutEnd();
    expect(channel.terminated).toBe(false);
  });

  it("keeps the exit as the reason when it is closed while the output drains", async () => {
    const channel = new FakeProcessChannel();
    const transport = createStdioTransport(channel);
    const pending = requestOf(transport);
    const closed: Array<Error | undefined> = [];
    transport.onClose((error) => closed.push(error));

    channel.emitExitHoldingOutput(null, "SIGKILL");
    await transport.close();

    const exited = new ZCodeTransportClosedError("ZCode process exited with signal SIGKILL");
    await expect(pending).rejects.toEqual(exited);
    expect(closed).toEqual([exited]);
  });
});

describe("a listener that throws", () => {
  it.each([
    {
      kind: "notification",
      listen: (transport: ZCodeTransport, listener: () => void) =>
        transport.onNotification(listener),
      line: { method: "startup/storageState", params: { phase: "ready" } },
    },
    {
      kind: "server request",
      listen: (transport: ZCodeTransport, listener: () => void) =>
        transport.onServerRequest(listener),
      line: { id: "srv-1", method: "interaction/requestProviderRuntimeHeaders", params: {} },
    },
  ])(
    "keeps the other $kind listeners and the rest of the chunk",
    async ({ kind, listen, line }) => {
      const channel = new FakeProcessChannel();
      const warnings: string[] = [];
      const transport = createStdioTransport(channel, {
        warn: (message) => warnings.push(message),
      });
      const heard: string[] = [];
      listen(transport, () => {
        heard.push("first");
        throw new Error("boom");
      });
      listen(transport, () => heard.push("second"));
      const pending = transport.request("runtime/capabilities");

      channel.pushStdout(
        `${JSON.stringify(line)}\n${JSON.stringify({ id: 1, result: { ok: true } })}\n`,
      );

      await expect(pending).resolves.toEqual({ ok: true });
      expect(heard).toEqual(["first", "second"]);
      expect(warnings).toEqual([`A ${kind} listener of the ZCode transport failed: boom`]);
      await transport.close();
    },
  );

  it("keeps the other stderr listeners", async () => {
    const channel = new FakeProcessChannel();
    const warnings: string[] = [];
    const transport = createStdioTransport(channel, {
      warn: (message) => warnings.push(message),
    });
    const texts: string[] = [];
    transport.onStderr(() => {
      throw new Error("boom");
    });
    transport.onStderr((text) => texts.push(text));

    channel.pushStderr(Buffer.from("warn: slow disk\n"));

    expect(texts).toEqual(["warn: slow disk\n"]);
    expect(warnings).toEqual(["A stderr listener of the ZCode transport failed: boom"]);
    await transport.close();
  });
});

describe("the stderr of the ZCode process", () => {
  it("passes a character on whole that arrived in two pieces", async () => {
    const channel = new FakeProcessChannel();
    const transport = createStdioTransport(channel);
    const texts: string[] = [];
    transport.onStderr((text) => texts.push(text));
    // The first byte of 한, then its other two, the way a pipe may deliver them.
    channel.pushStderr(Buffer.from([0xed]));
    channel.pushStderr(Buffer.from([0x95, 0x9c]));

    expect(texts).toEqual(["한"]);
    await transport.close();
  });

  it("passes on what a character still lacked once, before it reports the process ended", async () => {
    const channel = new FakeProcessChannel();
    const transport = createStdioTransport(channel);
    const texts: string[] = [];
    const seen: string[] = [];
    transport.onStderr((text) => {
      texts.push(text);
      seen.push("stderr");
    });
    transport.onClose(() => seen.push("closed"));
    channel.pushStderr(Buffer.from("warn: "));
    channel.pushStderr(Buffer.from([0xed]));
    // A character that may still be completed is held back.
    expect(texts).toEqual(["warn: "]);

    channel.emitExit(0, null);

    expect(texts).toEqual(["warn: ", "\uFFFD"]);
    expect(seen).toEqual(["stderr", "stderr", "closed"]);
  });
});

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

  it.each([
    {
      ended: "close()",
      async end(transport: ZCodeTransport) {
        await transport.close();
      },
      stopsTheProcess: true,
    },
    {
      ended: "an unexpected exit",
      async end(_transport: ZCodeTransport, channel: FakeProcessChannel) {
        channel.emitExit(1, null);
      },
      stopsTheProcess: false,
    },
  ])(
    "tells every close listener and stops the process when a listener throws on $ended",
    async ({ end, stopsTheProcess }) => {
      const channel = new FakeProcessChannel();
      const warnings: string[] = [];
      const transport = createStdioTransport(channel, {
        warn: (message) => warnings.push(message),
      });
      const heard: string[] = [];
      transport.onClose(() => {
        heard.push("first");
        throw new Error("The timeline could not be updated");
      });
      transport.onClose(() => {
        heard.push("second");
      });

      await end(transport, channel);

      expect(heard).toEqual(["first", "second"]);
      expect(warnings).toEqual([
        "A close listener of the ZCode transport failed: The timeline could not be updated",
      ]);
      expect([channel.stdinEnded, channel.terminated]).toEqual([stopsTheProcess, stopsTheProcess]);
    },
  );

  it("closes with the failure of a process that could not start, and fails what waited on it", async () => {
    const channel = new FakeProcessChannel();
    const transport = createStdioTransport(channel);
    const closeErrors: Array<Error | undefined> = [];
    transport.onClose((error) => {
      closeErrors.push(error);
    });

    const pending = transport.request("runtime/capabilities");
    channel.emitError(
      Object.assign(new Error("spawn /missing/zcode.cjs ENOENT"), { code: "ENOENT" }),
    );

    const failed = new ZCodeTransportClosedError(
      "ZCode process failed: spawn /missing/zcode.cjs ENOENT",
    );
    await expect(pending).rejects.toEqual(failed);
    expect(closeErrors).toEqual([failed]);
    // Nothing more reaches a process that is not there, and no exit ends its input.
    expect(() => transport.notify("v4/command", { type: "stop" })).toThrow(
      ZCodeTransportClosedError,
    );
    await expect(transport.request("runtime/capabilities")).rejects.toEqual(
      new ZCodeTransportClosedError(),
    );
    await transport.close();
    expect(channel.stdinEnded).toBe(false);
    expect(channel.terminated).toBe(true);
  });

  it("ignores a line that is not JSON and keeps handling the lines after it", async () => {
    const channel = new FakeProcessChannel();
    const warnings: string[] = [];
    const transport = createStdioTransport(channel, {
      warn: (message) => warnings.push(message),
    });
    const notifications: Array<{ method: string; params?: unknown }> = [];
    const closeErrors: Array<Error | undefined> = [];

    transport.onNotification((notification) => {
      notifications.push(notification);
    });
    transport.onClose((error) => {
      closeErrors.push(error);
    });
    const broken = '{"method":"v4/conversation/frame","params":{"wireVersion":3';

    const pending = transport.request("v4/command", { type: "sendText" });
    channel.pushStdout(`${broken}\n`);
    channel.pushStdout(
      `${JSON.stringify({ method: "startup/storageState", params: { phase: "ready" } })}\n` +
        `${JSON.stringify({ id: 1, result: { status: "accepted" } })}\n`,
    );

    await expect(pending).resolves.toEqual({ status: "accepted" });
    expect(notifications).toEqual([{ method: "startup/storageState", params: { phase: "ready" } }]);
    // The parser's own message quotes the line, so the warning reports only its length.
    expect(warnings).toEqual([
      `Ignoring a line from ZCode that is not JSON (${broken.length} characters)`,
    ]);
    expect(closeErrors).toEqual([]);
    await transport.close();
  });

  it("ignores a line that is not a protocol message and keeps handling the lines after it", async () => {
    const channel = new FakeProcessChannel();
    const warnings: string[] = [];
    const transport = createStdioTransport(channel, {
      warn: (message) => warnings.push(message),
    });
    const closeErrors: Array<Error | undefined> = [];

    transport.onClose((error) => {
      closeErrors.push(error);
    });

    const pending = transport.request("v4/command", { type: "sendText" });
    channel.pushStdout(
      '{"method":"startup/storageState","params":{"phase":"ready"},"extra":true}\n',
    );
    channel.pushStdout(`${JSON.stringify({ id: 1, result: { status: "accepted" } })}\n`);

    await expect(pending).resolves.toEqual({ status: "accepted" });
    expect(warnings).toEqual([
      'Ignoring a line from ZCode that is not a protocol message: Unrecognized key: "extra"',
    ]);
    expect(closeErrors).toEqual([]);
    await transport.close();
  });

  it("fails the requests whose answers are not protocol messages instead of timing them out", async () => {
    const channel = new FakeProcessChannel();
    const warnings: string[] = [];
    const transport = createStdioTransport(channel, {
      warn: (message) => warnings.push(message),
    });
    const closeErrors: Array<Error | undefined> = [];

    transport.onClose((error) => {
      closeErrors.push(error);
    });

    // Long enough that only the invalid answers, not time, can settle these requests.
    const answered = transport.request("v4/command", { type: "sendText" }, { timeoutMs: 60_000 });
    const refused = transport.request("v4/conversation/resync", {}, { timeoutMs: 60_000 });
    channel.pushStdout('{"id":1,"result":{"status":"accepted"},"extra":true}\n');
    channel.pushStdout('{"id":2,"error":{"code":-32000}}\n');

    const answerFailure: unknown = await answered.catch((error: unknown) => error);
    const refusalFailure: unknown = await refused.catch((error: unknown) => error);
    expect(answerFailure).toEqual(
      new ZCodeProtocolFrameError(
        'Invalid answer from ZCode to v4/command: Unrecognized key: "extra"',
      ),
    );
    expect(refusalFailure).toEqual(
      new ZCodeProtocolFrameError(
        "Invalid answer from ZCode to v4/conversation/resync: error.message: Invalid input: expected string, received undefined",
      ),
    );

    // The requests are settled, so the answer ZCode still owes changes nothing...
    channel.pushStdout('{"id":1,"result":{"status":"accepted"}}\n');
    // ...and the connection keeps serving the requests after them.
    const later = transport.request("runtime/capabilities", {}, { timeoutMs: 60_000 });
    channel.pushStdout('{"id":3,"result":{"sessionWorkspaceRouting":true}}\n');

    await expect(later).resolves.toEqual({ sessionWorkspaceRouting: true });
    expect(warnings).toEqual([
      'Ignoring a line from ZCode that is not a protocol message: Unrecognized key: "extra"',
      "Ignoring a line from ZCode that is not a protocol message: error.message: Invalid input: expected string, received undefined; 2 such lines so far",
    ]);
    expect(closeErrors).toEqual([]);
    await transport.close();
  });

  it("keeps a request pending when lines that are not protocol messages do not answer it", async () => {
    const channel = new FakeProcessChannel();
    const warnings: string[] = [];
    const transport = createStdioTransport(channel, {
      warn: (message) => warnings.push(message),
    });
    const closeErrors: Array<Error | undefined> = [];

    transport.onClose((error) => {
      closeErrors.push(error);
    });

    const pending = transport.request("v4/command", { type: "sendText" }, { timeoutMs: 60_000 });
    // A request ZCode wants answered itself under the same id, and an answer nobody asked for.
    channel.pushStdout(
      '{"id":1,"method":"interaction/requestProviderRuntimeHeaders","params":{},"extra":true}\n',
    );
    channel.pushStdout('{"id":99,"result":{"status":"accepted"},"extra":true}\n');
    channel.pushStdout(`${JSON.stringify({ id: 1, result: { status: "accepted" } })}\n`);

    await expect(pending).resolves.toEqual({ status: "accepted" });
    expect(warnings).toEqual([
      'Ignoring a line from ZCode that is not a protocol message: Unrecognized key: "extra"',
      'Ignoring a line from ZCode that is not a protocol message: Unrecognized key: "extra"; 2 such lines so far',
    ]);
    expect(closeErrors).toEqual([]);
    await transport.close();
  });

  it("reports fewer warnings as the lines it cannot read pile up", async () => {
    const channel = new FakeProcessChannel();
    const warnings: string[] = [];
    const transport = createStdioTransport(channel, {
      warn: (message) => warnings.push(message),
    });
    const unreadable = Array.from({ length: 1_050 }, () => "not json");
    const malformed = Array.from({ length: 12 }, () => '{"method":"m","extra":true}');

    channel.pushStdout(`${unreadable.join("\n")}\n`);
    channel.pushStdout(`${malformed.join("\n")}\n`);

    expect(warnings).toEqual([
      "Ignoring a line from ZCode that is not JSON (8 characters)",
      "Ignoring a line from ZCode that is not JSON (8 characters); 2 such lines so far",
      "Ignoring a line from ZCode that is not JSON (8 characters); 3 such lines so far",
      "Ignoring a line from ZCode that is not JSON (8 characters); 10 such lines so far",
      "Ignoring a line from ZCode that is not JSON (8 characters); 100 such lines so far",
      "Ignoring a line from ZCode that is not JSON (8 characters); 1000 such lines so far",
      'Ignoring a line from ZCode that is not a protocol message: Unrecognized key: "extra"',
      'Ignoring a line from ZCode that is not a protocol message: Unrecognized key: "extra"; 2 such lines so far',
      'Ignoring a line from ZCode that is not a protocol message: Unrecognized key: "extra"; 3 such lines so far',
      'Ignoring a line from ZCode that is not a protocol message: Unrecognized key: "extra"; 10 such lines so far',
    ]);
    await transport.close();
  });

  it("finishes closing and terminates the process even when a stderr listener throws on flush", async () => {
    const channel = new FakeProcessChannel();
    const warnings: string[] = [];
    const closed: Array<Error | undefined> = [];
    const transport = createStdioTransport(channel, {
      warn: (message) => warnings.push(message),
    });
    transport.onStderr(() => {
      throw new Error("stderr listener boom");
    });
    transport.onClose((error) => closed.push(error));
    const pending = transport.request("v4/command", {}, { timeoutMs: 60_000 });

    // Incomplete UTF-8 multi-byte sequence so stderrDecoder.end() flushes U+FFFD on close.
    channel.pushStderr(Buffer.from([0xe2, 0x82]));
    await transport.close();

    await expect(pending).rejects.toBeInstanceOf(ZCodeTransportClosedError);
    expect(channel.stdinEnded).toBe(true);
    expect(channel.terminated).toBe(true);
    expect(closed).toEqual([undefined]);
    expect(warnings).toEqual([
      "A stderr listener of the ZCode transport failed: stderr listener boom",
    ]);
  });
});
