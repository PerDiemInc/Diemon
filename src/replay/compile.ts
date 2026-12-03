import type { Usage } from '../agent/usage.js';
import { type Journey, checkKind } from '../journey/schema.js';
import type { ToolkitState } from '../toolkit/state.js';
import { type Baseline, REPLAY_FORMAT, type ReplayScript, type ReplayStep, journeyDigest, replayScriptSchema } from './script.js';

/**
 * Compiles a replay script from the toolkit state of ONE clean pass. Clean means: the session called `finish`, no
 * call was refused or failed, every recorded check result passed (a judged one is pending: its review decides),
 * every required check the agent can call was checked, and every action can be stored (named by selector,
 * typed text from the intent). Anything else refuses: a script that might not walk the same path is never kept.
 * Pure: the caller writes the result.
 */
export function compileScript(o: {
  journey: Journey;
  state: ToolkitState;
  runId: string;
  mode: 'live' | 'replay+fallback';
  at: Date;
  /** This journey's own usage and duration in that run. */
  usage: Usage;
  durationMs: number;
  /** The baseline of the script it replaces, kept when this pass was not fully live. */
  previous?: Baseline;
}): { ok: true; script: ReplayScript } | { ok: false; reason: string } {
  const { state, journey } = o;
  if (state.finished === null) return { ok: false, reason: 'the session did not call finish' };
  if (state.refusals.length > 0) return { ok: false, reason: `${state.refusals.length} call(s) were refused` };
  if ((state.errors ?? 0) > 0) return { ok: false, reason: `${state.errors} call(s) failed` };
  const actions = state.actions ?? [];
  if (actions.length === 0) return { ok: false, reason: 'no actions were recorded' };
  const unstorable = actions.find((a) => !a.storable);
  if (unstorable !== undefined) return { ok: false, reason: `a ${unstorable.tool} step cannot be stored: ${unstorable.why ?? 'unknown reason'}` };
  const kinds = new Map(journey.checks.map((c) => [c.id, checkKind(c)]));
  const bad = state.checks.find((c) => (kinds.get(c.id) === 'judged' ? c.passed !== null : c.passed !== true));
  if (bad !== undefined) return { ok: false, reason: `check ${bad.id} had a result that did not pass` };
  const checked = new Set(actions.filter((a) => a.tool === 'check').map((a) => a.checkId));
  const missing = journey.checks.filter((c) => c.required && checkKind(c) !== 'command' && checkKind(c) !== 'log' && !checked.has(c.id));
  if (missing.length > 0) return { ok: false, reason: `required check(s) ${missing.map((c) => c.id).join(', ')} were not checked by the session` };

  const steps: ReplayStep[] = [];
  for (const a of actions) {
    switch (a.tool) {
      case 'press':
        steps.push({ tool: 'press', target: a.target ?? [] });
        break;
      case 'type':
        steps.push({ tool: 'type', target: a.target ?? [], intentSpan: a.intentSpan ?? { start: 0, length: 0 } });
        break;
      case 'scroll':
      case 'swipe':
        steps.push({ tool: a.tool, direction: a.direction ?? 'down' });
        break;
      case 'wait':
        steps.push({ tool: 'wait', seconds: a.seconds ?? 1 });
        break;
      case 'open_deep_link':
        steps.push({ tool: 'open_deep_link', url: a.url ?? '' });
        break;
      case 'check':
        steps.push({ tool: 'check', id: a.checkId ?? '' });
        break;
      default:
        steps.push({ tool: a.tool });
    }
  }
  const baseline: Baseline | undefined = o.mode === 'live' ? { runId: o.runId, durationMs: o.durationMs, usage: o.usage } : o.previous;
  const script = {
    format: REPLAY_FORMAT,
    journeyId: journey.id,
    journeyDigest: journeyDigest(journey),
    source: { runId: o.runId, mode: o.mode, compiledAt: o.at.toISOString() },
    ...(baseline === undefined ? {} : { baseline }),
    steps,
  };
  const parsed = replayScriptSchema.safeParse(script);
  if (!parsed.success) return { ok: false, reason: `the compiled script is invalid: ${parsed.error.issues[0]?.message ?? 'unknown problem'}` };
  return { ok: true, script: parsed.data };
}
