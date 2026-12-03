import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Usage } from '../agent/usage.js';
import { type Journey, checkKind } from '../journey/schema.js';
import { parseAlternative } from './selector.js';

/**
 * A replay script: `.diemon/replays/<journey id>.json`, compiled from a clean PASS (src/replay/compile.ts) and
 * replayed through the same toolkit with no model (src/replay/driver.ts).
 *
 * What the format guarantees, whoever wrote the file:
 *   - elements are selector alternatives the replay can verify on the screen, never a ref (`@e8`) or a point;
 *   - typed text is never stored: a `type` step names a span of the journey's own intent (or clears the field);
 *   - the script checks something: at least one `check` step.
 * A script belongs to the journey as it was compiled: any edit of its intent, start or checks makes it stale.
 */

export const REPLAY_FORMAT = 'diemon-replay-v1';
export const REPLAY_DIR = join('.diemon', 'replays');

export const replayPath = (root: string, journeyId: string): string => join(root, REPLAY_DIR, `${journeyId}.json`);

const target = z
  .array(
    z
      .string()
      .min(1)
      .max(500)
      .refine((a) => parseAlternative(a) !== undefined, { message: 'a target is key="value" selectors (id, label, role, text), never a ref or a point' }),
  )
  .min(1)
  .max(6);
const direction = z.enum(['up', 'down', 'left', 'right']);

export const replayStepSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('press'), target }),
  z.strictObject({ tool: z.literal('type'), target, intentSpan: z.strictObject({ start: z.number().int().min(0), length: z.number().int().min(0).max(2000) }) }),
  z.strictObject({ tool: z.literal('scroll'), direction }),
  z.strictObject({ tool: z.literal('swipe'), direction }),
  z.strictObject({ tool: z.literal('back') }),
  z.strictObject({ tool: z.literal('wait'), seconds: z.number().int().min(1).max(30) }),
  z.strictObject({ tool: z.literal('relaunch_app') }),
  z.strictObject({ tool: z.literal('open_deep_link'), url: z.string().min(1).max(2000) }),
  z.strictObject({ tool: z.literal('check'), id: z.string().min(1).max(100) }),
]);
export type ReplayStep = z.infer<typeof replayStepSchema>;

const usageSchema = z.strictObject({
  costUsd: z.number().min(0),
  inputTokens: z.number().min(0),
  outputTokens: z.number().min(0),
  cacheCreationTokens: z.number().min(0),
  cacheReadTokens: z.number().min(0),
  turns: z.number().min(0),
  calls: z.number().min(0),
});

export const replayScriptSchema = z
  .strictObject({
    format: z.literal(REPLAY_FORMAT),
    journeyId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
    /** `journeyDigest` of the journey it was compiled for. */
    journeyDigest: z.string().regex(/^[0-9a-f]{64}$/),
    source: z.strictObject({ runId: z.string().min(1).max(120), mode: z.enum(['live', 'replay+fallback']), compiledAt: z.string().max(40) }),
    /** The last fully live pass this journey's scripts descend from: what a replay is compared with. */
    baseline: z.strictObject({ runId: z.string().min(1).max(120), durationMs: z.number().min(0), usage: usageSchema }).optional(),
    steps: z.array(replayStepSchema).min(1).max(400),
  })
  .refine((s) => s.steps.some((step) => step.tool === 'check'), { message: 'a script without a check proves nothing', path: ['steps'] });
export type ReplayScript = z.infer<typeof replayScriptSchema>;
export type Baseline = { runId: string; durationMs: number; usage: Usage };

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** What a script depends on: the journey's id, intent (the path, and the spans typed text is read from), start and checks. */
export function journeyDigest(journey: Pick<Journey, 'id' | 'intent' | 'start' | 'checks'>): string {
  return createHash('sha256').update(canonical({ id: journey.id, intent: journey.intent, start: journey.start, checks: journey.checks })).digest('hex');
}

export type ScriptProblem = { kind: 'missing' | 'invalid' | 'stale'; reason: string };

/** Why `script` cannot replay `journey`, or undefined when it can. Pure. */
export function checkScript(script: ReplayScript, journey: Journey): ScriptProblem | undefined {
  if (script.journeyId !== journey.id) return { kind: 'invalid', reason: `the script is for ${script.journeyId}` };
  if (script.journeyDigest !== journeyDigest(journey)) return { kind: 'stale', reason: 'the journey changed since its script was recorded (intent, start or checks)' };
  const byId = new Map(journey.checks.map((c) => [c.id, c]));
  for (const [i, step] of script.steps.entries()) {
    if (step.tool === 'check') {
      const c = byId.get(step.id);
      if (c === undefined) return { kind: 'invalid', reason: `step ${i + 1} checks ${step.id}, which the journey does not have` };
      if (checkKind(c) === 'command') return { kind: 'invalid', reason: `step ${i + 1} checks the command check ${step.id}, which only Diemon runs` };
    }
    if (step.tool === 'type' && step.intentSpan.start + step.intentSpan.length > journey.intent.length) return { kind: 'invalid', reason: `step ${i + 1} types a span outside the intent` };
  }
  return undefined;
}

/** Reads and checks the script of `journey`. Never throws. */
export function loadScript(root: string, journey: Journey): { ok: true; script: ReplayScript } | { ok: false; problem: ScriptProblem } {
  let text: string;
  try {
    text = readFileSync(replayPath(root, journey.id), 'utf8');
  } catch {
    return { ok: false, problem: { kind: 'missing', reason: 'no replay script yet (one is recorded from the next clean live pass)' } };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, problem: { kind: 'invalid', reason: 'the replay script is not valid JSON' } };
  }
  const parsed = replayScriptSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return { ok: false, problem: { kind: 'invalid', reason: `the replay script is invalid: ${first === undefined ? 'unknown problem' : `${first.path.join('.') || '(root)'}: ${first.message}`}`.slice(0, 300) } };
  }
  const problem = checkScript(parsed.data, journey);
  return problem === undefined ? { ok: true, script: parsed.data } : { ok: false, problem };
}

/** The previous script's baseline, whatever state the script is in (for carrying it to the next one). */
export function previousBaseline(root: string, journeyId: string): Baseline | undefined {
  try {
    const raw = JSON.parse(readFileSync(replayPath(root, journeyId), 'utf8')) as { baseline?: unknown };
    const b = z.strictObject({ runId: z.string(), durationMs: z.number(), usage: usageSchema }).safeParse(raw.baseline);
    return b.success ? b.data : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the script atomically. */
export function saveScript(root: string, script: ReplayScript): string {
  const checked = replayScriptSchema.parse(script);
  const file = replayPath(root, script.journeyId);
  mkdirSync(join(root, REPLAY_DIR), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(checked, null, 2)}\n`);
  renameSync(tmp, file);
  return file;
}

/** A step in words, for logs and the fallback prompt: words of the format and the element's selector, never typed text. */
export function describeStep(step: ReplayStep): string {
  switch (step.tool) {
    case 'press':
      return `press ${step.target[0]}`;
    case 'type':
      return step.intentSpan.length === 0 ? `clear ${step.target[0]}` : `type ${step.intentSpan.length} characters from the intent into ${step.target[0]}`;
    case 'scroll':
    case 'swipe':
      return `${step.tool} ${step.direction}`;
    case 'wait':
      return `wait ${step.seconds} s`;
    case 'open_deep_link':
      return 'open a deep link';
    case 'check':
      return `check ${step.id}`;
    default:
      return step.tool;
  }
}
