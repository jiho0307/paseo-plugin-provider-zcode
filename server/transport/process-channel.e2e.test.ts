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
});
