import type { Script } from 'node:vm';

/** How long one pattern scan may run before it is stopped, in milliseconds. */
export const SCAN_TIMEOUT_MS = 1000;

export type ScanResult<T> = { ok: true; value: T } | { ok: false; problem: string };

/**
 * Runs a compiled script in a throwaway vm context under `SCAN_TIMEOUT_MS`. V8 interrupts a regular
 * expression in the middle of a match when the vm watchdog fires, so a pattern that would take
 * exponential time is stopped instead of hanging the run. `context` goes in as DATA (patterns and
 * texts); nothing here evaluates user text as code.
 */
export function runScan<T>(script: Script, context: Record<string, unknown>): ScanResult<T> {
  try {
    return { ok: true, value: script.runInNewContext(context, { timeout: SCAN_TIMEOUT_MS }) as T };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      return { ok: false, problem: `the pattern scan was stopped after ${SCAN_TIMEOUT_MS} ms; simplify the pattern` };
    }
    return { ok: false, problem: `the pattern scan failed: ${(e instanceof Error ? e.message : String(e)).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 120)}` };
  }
}
