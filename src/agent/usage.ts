/**
 * What a `claude -p` call cost, from its `result` event (`--output-format json` or `stream-json`):
 * `total_cost_usd`, `usage` (`input_tokens`, `output_tokens`, `cache_creation_input_tokens`,
 * `cache_read_input_tokens`) and `num_turns`. The numbers are the CLI's own; Diemon only adds them up.
 * With a subscription login the CLI still reports `total_cost_usd` (what the same tokens would cost on
 * the API), so it is a measure of model use, not necessarily of money spent.
 */
export type Usage = {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  /** Model turns (`num_turns`). */
  turns: number;
  /** `claude -p` calls that reported a result. */
  calls: number;
};

export const ZERO_USAGE: Readonly<Usage> = Object.freeze({ costUsd: 0, inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, turns: 0, calls: 0 });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/** The usage a `result` event reports, or undefined when it reports none (an older CLI, a crash before the result). */
export function usageFromResult(event: unknown): Usage | undefined {
  if (!isRecord(event)) return undefined;
  const u = isRecord(event.usage) ? event.usage : undefined;
  if (u === undefined && typeof event.total_cost_usd !== 'number') return undefined;
  return {
    costUsd: num(event.total_cost_usd),
    inputTokens: num(u?.input_tokens),
    outputTokens: num(u?.output_tokens),
    cacheCreationTokens: num(u?.cache_creation_input_tokens),
    cacheReadTokens: num(u?.cache_read_input_tokens),
    turns: num(event.num_turns),
    calls: 1,
  };
}

export function addUsage(...parts: readonly (Usage | undefined)[]): Usage {
  const out: Usage = { ...ZERO_USAGE };
  for (const p of parts) {
    if (p === undefined) continue;
    out.costUsd += p.costUsd;
    out.inputTokens += p.inputTokens;
    out.outputTokens += p.outputTokens;
    out.cacheCreationTokens += p.cacheCreationTokens;
    out.cacheReadTokens += p.cacheReadTokens;
    out.turns += p.turns;
    out.calls += p.calls;
  }
  out.costUsd = Math.round(out.costUsd * 1e6) / 1e6;
  return out;
}

/** Every token the model read or wrote (cache reads included). */
export function totalTokens(u: Usage | undefined): number {
  return u === undefined ? 0 : u.inputTokens + u.outputTokens + u.cacheCreationTokens + u.cacheReadTokens;
}

export function formatUsd(n: number): string {
  if (n === 0) return '$0';
  return n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** `$0.42, 120k tokens (3 calls)` */
export function formatUsage(u: Usage | undefined): string {
  if (u === undefined || u.calls === 0) return 'no model calls';
  return `${formatUsd(u.costUsd)}, ${formatTokens(totalTokens(u))} tokens (${u.calls} call${u.calls === 1 ? '' : 's'})`;
}
