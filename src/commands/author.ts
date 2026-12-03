import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Document, isMap, isSeq } from 'yaml';
import { OneShotError, runOneShot } from '../agent/oneShot.js';
import type { Usage } from '../agent/usage.js';
import { zodProblems } from '../config/load.js';
import type { LoadedConfig } from '../config/schema.js';
import type { Exec } from '../exec.js';
import { JOURNEYS_DIR, journeyConfigProblems } from '../journey/load.js';
import { JOURNEY_ID, type Journey, checkKind, journeySchema } from '../journey/schema.js';
import { redact } from '../safety/redact.js';
import { JOURNEY_SCHEMA_FILE, schemaComment } from '../schemas.js';

/**
 * `diemon author "<what to test>"`: drafts journeys/<id>.yaml from a plain-English description.
 *
 * ONE `claude -p` call with no tools at all (no device, no files, no shell), whose JSON answer is
 * validated against the journey schema and this config; on an invalid answer it retries once with
 * the problems listed. The draft is written with `status: draft`, so `diemon run` skips it until a
 * person reviews it and names it with `--journey` or sets it to active. Nothing here leases a
 * simulator, installs an app or runs a check: authoring never touches a device.
 */

export class AuthorError extends Error {
  override readonly name = 'AuthorError';
}

export type AuthorOptions = {
  description: string;
  /** Called with what each model call cost (the CLI adds them up and keeps them in .diemon/costs.jsonl). */
  onUsage?: (usage: Usage) => void;
  config: Pick<LoadedConfig, 'root' | 'app' | 'agent' | 'logs' | 'signIn'>;
  id?: string;
  force?: boolean;
  exec?: Exec;
  claudeBin?: string;
  timeoutMs?: number;
};

export type AuthorResult = { file: string; journey: Journey; notes: string[]; attempts: number };

const MAX_DESCRIPTION = 4000;

/** A journey id from free text: "Sign in with a wrong password!" -> "sign-in-with-a-wrong-password". */
export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return JOURNEY_ID.test(slug) ? slug : 'drafted-journey';
}

/** The prompt of the one authoring call. */
export function authorPrompt(o: { description: string; config: AuthorOptions['config']; id?: string; problems?: string[] }): string {
  const logs = Object.keys(o.config.logs);
  return [
    'You draft ONE test journey for Diemon, an AI QA agent for iOS apps. You cannot see the app: write the journey from the description alone.',
    '',
    `The app: bundle id ${o.config.app.bundleId}.`,
    `What to test (from the user): ${o.description}`,
    '',
    'A journey has two halves. `intent` is numbered steps an AI agent follows in a simulator with these tools: snapshot, screenshot, press (tap), type, scroll, swipe, back, wait, check. `checks` are what must be true; CODE evaluates them, not the model.',
    '',
    'Rules for intent:',
    '- Number the steps, one screen per step. Use the exact on-screen labels in double quotes when the description gives them; otherwise use your best guess and say so in notes.',
    '- Say "Take a snapshot" before every check of an element, and "check <check-id>" at the moment each check should be evaluated. Name every check id in the intent.',
    '- End with "STOP."',
    '',
    'Rules for checks (each: id, required, description, expect):',
    '- Prefer element checks: {"element": {"label": "..."}, "state": "present"}. Matcher fields: text, label, labelPattern (a regex), identifier, role (Button, StaticText, Cell, ...), selected, enabled; at least one of text, label, labelPattern, identifier, role. state: present or absent.',
    logs.length === 0
      ? '- Do not write log checks: this project has no logs configured.'
      : `- Log checks are allowed with source one of: ${logs.join(', ')}. Shape: {"log": {"source": "${logs[0]}", "pattern": "a regex", "minCount": 1}}.`,
    '- Judged checks ({"judged": {"question": "a yes/no question about the screenshot"}}) only for what code cannot see, such as layout or formatting; make them required: false.',
    '- Never write command checks (they run shell scripts on the host; a person adds those by hand).',
    '- At least one check must be required: true. Check ids are lowercase letters, digits and "-", unique.',
    '- A check must be able to FAIL when the feature is broken: check the outcome, not that a button exists before tapping it.',
    '',
    `start: "fresh"${o.config.signIn === undefined ? ' (this project has no signIn macro, so never "signed-in")' : ', or "signed-in" when the test needs a signed-in user (a sign-in macro runs first)'}.`,
    o.id === undefined ? 'id: lowercase letters, digits and "-", short, describing the flow.' : `id: "${o.id}".`,
    '',
    ...(o.problems === undefined || o.problems.length === 0 ? [] : ['Your previous answer was rejected. Fix these problems:', ...o.problems.map((p) => `- ${p}`), '']),
    'Answer with ONE JSON object and nothing else:',
    '{"journey": {"id": "...", "title": "one line", "start": "fresh", "tags": ["..."], "intent": "1. ...\\n2. ...\\n3. ... STOP.", "checks": [{"id": "...", "required": true, "description": "On which screen, what must be true.", "expect": {"element": {"label": "..."}, "state": "present"}}]}, "notes": ["labels or assumptions a person should confirm"]}',
  ].join('\n');
}

/** Validates one drafted journey object: status forced (draft by default), id fixed or repaired, schema, config and drafting rules. */
export function validateJourneyDraft(raw: unknown, o: { config: Pick<LoadedConfig, 'logs' | 'signIn'>; id?: string; fallbackId: string; status?: Journey['status'] }): { journey: Journey } | { problems: string[] } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { problems: ['the journey is not an object'] };
  const candidate: Record<string, unknown> = { ...(raw as Record<string, unknown>), status: o.status ?? 'draft' };
  if (o.id !== undefined) candidate.id = o.id;
  else if (typeof candidate.id !== 'string' || !JOURNEY_ID.test(candidate.id)) candidate.id = typeof candidate.id === 'string' ? slugify(candidate.id) : o.fallbackId;
  const parsed = journeySchema.safeParse(candidate);
  if (!parsed.success) return { problems: zodProblems(parsed.error, 12).split('; ').map((p) => `${String(candidate.id)}: ${p}`) };
  const journey = parsed.data;
  const problems = journeyConfigProblems(journey, o.config);
  for (const check of journey.checks) {
    if (checkKind(check) === 'command') problems.push(`${journey.id}: check ${check.id}: command checks are not drafted (remove it)`);
    if (!new RegExp(`(^|[^a-z0-9-])${check.id}($|[^a-z0-9-])`).test(journey.intent)) problems.push(`${journey.id}: check ${check.id} is never named in the intent (say "check ${check.id}" at the step where it is true)`);
  }
  if (!/\bSTOP\b/.test(journey.intent)) problems.push(`${journey.id}: the intent must end with "STOP."`);
  return problems.length > 0 ? { problems } : { journey };
}

/** Review notes from a model answer: strings, one line each, redacted, at most ten. */
export function notesOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((n): n is string => typeof n === 'string' && n.trim() !== '').map((n) => oneLine(n, 200)).slice(0, 10) : [];
}

/** Validates the author answer: the journey (with status forced to draft and the id fixed) and its notes, or the problems. */
export function validateDraft(answer: Record<string, unknown>, o: { config: AuthorOptions['config']; id?: string; fallbackId: string }): { journey: Journey; notes: string[] } | { problems: string[] } {
  if (typeof answer.journey !== 'object' || answer.journey === null || Array.isArray(answer.journey)) return { problems: ['the answer has no "journey" object'] };
  const r = validateJourneyDraft(answer.journey, o);
  return 'problems' in r ? r : { journey: r.journey, notes: notesOf(answer.notes) };
}

export const oneLine = (text: string, max: number): string => {
  const t = redact(text).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
};

/** The YAML of a drafted journey: schema line, provenance and review notes as comments, house style (flow-style expect). */
export function renderDraft(journey: Journey, o: { description: string; notes: string[]; header?: string[] }): string {
  const ordered = {
    id: journey.id,
    title: journey.title,
    status: journey.status,
    start: journey.start,
    tags: journey.tags,
    intent: journey.intent,
    checks: journey.checks.map((c) => ({ id: c.id, required: c.required, description: c.description, expect: c.expect })),
  };
  const doc = new Document(ordered);
  const tags = doc.get('tags', true);
  if (isSeq(tags)) tags.flow = true;
  const checks = doc.get('checks', true);
  if (isSeq(checks)) {
    for (const item of checks.items) {
      if (!isMap(item)) continue;
      const expect = item.get('expect', true);
      if (isMap(expect)) expect.flow = true;
    }
  }
  const header = [
    schemaComment(JOURNEY_SCHEMA_FILE),
    ...(o.header ?? [
      `# Drafted by \`diemon author\` from: ${oneLine(o.description, 300)}`,
      `# Review the steps, labels and checks, try it with \`diemon run --journey ${journey.id}\`, then set status: active.`,
    ]),
    ...o.notes.map((n) => `# Review: ${n}`),
  ];
  return `${header.join('\n')}\n${doc.toString({ lineWidth: 0 })}`;
}

/** Drafts and writes journeys/<id>.yaml. At most two `claude -p` calls (one retry on an invalid answer); never a device. */
export async function authorJourney(o: AuthorOptions): Promise<AuthorResult> {
  const description = o.description.trim();
  if (description === '') throw new AuthorError('usage: diemon author "<what to test, in plain English>" [--id <id>]');
  if (description.length > MAX_DESCRIPTION) throw new AuthorError(`the description is too long (${description.length} characters; at most ${MAX_DESCRIPTION})`);
  if (o.id !== undefined && !JOURNEY_ID.test(o.id)) throw new AuthorError('a journey id is lowercase letters, digits and "-" (like checkout-guest)');
  const dir = join(o.config.root, JOURNEYS_DIR);
  const target = (id: string): string => join(dir, `${id}.yaml`);
  const refuse = (id: string): void => {
    if (existsSync(target(id)) && o.force !== true) throw new AuthorError(`${relative(o.config.root, target(id))} already exists (use --force to overwrite, or --id to pick another id)`);
  };
  if (o.id !== undefined) refuse(o.id);

  const fallbackId = o.id ?? slugify(description);
  let problems: string[] | undefined;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let answer: Record<string, unknown>;
    try {
      answer = await runOneShot({
        prompt: authorPrompt({ description, config: o.config, ...(o.id === undefined ? {} : { id: o.id }), ...(problems === undefined ? {} : { problems }) }),
        cwd: o.config.root,
        model: o.config.agent.model,
        timeoutMs: o.timeoutMs ?? 180_000,
        ...(o.exec === undefined ? {} : { exec: o.exec }),
        ...(o.claudeBin === undefined ? {} : { claudeBin: o.claudeBin }),
        ...(o.onUsage === undefined ? {} : { onUsage: o.onUsage }),
      });
    } catch (error) {
      if (error instanceof OneShotError && error.kind === 'invalid_output' && attempt === 1) {
        problems = ['the answer was not one JSON object'];
        continue;
      }
      throw error;
    }
    const result = validateDraft(answer, { config: o.config, fallbackId, ...(o.id === undefined ? {} : { id: o.id }) });
    if ('problems' in result) {
      problems = result.problems;
      continue;
    }
    refuse(result.journey.id);
    mkdirSync(dir, { recursive: true });
    const file = target(result.journey.id);
    writeFileSync(file, renderDraft(result.journey, { description, notes: result.notes }));
    return { file, journey: result.journey, notes: result.notes, attempts: attempt };
  }
  throw new AuthorError(`the model's draft was invalid twice, so nothing was written: ${(problems ?? []).slice(0, 6).join('; ')}. Try a more specific description, or \`diemon new <id>\` to write it by hand.`);
}
