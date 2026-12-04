import { describe, expect, it } from "vitest";
import { forwardStderrLines } from "./stderr";
import type { StderrSource } from "./stderr";

function createFakeSource() {
  const stderrListeners = new Set<(text: string) => void>();
  const closeListeners = new Set<(error?: Error) => void>();
  const source: StderrSource = {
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
  };
  return {
    source,
    writeStderr(text: string) {
      for (const listener of Array.from(stderrListeners)) {
        listener(text);
      }
    },
    close() {
      for (const listener of Array.from(closeListeners)) {
        listener();
      }
    },
    listenerCount() {
      return stderrListeners.size + closeListeners.size;
    },
  };
}

describe("forwardStderrLines", () => {
  it("writes complete lines across chunk boundaries", () => {
    const fake = createFakeSource();
    const lines: string[] = [];
    forwardStderrLines(fake.source, (line) => lines.push(line));

    fake.writeStderr("first li");
    fake.writeStderr("ne\r\nsecond line\n\nthird");

    expect(lines).toEqual(["first line", "second line"]);
  });

  it("flushes the trailing partial line and detaches on close", () => {
    const fake = createFakeSource();
    const lines: string[] = [];
    forwardStderrLines(fake.source, (line) => lines.push(line));

    fake.writeStderr("Error: startup failed");
    fake.close();

    expect(lines).toEqual(["Error: startup failed"]);
    expect(fake.listenerCount()).toBe(0);
  });
});
