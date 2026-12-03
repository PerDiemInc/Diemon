import { visibleTexts } from '../checks/element.js';
import { expandVariables } from '../config/load.js';
import type { SignInStep } from '../config/schema.js';
import { registerSecret } from '../safety/redact.js';
import { matchesNeverPress } from '../safety/neverPress.js';
import { parseSnapshot } from './snapshot.js';
import type { DeviceLike } from './types.js';

export class SignInError extends Error {
  override readonly name = 'SignInError';
}

const quote = (s: string): string => JSON.stringify(s);

/** The selectors tried for a step's element, in order. */
export function selectorsFor(name: string): string[] {
  return [`label=${quote(name)}`, `text=${quote(name)}`, `id=${quote(name)}`];
}

/**
 * The `signIn` macro: fixed steps run by Diemon (no model involved) before a `start: signed-in`
 * journey. `${VAR}` values come from the environment or the `.env` next to the config; they are
 * registered as secrets, so they never appear in a log or report. A step that fails stops the
 * macro and the journey is BLOCKED.
 */
export async function runSignIn(
  device: DeviceLike,
  steps: readonly SignInStep[],
  opts: { vars: Record<string, string>; neverPress: readonly string[]; sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<{ steps: number }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Date.now());
  const expand = (s: string): string => {
    const value = expandVariables(s, opts.vars);
    if (value !== s) registerSecret(value);
    return value;
  };

  const tryEach = async (name: string, fn: (selector: string) => Promise<unknown>, what: string): Promise<void> => {
    const errors: string[] = [];
    for (const selector of selectorsFor(name)) {
      try {
        await fn(selector);
        return;
      } catch (error) {
        errors.push(error instanceof Error ? error.message.split('\n')[0] ?? '' : String(error));
      }
    }
    throw new SignInError(`${what}: no element ${quote(name)} could be used (${errors.at(-1) ?? 'unknown error'})`);
  };

  for (const [i, step] of steps.entries()) {
    const n = i + 1;
    try {
      if ('tap' in step) {
        const name = expand(step.tap);
        const hit = matchesNeverPress(name, opts.neverPress);
        if (hit !== undefined) throw new SignInError(`"${name}" starts with "${hit}", which is on the neverPress list`);
        await tryEach(name, (s) => device.press(s), `tap`);
      } else if ('type' in step) {
        const text = expand(step.type);
        const into = expand(step.into);
        await tryEach(into, (s) => device.fill(s, text), `type into`);
      } else {
        const name = expand(step.waitFor);
        const deadline = now() + (step.timeoutSeconds ?? 30) * 1000;
        for (;;) {
          const snap = await device.snapshot({ full: true });
          let seen = false;
          try {
            // the snapshot text is the agent-facing one; parse the stored evidence through the text renderer's source instead
            seen = snapshotHas(snap.text, name);
          } catch {
            seen = false;
          }
          if (seen) break;
          if (now() >= deadline) throw new SignInError(`waitFor: ${quote(name)} did not appear within ${step.timeoutSeconds ?? 30} s`);
          await sleep(1000);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SignInError(`sign-in step ${n} failed: ${message}`);
    }
  }
  return { steps: steps.length };
}

/** Whether a rendered snapshot (`[kind] "label"` lines) or snapshot JSON shows `name` as visible text. */
export function snapshotHas(text: string, name: string): boolean {
  if (text.trimStart().startsWith('{')) {
    return parseSnapshot(text).nodes.some((node) => visibleTexts(node).includes(name));
  }
  return text.split('\n').some((line) => line.includes(`"${name}"`) || line.includes(`value="${name}"`));
}
