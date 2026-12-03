import type { Journey } from '../journey/schema.js';
import type { Toolkit } from '../toolkit/tools.js';
import { type ReplayScript, type ReplayStep, describeStep } from './script.js';
import { resolveTarget } from './selector.js';

/**
 * Replays a script through the toolkit, with no model: the same tools, guards and evidence as a live session.
 *
 *   press / type    take snapshots until exactly one element matches the target (up to `targetWaitMs`), then act
 *                   on that element's ref; typed text is read from the journey's intent
 *   check           `preview` first (nothing recorded) until the recorded moment is reached (3 tries, 2 s and 4 s
 *                   apart), then the real `check`, which records the result from the toolkit's own evidence
 *   anything else   as recorded
 *
 * The replay stops at the FIRST step it cannot do as recorded (target missing or ambiguous, a refusal or device
 * error, a check that does not match): that step is "stale", and the caller hands over to the agent from there.
 * A check that does not match is never recorded as a failure by the replay: only the agent (or the toolkit's
 * evidence for a check it records) can fail a journey. When every step is done it calls `finish`.
 */
export type StaleStep = { index: number; step: ReplayStep; reason: string };
export type ReplayOutcome = { completed: boolean; done: number; total: number; stale?: StaleStep; durationMs: number };

export type ReplayOptions = {
  toolkit: Toolkit;
  script: ReplayScript;
  journey: Journey;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** How long to look for a target before the step is stale. Default 10 s. */
  targetWaitMs?: number;
  /** Delays between check previews. Default [2000, 4000]. */
  checkRetryMs?: readonly number[];
  log?: (line: string) => void;
};

const POLL_MS = 1000;

export async function replayScript(o: ReplayOptions): Promise<ReplayOutcome> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? (() => Date.now());
  const t0 = now();
  const targetWaitMs = o.targetWaitMs ?? 10_000;
  const retries = o.checkRetryMs ?? [2000, 4000];
  const { toolkit, script } = o;
  const total = script.steps.length;

  const stop = (index: number, reason: string): ReplayOutcome => {
    const step = script.steps[index] as ReplayStep;
    o.log?.(`  replay stopped at step ${index + 1} of ${total} (${describeStep(step)}): ${reason}`);
    return { completed: false, done: index, total, stale: { index, step, reason }, durationMs: now() - t0 };
  };

  /** Snapshots until the target names exactly one element; its ref, or why not. */
  const find = async (target: readonly string[]): Promise<{ ref: string } | { reason: string }> => {
    const deadline = now() + targetWaitMs;
    let last = 'not-found';
    for (;;) {
      const snap = await toolkit.call('snapshot', {});
      if (snap.isError === true) return { reason: `snapshot failed: ${snap.text.slice(0, 200)}` };
      const hit = resolveTarget(target, toolkit.latestNodes());
      if (hit.ok) return { ref: `@${hit.node.ref}` };
      last = hit.reason;
      if (now() >= deadline) return { reason: last === 'ambiguous' ? 'the target matches more than one element' : 'the target is not on the screen' };
      await sleep(POLL_MS);
    }
  };

  for (const [i, step] of script.steps.entries()) {
    if (step.tool === 'press' || step.tool === 'type') {
      const found = await find(step.target);
      if ('reason' in found) return stop(i, found.reason);
      const r =
        step.tool === 'press'
          ? await toolkit.call('press', { target: found.ref })
          : await toolkit.call('type', { target: found.ref, text: o.journey.intent.slice(step.intentSpan.start, step.intentSpan.start + step.intentSpan.length) });
      if (r.isError === true) return stop(i, `the toolkit said: ${r.text.slice(0, 200)}`);
      continue;
    }
    if (step.tool === 'check') {
      let preview = await toolkit.preview(step.id);
      for (const ms of retries) {
        if (preview.passed) break;
        await sleep(ms);
        preview = await toolkit.preview(step.id);
      }
      if (!preview.passed) return stop(i, `check ${step.id} does not match the recording yet: ${preview.detail.slice(0, 200)}`);
      const r = await toolkit.call('check', { id: step.id });
      if (r.isError === true) return stop(i, `the toolkit said: ${r.text.slice(0, 200)}`);
      const rec = [...toolkit.state().checks].reverse().find((c) => c.id === step.id);
      if (rec !== undefined && rec.passed === false) return stop(i, `check ${step.id} was recorded as failing (the screen changed between the preview and the check)`);
      continue;
    }
    const args =
      step.tool === 'scroll' || step.tool === 'swipe' ? { direction: step.direction } : step.tool === 'wait' ? { seconds: step.seconds } : step.tool === 'open_deep_link' ? { url: step.url } : {};
    const r = await toolkit.call(step.tool, args);
    if (r.isError === true) return stop(i, `the toolkit said: ${r.text.slice(0, 200)}`);
  }
  const fin = await toolkit.call('finish', { summary: `Replayed the recorded path (${total} steps) with no model.` });
  if (fin.isError === true) return stop(total - 1, `finish was refused: ${fin.text.slice(0, 200)}`);
  return { completed: true, done: total, total, durationMs: now() - t0 };
}
