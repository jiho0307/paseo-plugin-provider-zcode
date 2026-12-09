import type { ProviderMetric } from "@getpaseo/plugin/server/provider";

/**
 * Metric rows shaped like those of Paseo's built-in providers. Paseo keeps its
 * formatters inside its server package, so their rules are repeated here.
 * See docs/decisions/0009-replicate-paseo-formatters.md.
 */

export type TimeInterval = readonly [start: number, end: number];

/** Tokens as Claude reports them: `input` leaves out what the cache served. */
export interface MetricTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** ZCode's runtime totals. `inputTokens` includes cache reads and writes. */
export interface RuntimeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
}

/** The prompt of one model reply. `inputTokens` includes cache reads and writes. */
export interface ReplyCacheUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
}

export interface TurnMeasure {
  /** Null when the totals the turn started from are unknown. */
  tokens: MetricTokens | null;
  elapsedMs: number | null;
  activeMs: number | null;
  /** Null when ZCode did not record the count. */
  steps: number | null;
  /** When each tool call of the turn ran. */
  toolRuns: readonly TimeInterval[];
  /** The tool time ZCode measured, which takes the place of the runs when known. */
  toolMs?: number | null;
  fileChanges: { additions: number; deletions: number; files: number } | null;
}

const CACHE_HIT_OK_PERCENT = 50;

export function formatMetricDuration(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 0) {
    return null;
  }
  if (ms > 0 && ms < 50) {
    return "<0.1s";
  }
  const tenths = Math.round(ms / 100);
  if (tenths < 600) {
    return `${(tenths / 10).toFixed(1)}s`;
  }
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatMetricTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return "0";
  }
  const count = Math.round(tokens);
  if (count < 1000) {
    return String(count);
  }
  const tenthsOfThousands = Math.round(count / 100);
  if (tenthsOfThousands < 10_000) {
    return `${(tenthsOfThousands / 10).toFixed(1)}K`;
  }
  return `${(Math.round(count / 100_000) / 10).toFixed(1)}M`;
}

export function formatTokenPair(input: number, output: number): string {
  // Escaped on purpose: the agent tools that edit this workspace turn an up arrow, a
  // middle dot and a down arrow into ASCII, which would silently change the row.
  return `${formatMetricTokens(input)} \u2191 \u00B7 ${formatMetricTokens(output)} \u2193`;
}

/**
 * Unions overlapping or touching intervals, so time shared by parallel work
 * (tool calls running side by side) counts once.
 */
export function mergeTimeIntervals(intervals: readonly TimeInterval[]): [number, number][] {
  const ordered = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end >= start)
    .toSorted((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [start, end] of ordered) {
    const current = merged.at(-1);
    if (current && start <= current[1]) {
      current[1] = Math.max(current[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

export function tokensMetric(tokens: { input: number; output: number }): ProviderMetric[] {
  if (tokens.input + tokens.output <= 0) {
    return [];
  }
  return [{ label: "Tokens", value: formatTokenPair(tokens.input, tokens.output) }];
}

/** The share of prompt tokens served from cache, as a whole percent. */
export function cacheMetric(tokens: MetricTokens, label: string): ProviderMetric[] {
  const counts = [tokens.input, tokens.cacheRead, tokens.cacheWrite];
  if (counts.some((count) => !Number.isFinite(count) || count < 0)) {
    return [];
  }
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  if (prompt <= 0) {
    return [];
  }
  const percent = Math.round((tokens.cacheRead / prompt) * 100);
  return [
    { label, value: `${percent}%`, ...(percent >= CACHE_HIT_OK_PERCENT ? { tone: "ok" } : {}) },
  ];
}

/** Claude's definitions of ZCode's runtime totals. */
export function runtimeTokens(usage: RuntimeUsage): MetricTokens {
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  return {
    input: usage.inputTokens - usage.cacheReadTokens - cacheWrite,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens,
    cacheWrite,
  };
}

/** The tokens between two runtime totals, which is what one turn consumed. */
export function usageDelta(from: RuntimeUsage, to: RuntimeUsage): MetricTokens {
  const before = runtimeTokens(from);
  const after = runtimeTokens(to);
  return {
    input: after.input - before.input,
    output: after.output - before.output,
    cacheRead: after.cacheRead - before.cacheRead,
    cacheWrite: after.cacheWrite - before.cacheWrite,
  };
}

function durationMetric(label: string, ms: number | null): ProviderMetric[] {
  const value = ms === null ? null : formatMetricDuration(ms);
  return value ? [{ label, value }] : [];
}

function toolTimeMetric(
  toolRuns: readonly TimeInterval[],
  toolMs: number | null | undefined,
): ProviderMetric[] {
  const totalMs =
    toolMs ?? mergeTimeIntervals(toolRuns).reduce((sum, [start, end]) => sum + (end - start), 0);
  return totalMs > 0 ? durationMetric("Tool time", totalMs) : [];
}

function filesMetric(fileChanges: TurnMeasure["fileChanges"]): ProviderMetric[] {
  if (!fileChanges) {
    return [];
  }
  const { additions, deletions, files } = fileChanges;
  if (additions <= 0 && deletions <= 0 && files <= 0) {
    return [];
  }
  return [
    {
      label: "Files",
      value: `+${additions} -${deletions} (${files} ${files === 1 ? "file" : "files"})`,
    },
  ];
}

export function turnMetrics(turn: TurnMeasure): ProviderMetric[] {
  const { tokens } = turn;
  return [
    ...(tokens ? [...tokensMetric(tokens), ...cacheMetric(tokens, "Cache")] : []),
    ...durationMetric("Elapsed", turn.elapsedMs),
    ...durationMetric("Active", turn.activeMs),
    ...(turn.steps !== null && turn.steps > 1
      ? [{ label: "Steps", value: String(turn.steps) }]
      : []),
    ...toolTimeMetric(turn.toolRuns, turn.toolMs),
    ...filesMetric(turn.fileChanges),
  ];
}

/** The runtime's totals, with the cache hit of the last model reply. */
export function sessionMetrics(
  runtime: RuntimeUsage | null,
  lastReply: ReplyCacheUsage | null,
): ProviderMetric[] {
  return [
    ...(runtime ? tokensMetric(runtimeTokens(runtime)) : []),
    ...(lastReply
      ? cacheMetric(runtimeTokens({ ...lastReply, outputTokens: 0 }), "Cache (last reply)")
      : []),
  ];
}
