import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { configPath } from '../config/load.js';
import type { LoadedConfig } from '../config/schema.js';
import { REPORT_JSON, type RunReport } from '../report/model.js';
import type { Verdict } from '../run/verdict.js';

export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/;

export function runsDir(config: Pick<LoadedConfig, 'root' | 'runsDir'>): string {
  return configPath(config, config.runsDir);
}

/** Run ids that have a run-report.json, newest first. */
export function listRunIds(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => RUN_ID.test(name) && existsSync(join(dir, name, REPORT_JSON)))
    .map((name) => ({ name, t: statSync(join(dir, name, REPORT_JSON)).mtimeMs }))
    .sort((a, b) => b.name.localeCompare(a.name) || b.t - a.t)
    .map((r) => r.name);
}

export function readRunReport(dir: string, runId: string): RunReport {
  if (!RUN_ID.test(runId)) throw new Error(`invalid run id ${JSON.stringify(runId)}`);
  const file = join(dir, runId, REPORT_JSON);
  if (!existsSync(file)) throw new Error(`no run ${runId} in ${dir}`);
  return JSON.parse(readFileSync(file, 'utf8')) as RunReport;
}

/** The latest verdict of each journey id across the runs (newest run first). */
export function lastVerdicts(dir: string, limit = 200): Map<string, { verdict: Verdict; runId: string }> {
  const out = new Map<string, { verdict: Verdict; runId: string }>();
  for (const runId of listRunIds(dir).slice(0, limit)) {
    let report: RunReport;
    try {
      report = readRunReport(dir, runId);
    } catch {
      continue;
    }
    for (const j of report.journeys) if (!out.has(j.id)) out.set(j.id, { verdict: j.verdict, runId });
  }
  return out;
}
