import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { spawnZCodeProcessChannel } from "./process-channel";

/** The environment of the test process, with the entries a launch can name. */
const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

// The channel runs the Node that runs these tests as its child, so no ZCode installation is needed.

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

  it("raises no unhandled error for a frame written to a child that closed its input", async () => {
    // The exit of a child is reported a moment after the child is gone. A frame written in that
    // moment fails to reach it, and the failure comes back as an error of the input stream.
    const channel = spawnZCodeProcessChannel(
      {
        command: process.execPath,
        args: [
          "-e",
          [
            // The child keeps running after it closed its input, wherever that fails its reads.
            "process.stdin.on('error', () => {});",
            "require('node:fs').closeSync(0);",
            "process.stdout.write('input closed\\n');",
            "setInterval(() => {}, 1000);",
          ].join(" "),
        ],
        env,
      },
      { gracefulCloseMs: 100 },
    );
    await new Promise<void>((resolve) => {
      const off = channel.onStdout((chunk) => {
        if (chunk.toString("utf8").includes("input closed\n")) {
          off();
          resolve();
        }
      });
    });

    // How a runner ends a process differs by platform, so what is counted here is its report.
    let exitReports = 0;
    const exited = new Promise<void>((resolve) => {
      channel.onExit(() => {
        exitReports += 1;
        resolve();
      });
    });
    channel.writeStdin(`${JSON.stringify({ id: 1, method: "probe" })}\n`);
    await channel.terminate();
    await exited;
    expect(exitReports).toBe(1);
  });
});
