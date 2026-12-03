import { z } from 'zod';
import { compileLogPattern, compileTextPattern } from '../checks/pattern.js';

export const JOURNEY_ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
export const CHECK_ID = /^[a-z0-9][a-z0-9-]{0,79}$/;

const nonBlank = z.string().trim().min(1);

export const elementMatchSchema = z
  .strictObject({
    /** Visible text: equals the node's label, value or identifier (not the value of a field the agent typed into). */
    text: nonBlank.optional(),
    /** Equals the node's accessibility label. */
    label: nonBlank.optional(),
    /** A regular expression searched in the node's accessibility label (anchor it with ^ and $ for the whole label). */
    labelPattern: z
      .string()
      .min(1)
      .superRefine((p, ctx) => {
        const c = compileTextPattern(p);
        if (!c.ok) ctx.addIssue({ code: 'custom', message: c.problem });
      })
      .optional(),
    /** Equals the node's accessibility identifier. */
    identifier: nonBlank.optional(),
    /** The element type (Button, StaticText, Cell, ...), its lower-case kind (button, text) or its UIKit class, ignoring case. */
    role: nonBlank.optional(),
    selected: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .refine((m) => m.text !== undefined || m.label !== undefined || m.labelPattern !== undefined || m.identifier !== undefined || m.role !== undefined, {
    message: 'an element matcher needs at least one of text, label, labelPattern, identifier, role',
  });
export type ElementMatch = z.infer<typeof elementMatchSchema>;

export const elementExpectSchema = z
  .strictObject({
    element: elementMatchSchema,
    state: z.enum(['present', 'absent']).default('present'),
  })
  .describe('Something is (present) or is not (absent) on screen, evaluated by code against the UI snapshot the agent took when it called check.');
export const logExpectSchema = z.strictObject({
  log: z
    .strictObject({
      source: nonBlank,
      pattern: z.string().superRefine((p, ctx) => {
        const c = compileLogPattern(p);
        if (!c.ok) ctx.addIssue({ code: 'custom', message: c.problem });
      }),
      minCount: z.number().int().min(1).max(10_000).default(1),
      maxCount: z.number().int().min(0).max(10_000).optional(),
    })
    .refine((l) => l.maxCount === undefined || l.maxCount >= l.minCount, { message: 'maxCount must be at least minCount' }),
}).describe('A regex over a log file named under logs: in the config; only lines written during this journey count.');
export const commandExpectSchema = z.strictObject({
  command: z.strictObject({
    run: nonBlank,
    timeoutSeconds: z.number().int().min(1).max(3600).default(30),
  }),
}).describe('A shell command Diemon runs on the host after the session (never the agent); exit 0 passes.');
export const judgedExpectSchema = z.strictObject({
  judged: z.strictObject({ question: nonBlank.max(1000) }),
}).describe('A separate model call answers a yes/no question about the screenshot; marked "judged" in the report.');

export const expectSchema = z.union([elementExpectSchema, logExpectSchema, commandExpectSchema, judgedExpectSchema]);
export type Expect = z.infer<typeof expectSchema>;

export const checkSchema = z.strictObject({
  id: z.string().regex(CHECK_ID, { message: 'must be lowercase letters, digits and "-"' }),
  required: z.boolean().default(true).describe('A required check decides the verdict; an optional one is only reported.'),
  description: nonBlank.max(1000).describe('What the check proves and on which screen, in one sentence.'),
  expect: expectSchema.describe('What must be true: element, log, command or judged.'),
});
export type Check = z.infer<typeof checkSchema>;

export type CheckKind = 'element' | 'log' | 'command' | 'judged';

export function checkKind(check: Pick<Check, 'expect'>): CheckKind {
  const e = check.expect;
  if ('element' in e) return 'element';
  if ('log' in e) return 'log';
  if ('command' in e) return 'command';
  return 'judged';
}

export const journeySchema = z
  .strictObject({
    id: z.string().regex(JOURNEY_ID, { message: 'must be lowercase letters, digits and "-"' }).describe('Matches the file name (<id>.yaml); used by diemon run --journey.'),
    title: nonBlank.max(200).describe('One line, shown in reports and diemon list.'),
    status: z.enum(['draft', 'active', 'quarantined']).default('active').describe('diemon run runs active journeys; draft and quarantined ones only when named with --journey.'),
    start: z.enum(['fresh', 'signed-in']).default('fresh').describe('signed-in replays the signIn macro from the config first, without a model.'),
    tags: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/)).max(20).default([]).describe('Select journeys with diemon run --tag <tag>.'),
    intent: nonBlank.max(6000).describe('Numbered steps the agent follows, in plain language. Name the checks to call ("check about-name") and end with STOP.'),
    checks: z.array(checkSchema).min(1).max(40).describe('What must be true. Code evaluates them; the model never grades its own work.'),
  })
  .superRefine((j, ctx) => {
    const seen = new Set<string>();
    j.checks.forEach((c, i) => {
      if (seen.has(c.id)) ctx.addIssue({ code: 'custom', path: ['checks', i, 'id'], message: `duplicate check id ${c.id}` });
      seen.add(c.id);
    });
    if (!j.checks.some((c) => c.required)) ctx.addIssue({ code: 'custom', path: ['checks'], message: 'at least one check must be required: a journey with none can never pass' });
  });

export type Journey = z.infer<typeof journeySchema>;
