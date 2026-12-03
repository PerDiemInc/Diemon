import type { Usage } from '../agent/usage.js';
import type { BuildCacheOutcome } from '../build/cache.js';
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

/** How a journey was driven: by the agent, by its replay script, or by the script and then the agent. */
export type RunMode = 'live' | 'replay' | 'replay+fallback';

export type ReplayInfo = {
  /** Why it ran live (no script yet, a stale script, replay turned off). */
  why?: string;
  /** Steps in the script, and how many replayed before it finished or stopped. */
  steps?: number;
  replayed?: number;
  replayMs?: number;
  /** How long the agent session took (live, or the fallback). */
  agentMs?: number;
  /** The first step the replay could not do (1-based). */
  stale?: { step: number; what: string; reason: string };
  /** Against the last fully live pass of this journey: what this attempt did not spend. */
  saved?: { tokens: number; usd: number; baselineRunId: string; baselineTokens: number; baselineMs: number };
  /** After a pass with recording on: the script written, or why none was. */
  recording?: string;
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
  mode?: RunMode;
  replay?: ReplayInfo;
  /** What the model calls of this journey cost: the agent session plus the judged reviews. */
  usage?: Usage;
};

export type RunReport = {
  version: 1;
  tool: { name: 'diemon'; version: string };
  runId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  app: { bundleId: string; install: 'built' | 'installed' | 'system'; buildCache?: BuildCacheOutcome };
  simulator: { device: string; runtime?: string; leaseId?: string; udid?: string; kept?: boolean; mode?: 'slim' | 'full'; modeWhy?: string; warmPool?: number };
  /** How journeys were run (`run.replay`, `run.record`). */
  replay?: { mode: 'auto' | 'off' | 'only'; record: boolean };
  /** The sum of every journey's usage. */
  usage?: Usage;
  /** `--max-cost`: the limit, what was spent, and whether journeys were left unstarted. */
  budget?: { maxCostUsd: number; spentUsd: number; stopped: boolean };
  agent: { model: string; judgeModel: string };
  verdict: Verdict;
  exitCode: number;
  journeys: JourneyReport[];
  notes: string[];
};
