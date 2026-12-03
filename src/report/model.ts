import type { Finding, UxNote } from '../toolkit/state.js';
import type { CheckResult, Verdict } from '../run/verdict.js';

export const REPORT_JSON = 'run-report.json';
export const REPORT_MD = 'report.md';
export const REPORT_HTML = 'report.html';
export const BUGS_DIR = 'bugs';

export type SessionSummary = {
  status: 'finished' | 'budget_exhausted' | 'timeout' | 'crashed' | 'blocked' | 'not_run';
  turns: number;
  summary?: string;
  reason?: string;
};

export type JourneyReport = {
  id: string;
  title: string;
  file: string;
  intent: string;
  tags: string[];
  start: 'fresh' | 'signed-in';
  verdict: Verdict;
  reasons: string[];
  startedAt: string;
  durationMs: number;
  session: SessionSummary;
  checks: CheckResult[];
  findings: Finding[];
  uxNotes: UxNote[];
  /** Evidence id -> path relative to the run directory, for every evidence a check, finding or bug cites. */
  evidencePaths: Record<string, string>;
  /** A screenshot taken by Diemon when the journey ended (best effort). */
  finalScreenshot?: string;
  /** Screenshots the toolkit took when a required check failed: check id -> evidence id. */
  failureScreenshots: Record<string, string>;
  /** Bug drafts, relative to the run directory. */
  bugs: string[];
  refusals: number;
  toolCalls: number;
};

export type RunReport = {
  version: 1;
  tool: { name: 'diemon'; version: string };
  runId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  app: { bundleId: string; install: 'built' | 'installed' | 'system' };
  simulator: { device: string; runtime?: string; leaseId?: string; udid?: string; kept?: boolean };
  agent: { model: string; judgeModel: string };
  verdict: Verdict;
  exitCode: number;
  journeys: JourneyReport[];
  notes: string[];
};
