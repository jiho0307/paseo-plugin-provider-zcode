import { describe, expect, it } from "vitest";
import {
  cacheMetric,
  formatMetricDuration,
  formatMetricTokens,
  formatTokenPair,
  mergeTimeIntervals,
  runtimeTokens,
  sessionMetrics,
  tokensMetric,
  turnMetrics,
  usageDelta,
} from "./metrics";

const beforeTurn = { inputTokens: 29_568, outputTokens: 3, cacheReadTokens: 0 };
const afterTurn = { inputTokens: 257_021, outputTokens: 154, cacheReadTokens: 160_064 };

describe("ZCode metric rows", () => {
  it.each([
    [0, "0"],
    [-5, "0"],
    [3, "3"],
    [999, "999"],
    [1000, "1.0K"],
    [29_568, "29.6K"],
    [99_404, "99.4K"],
    [999_499, "999.5K"],
    [999_999, "1.0M"],
    [1_234_567, "1.2M"],
  ])("formats %d tokens as %s", (tokens, value) => {
    expect(formatMetricTokens(tokens)).toBe(value);
  });

  it.each([
    [-1, null],
    [Number.NaN, null],
    [0, "0.0s"],
    [49, "<0.1s"],
    [50, "0.1s"],
    [149, "0.1s"],
    [168, "0.2s"],
    [1250, "1.3s"],
    [9977, "10.0s"],
    [59_940, "59.9s"],
    [59_960, "1m 0s"],
    [125_000, "2m 5s"],
  ])("formats %d ms as %s", (ms, value) => {
    expect(formatMetricDuration(ms)).toBe(value);
  });

  it("pairs uncached input and output tokens on one line", () => {
    // Escapes, like in the implementation: the editing tools of this workspace turn the
    // characters themselves into ASCII.
    expect(formatTokenPair(67_389, 151)).toBe("67.4K \u2191 \u00B7 151 \u2193");
    expect(formatTokenPair(0, 3)).toBe("0 \u2191 \u00B7 3 \u2193");
  });

  it("separates the pair with exactly an up arrow, a middle dot and a down arrow", () => {
    expect(Array.from(formatTokenPair(1, 2), (char) => char.codePointAt(0))).toEqual([
      0x31, 0x20, 0x2191, 0x20, 0xb7, 0x20, 0x32, 0x20, 0x2193,
    ]);
  });

  it("merges tool runs so parallel time counts once", () => {
    expect(
      mergeTimeIntervals([
        [6000, 6070],
        [2000, 2098],
        [2060, 2120],
        [7000, 6900],
        [Number.NaN, 1],
      ]),
    ).toEqual([
      [2000, 2120],
      [6000, 6070],
    ]);
  });

  it("leaves cache reads and writes out of the input and reports the hit share as a whole percent", () => {
    expect(runtimeTokens({ ...afterTurn, cacheWriteTokens: 12 })).toEqual({
      input: 96_945,
      output: 154,
      cacheRead: 160_064,
      cacheWrite: 12,
    });
    const withCacheWrite = runtimeTokens({
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 50,
      cacheWriteTokens: 20,
    });
    expect(cacheMetric(withCacheWrite, "Cache")).toEqual([
      { label: "Cache", value: "50%", tone: "ok" },
    ]);
    expect(usageDelta(beforeTurn, afterTurn)).toEqual({
      input: 67_389,
      output: 151,
      cacheRead: 160_064,
      cacheWrite: 0,
    });
    expect(cacheMetric(usageDelta(beforeTurn, afterTurn), "Cache")).toEqual([
      { label: "Cache", value: "70%", tone: "ok" },
    ]);
    expect(cacheMetric({ input: 51, output: 1, cacheRead: 49, cacheWrite: 0 }, "Cache")).toEqual([
      { label: "Cache", value: "49%" },
    ]);
    expect(cacheMetric({ input: 50, output: 1, cacheRead: 50, cacheWrite: 0 }, "Cache")).toEqual([
      { label: "Cache", value: "50%", tone: "ok" },
    ]);
  });

  it("omits the token line when nothing was sent or generated", () => {
    expect(tokensMetric({ input: 0, output: 0 })).toEqual([]);
    expect(tokensMetric({ input: 0, output: 151 })).toEqual([
      { label: "Tokens", value: "0 \u2191 \u00B7 151 \u2193" },
    ]);
  });

  it("lists a finished turn's rows and leaves out what ZCode did not record", () => {
    expect(
      turnMetrics({
        tokens: usageDelta(beforeTurn, afterTurn),
        elapsedMs: 9977,
        activeMs: 9987,
        steps: 3,
        toolRuns: [
          [2000, 2098],
          [2060, 2120],
        ],
        fileChanges: { additions: 6, deletions: 0, files: 2 },
      }),
    ).toEqual([
      { label: "Tokens", value: "67.4K \u2191 \u00B7 151 \u2193" },
      { label: "Cache", value: "70%", tone: "ok" },
      { label: "Elapsed", value: "10.0s" },
      { label: "Active", value: "10.0s" },
      { label: "Steps", value: "3" },
      { label: "Tool time", value: "0.1s" },
      { label: "Files", value: "+6 -0 (2 files)" },
    ]);

    expect(
      turnMetrics({
        tokens: null,
        elapsedMs: null,
        activeMs: 1250,
        steps: 1,
        toolRuns: [[3000, 3000]],
        fileChanges: { additions: 0, deletions: 0, files: 0 },
      }),
    ).toEqual([{ label: "Active", value: "1.3s" }]);
  });

  it("reports the runtime totals with the cache hit of the last model reply", () => {
    expect(
      sessionMetrics(afterTurn, { inputTokens: 1000, cacheReadTokens: 700, cacheWriteTokens: 100 }),
    ).toEqual([
      { label: "Tokens", value: "97.0K \u2191 \u00B7 154 \u2193" },
      { label: "Cache (last reply)", value: "70%", tone: "ok" },
    ]);
    expect(sessionMetrics(afterTurn, { inputTokens: 1000, cacheReadTokens: 120 })).toEqual([
      { label: "Tokens", value: "97.0K \u2191 \u00B7 154 \u2193" },
      { label: "Cache (last reply)", value: "12%" },
    ]);
    expect(sessionMetrics({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }, null)).toEqual(
      [],
    );
  });

  it("reports the cache hit of the last reply when the runtime has no totals yet", () => {
    expect(
      sessionMetrics(
        { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
        { inputTokens: 800, cacheReadTokens: 600, cacheWriteTokens: 0 },
      ),
    ).toEqual([{ label: "Cache (last reply)", value: "75%", tone: "ok" }]);
  });

  it.each([
    { inputTokens: 0, cacheReadTokens: 0 },
    { inputTokens: -1, cacheReadTokens: 0 },
    { inputTokens: 100, cacheReadTokens: -1 },
    { inputTokens: 100, cacheReadTokens: 101 },
    { inputTokens: 100, cacheReadTokens: 60, cacheWriteTokens: 50 },
  ])("leaves out the cache hit of a reply that cannot be measured (%j)", (cache) => {
    expect(sessionMetrics(null, cache)).toEqual([]);
  });
});
