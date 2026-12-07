import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { spawnZCodeProcessChannel, ZCodeProcessDidNotEndError } from "./process-channel";

/** The environment of the test process, with the entries a launch can name. */
const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

// The channel runs the Node that runs these tests as its child, so no ZCode installation is needed.

/** Ends the process of a test that the channel left alone, where it is still there. */
function endLeftProcess(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(pid);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return;
    }
    throw error;
  }
}

describe("ZCode process channel", () => {
  it("reports a command that cannot start, and needs no exit to end", async () => {
    const missing = join(tmpdir(), "zcode-channel-missing-runtime");
    const channel = spawnZCodeProcessChannel({
      command: missing,
      args: [],
      env,
    });
    const exits: Array<[number | null, NodeJS.Signals | null]> = [];
    const failures: Error[] = [];
    channel.onExit((code, signal) => exits.push([code, signal]));
    const reported = new Promise<void>((resolve) => {
      channel.onError((error) => {
        failures.push(error);
        resolve();
      });
    });

    await reported;
    expect(failures.map((error) => error.message)).toEqual([`spawn ${missing} ENOENT`]);
    expect(exits).toEqual([]);
    // A process that never ran reports no exit, so ending it must not wait for one.
    channel.endStdin();
    await channel.terminate();
    expect(exits).toEqual([]);
  });

  it("raises no unhandled error for a frame written to a child that already exited", async () => {
    // The exit of a child is reported a moment after the child is gone, and a frame written in
    // that moment fails with EPIPE on the input of the child. The loop is held still until the
    // child is gone, so that the write lands in that moment.
    const channel = spawnZCodeProcessChannel(
      { command: process.execPath, args: ["-e", "process.exit(0)"], env },
      { gracefulCloseMs: 100 },
    );
    const exit = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      channel.onExit((code, signal) => resolve([code, signal]));
    });
    // A child that only exits is gone long before this hold ends, on the slowest runner as well.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);

    channel.writeStdin(`${JSON.stringify({ id: 1, method: "probe" })}\n`);
    expect(await exit).toEqual([0, null]);
  });

  it("starts ZCode without the two variables that name the managed secret", async () => {
    // app-server hands its environment on to every MCP server and tool shell it starts, and
    // leaves each seal and open of a credential to the plugin, which keeps the secret of the
    // launch to itself.
    const probe = [
      "const keys = ['ZCODE_CREDENTIAL_SECRET', 'ZCODE_CREDENTIAL_SECRET_FILE', 'PROBE', 'PATH'];",
      "process.stdout.write(JSON.stringify(Object.fromEntries(",
      "keys.map((key) => [key, process.env[key] ?? null]))) + '\\n');",
    ].join(" ");
    const channel = spawnZCodeProcessChannel(
      {
        command: process.execPath,
        args: ["-e", probe],
        env: {
          ...env,
          ZCODE_CREDENTIAL_SECRET: "launch-secret",
          zcode_credential_secret: "lowercase-launch-secret",
          ZCODE_CREDENTIAL_SECRET_FILE: "/etc/zcode/secret",
          zcode_credential_secret_file: "/etc/zcode/lowercase-secret",
          PROBE: "kept",
        },
      },
      { gracefulCloseMs: 100 },
    );
    const stdout = await new Promise<string>((resolve) => {
      let output = "";
      channel.onStdout((chunk) => {
        output += chunk.toString("utf8");
        if (output.includes("\n")) resolve(output);
      });
    });

    expect(JSON.parse(stdout)).toEqual({
      ZCODE_CREDENTIAL_SECRET: null,
      ZCODE_CREDENTIAL_SECRET_FILE: null,
      PROBE: "kept",
      PATH: process.env.PATH ?? null,
    });
    channel.endStdin();
    await channel.terminate();
  });

  it("ends by force a process that stays after the end of its input", async () => {
    // The signal that ends it by force differs between platforms, so only the fact of its end.
    const stays = "process.stdin.on('data', () => {}); setInterval(() => {}, 1_000);";
    const channel = spawnZCodeProcessChannel(
      { command: process.execPath, args: ["-e", stays], env },
      { gracefulCloseMs: 20 },
    );
    const exits: Array<[number | null, NodeJS.Signals | null]> = [];
    channel.onExit((code, signal) => exits.push([code, signal]));

    await channel.terminate();

    expect(exits).toHaveLength(1);
  });

  it("stops waiting for a process that the forced stop did not end", async () => {
    // A process that the kernel cannot end yet reports no exit, and no wait brings that about.
    const stays = "setInterval(() => {}, 1_000);";
    const channel = spawnZCodeProcessChannel(
      { command: process.execPath, args: ["-e", stays], env },
      { gracefulCloseMs: 20, forcedCloseMs: 40, terminate: async () => {} },
    );
    const pid = channel.pid;
    try {
      await expect(channel.terminate()).rejects.toEqual(new ZCodeProcessDidNotEndError(40));
    } finally {
      endLeftProcess(pid);
    }
  });
});
