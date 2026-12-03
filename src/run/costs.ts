import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Usage, addUsage } from '../agent/usage.js';

/**
 * `.diemon/costs.jsonl`: one line per command that called a model (run, author, sync, explore), with what
 * it cost as claude reported it. Runs also keep their cost in run-report.json; this ledger is what makes
 * author, sync and explore visible (in `diemon ui`) too. Never fatal: a ledger that cannot be written is skipped.
 */
export const COSTS_FILE = 'costs.jsonl';

export type CostEntry = {
  at: string;
  command: 'run' | 'author' | 'sync' | 'explore';
  usage: Usage;
  runId?: string;
  /** The journeys it was for (drafted, affected, run). */
  journeys?: string[];
};

const file = (root: string): string => join(root, '.diemon', COSTS_FILE);

export function appendCost(root: string, entry: CostEntry): void {
  try {
    mkdirSync(join(root, '.diemon'), { recursive: true });
    appendFileSync(file(root), `${JSON.stringify(entry)}\n`);
  } catch {
    // the ledger is a convenience
  }
}

export function readCosts(root: string, limit = 2000): CostEntry[] {
  if (!existsSync(file(root))) return [];
  const out: CostEntry[] = [];
  for (const line of readFileSync(file(root), 'utf8').split('\n').slice(-limit)) {
    if (line.trim() === '') continue;
    try {
      const e = JSON.parse(line) as CostEntry;
      if (typeof e.command === 'string' && typeof e.usage === 'object' && e.usage !== null) out.push(e);
    } catch {
      // a torn line is skipped
    }
  }
  return out;
}

/** Totals per command over the ledger. */
export function costTotals(entries: readonly CostEntry[]): Record<CostEntry['command'], Usage> {
  const by = (c: CostEntry['command']): Usage => addUsage(...entries.filter((e) => e.command === c).map((e) => e.usage));
  return { run: by('run'), author: by('author'), sync: by('sync'), explore: by('explore') };
}
