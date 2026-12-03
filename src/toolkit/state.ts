import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { redactDeep } from '../safety/redact.js';

/** What the toolkit process leaves for the orchestrator after the session (no verdict anywhere in it). */
export const TOOLKIT_STATE_FILE = 'toolkit-state.json';

export const recordedCheckSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(['element', 'log', 'command', 'judged']),
  evidenceIds: z.array(z.string()),
  /** What the toolkit's evaluation found; `null` for a judged check (decided by the review). The orchestrator evaluates again. */
  passed: z.boolean().nullable(),
  detail: z.string(),
  at: z.string(),
});
export type RecordedCheck = z.infer<typeof recordedCheckSchema>;

export const findingSchema = z.strictObject({ title: z.string(), detail: z.string(), evidenceIds: z.array(z.string()) });
export type Finding = z.infer<typeof findingSchema>;

export const uxNoteSchema = z.strictObject({ screen: z.string(), observation: z.string(), sentiment: z.enum(['problem', 'good']), evidenceIds: z.array(z.string()) });
export type UxNote = z.infer<typeof uxNoteSchema>;

export const autoScreenshotSchema = z.strictObject({ evidenceId: z.string(), checkId: z.string().optional(), reason: z.string() });

/**
 * A device action or check the agent made, as a replay script can hold it (src/replay/compile.ts): elements by
 * selector alternatives (never a ref), typed text only as a span of the journey's own intent (never the text).
 * `storable: false` (with `why`) marks a step a script cannot hold; such a path is not compiled.
 */
export const recordedActionSchema = z.strictObject({
  tool: z.enum(['press', 'type', 'scroll', 'swipe', 'back', 'wait', 'relaunch_app', 'open_deep_link', 'check']),
  storable: z.boolean(),
  why: z.string().optional(),
  target: z.array(z.string()).optional(),
  /** `type`: the typed text is `intent.slice(start, start + length)`; length 0 clears the field. */
  intentSpan: z.strictObject({ start: z.number().int().min(0), length: z.number().int().min(0) }).optional(),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  seconds: z.number().int().optional(),
  url: z.string().optional(),
  checkId: z.string().optional(),
});
export type RecordedAction = z.infer<typeof recordedActionSchema>;

export const toolkitStateSchema = z.strictObject({
  version: z.literal(1),
  journeyId: z.string(),
  callCount: z.number().int().min(0),
  finished: z.strictObject({ summary: z.string() }).nullable(),
  checks: z.array(recordedCheckSchema),
  findings: z.array(findingSchema),
  uxNotes: z.array(uxNoteSchema),
  refusals: z.array(z.strictObject({ call: z.number().int(), tool: z.string(), reason: z.string() })),
  screenshots: z.array(autoScreenshotSchema),
  /** The served device actions and checks, in order (for replay scripts). */
  actions: z.array(recordedActionSchema).optional(),
  /** Calls that failed with a device error (not a refusal). */
  errors: z.number().int().min(0).optional(),
});
export type ToolkitState = z.infer<typeof toolkitStateSchema>;

export function emptyState(journeyId: string): ToolkitState {
  return { version: 1, journeyId, callCount: 0, finished: null, checks: [], findings: [], uxNotes: [], refusals: [], screenshots: [], actions: [], errors: 0 };
}

/** Written atomically (temporary file, then rename), redacted. */
export function writeToolkitState(dir: string, state: ToolkitState): void {
  const file = join(dir, TOOLKIT_STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(redactDeep(state), null, 2)}\n`);
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** The state the toolkit left, validated; null when it never wrote one (no tool was called). */
export function readToolkitState(dir: string): ToolkitState | null {
  let text: string;
  try {
    text = readFileSync(join(dir, TOOLKIT_STATE_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const parsed = toolkitStateSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${TOOLKIT_STATE_FILE} is invalid: ${parsed.error.issues[0]?.message ?? 'unknown problem'}`);
  return parsed.data;
}
