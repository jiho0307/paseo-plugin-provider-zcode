import type { ZCodeTransport } from "./stdio";

export type StderrSource = Pick<ZCodeTransport, "onStderr" | "onClose">;

// ZCode's stderr carries startup and crash diagnostics that the exit code alone does not explain.
export function forwardStderrLines(source: StderrSource, write: (line: string) => void): void {
  let remainder = "";

  function writeLine(rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length > 0) {
      write(line);
    }
  }

  const offStderr = source.onStderr((text) => {
    const lines = (remainder + text).split("\n");
    remainder = lines.pop() ?? "";
    for (const line of lines) {
      writeLine(line);
    }
  });

  const offClose = source.onClose(() => {
    writeLine(remainder);
    remainder = "";
    offStderr();
    offClose();
  });
}
