import type { EvidenceKind } from '../audit/store.js';
import { evaluateElement } from '../checks/element.js';
import { evaluateLog } from '../checks/log.js';
import type { CheckOutcome } from '../checks/types.js';
import { bundleIdOf } from '../device/snapshot.js';
import { type Check, type CheckKind, type Journey, checkKind } from '../journey/schema.js';
import type { RecordedCheck } from '../toolkit/state.js';

export type Verdict = 'pass' | 'fail' | 'inconclusive' | 'blocked';

/** Exit codes of `diemon run` (DESIGN.md). */
export const EXIT_CODES: Readonly<Record<Verdict, number>> = { pass: 0, fail: 1, blocked: 3, inconclusive: 5 };
export const EXIT_USAGE = 2;

/** The final result of one check in a journey. */
export type CheckResult = {
  id: string;
  kind: CheckKind;
  required: boolean;
  description: string;
  /** `not-checked`: never reached; `pending`: a judged check without a usable review. */
  outcome: 'pass' | 'fail' | 'not-checked' | 'pending';
  detail: string;
  evidenceIds: string[];
  /** Decided by a model looking at a screenshot (a `judged` check), not by code. */
  judged: boolean;
  /** How many results the agent recorded for it. */
  attempts: number;
};

/** What the orchestrator found for a check after the session (log/command at journey end, judged reviews). */
export type AfterSession = Record<string, { outcome: CheckOutcome; evidenceIds: string[] }>;

/** What re-evaluation needs from the run store. */
export type EvidenceReader = { ref(id: string): { kind: EvidenceKind } | undefined; readText(id: string): string };

const NEEDS: Partial<Record<CheckKind, EvidenceKind>> = { element: 'snapshot', log: 'log' };

/**
 * Re-evaluates one recorded check from the stored evidence (never trusting what the toolkit said):
 * the evidence must exist and be of the kind the check reads, and an element check's snapshot must be
 * of the app under test. Returns undefined when the record cannot count (it is then ignored).
 */
export function reevaluate(check: Check, rec: RecordedCheck, store: EvidenceReader, bundleId: string): { outcome: CheckOutcome; why?: string } | undefined {
  const kind = checkKind(check);
  const need = NEEDS[kind];
  if (need === undefined) return undefined;
  const id = rec.evidenceIds[0];
  if (id === undefined || rec.evidenceIds.length !== 1) return undefined;
  const ref = store.ref(id);
  if (ref === undefined || ref.kind !== need) return undefined;
  const text = store.readText(id);
  if (kind === 'element' && 'element' in check.expect) {
    let app: string | undefined;
    try {
      app = bundleIdOf(JSON.parse(text));
    } catch {
      app = undefined;
    }
    if (app !== bundleId) return undefined;
    return { outcome: evaluateElement(check.expect, text) };
  }
  if ('log' in check.expect) return { outcome: evaluateLog(check.expect.log, text) };
  return undefined;
}

/**
 * The final result of every check of a journey. Element and log checks: the LATEST recorded result
 * that counts, re-evaluated from its evidence (a later pass beats an earlier failure: the agent may
 * check again after the screen settles). Log checks never checked by the agent, and every command
 * check, come from `after` (evaluated by Diemon at the end of the journey). Judged checks come from
 * their review in `after`; without one they are `pending`.
 */
export function finalizeChecks(journey: Journey, recorded: readonly RecordedCheck[], store: EvidenceReader, bundleId: string, after: AfterSession = {}): CheckResult[] {
  return journey.checks.map((check): CheckResult => {
    const kind = checkKind(check);
    const mine = recorded.filter((r) => r.id === check.id);
    const base = { id: check.id, kind, required: check.required, description: check.description, judged: kind === 'judged', attempts: mine.length };
    const late = after[check.id];
    if (kind === 'judged') {
      if (late !== undefined) return { ...base, outcome: late.outcome.passed ? 'pass' : 'fail', detail: late.outcome.detail, evidenceIds: late.evidenceIds };
      const shots = mine.flatMap((r) => r.evidenceIds);
      return { ...base, outcome: mine.length === 0 ? 'not-checked' : 'pending', detail: mine.length === 0 ? 'never checked' : 'no usable review of the screenshot', evidenceIds: shots };
    }
    if (kind === 'command' || (kind === 'log' && mine.length === 0)) {
      if (late === undefined) return { ...base, outcome: 'not-checked', detail: 'not evaluated (the journey did not get that far)', evidenceIds: [] };
      return { ...base, outcome: late.outcome.passed ? 'pass' : 'fail', detail: late.outcome.detail, evidenceIds: late.evidenceIds };
    }
    for (const rec of [...mine].reverse()) {
      const again = reevaluate(check, rec, store, bundleId);
      if (again === undefined) continue;
      return { ...base, outcome: again.outcome.passed ? 'pass' : 'fail', detail: again.outcome.detail, evidenceIds: rec.evidenceIds };
    }
    return { ...base, outcome: 'not-checked', detail: mine.length === 0 ? 'never checked: the agent did not reach it' : 'the recorded results could not be verified from their evidence', evidenceIds: [] };
  });
}

/**
 * The journey verdict: BLOCKED when setup failed; FAIL when a required check failed; INCONCLUSIVE
 * when a required check was never decided or the agent stopped early; PASS otherwise.
 */
export function journeyVerdict(checks: readonly CheckResult[], session: { finished: boolean; reason?: string }, blocked?: string): { verdict: Verdict; reasons: string[] } {
  if (blocked !== undefined) return { verdict: 'blocked', reasons: [blocked] };
  const required = checks.filter((c) => c.required);
  const failed = required.filter((c) => c.outcome === 'fail');
  if (failed.length > 0) return { verdict: 'fail', reasons: failed.map((c) => `required check ${c.id} failed: ${c.detail}`) };
  const undecided = required.filter((c) => c.outcome !== 'pass');
  const reasons = undecided.map((c) => `required check ${c.id} was ${c.outcome === 'pending' ? 'not reviewed' : 'never checked'}`);
  if (!session.finished) reasons.unshift(`the agent stopped early${session.reason === undefined ? '' : `: ${session.reason}`}`);
  if (reasons.length > 0) return { verdict: 'inconclusive', reasons };
  const optionalFailed = checks.filter((c) => !c.required && c.outcome === 'fail').map((c) => `optional check ${c.id} failed (does not change the verdict)`);
  return { verdict: 'pass', reasons: optionalFailed };
}

/** The verdict of a whole run: the worst journey, in the order blocked > fail > inconclusive > pass. */
export function runVerdict(verdicts: readonly Verdict[]): Verdict {
  for (const v of ['blocked', 'fail', 'inconclusive'] as const) if (verdicts.includes(v)) return v;
  return verdicts.length === 0 ? 'inconclusive' : 'pass';
}
