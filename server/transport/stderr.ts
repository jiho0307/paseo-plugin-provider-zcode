import type { ZCodeTransport } from "./stdio";

export type StderrSource = Pick<ZCodeTransport, "onStderr" | "onClose">;

// ZCode's stderr carries startup and crash diagnostics that the exit code alone does not explain.
export function forwardStderrLines(source: StderrSource, write: (line: string) => void): void {
  let remainder = "";
  const block: string[] = [];
  const header = /^ProviderBusinessError: \[(1302|1234)\]\[(.+)\]\[([^\]]+)\]$/;

  function flushBlock(): void {
    for (const line of block) {
      write(line);
    }
    block.length = 0;
  }

  function writeLine(rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) return;

    // Only collapse complete ZCode error dumps. Preserve truncated or unfamiliar diagnostics.
    if (block.length > 0) {
      if (line === "}") {
        const match = header.exec(block[0] ?? "");
        const status = /^  responseStatus: (\d{3}),?$/m.exec(block.join("\n"));
        if (match && status && block.includes("  isProviderBusinessError: true,")) {
          const [, code, message, requestId] = match;
          write(`HTTP ${status[1]} | ${code} | ${message} | requestId=${requestId}`);
          block.length = 0;
          return;
        }
      } else if (line.startsWith("  ") && block.length < 128) {
        block.push(line);
        return;
      }
      flushBlock();
    }

    if (header.test(line)) {
      block.push(line);
    } else {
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
    flushBlock();
    remainder = "";
    offStderr();
    offClose();
  });
}
