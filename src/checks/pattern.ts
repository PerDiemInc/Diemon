import { Script } from 'node:vm';
import { runScan } from './scan.js';

/**
 * Regular expressions written in journey files. They run on a backtracking engine, so shapes that
 * can take exponential time (`(a+)+`, `(a|aa)+`) are refused when the journey is loaded, and every
 * scan also runs under a hard time limit (`runScan`).
 */

export const MAX_LOG_PATTERN_LENGTH = 500;
export const MAX_TEXT_PATTERN_LENGTH = 200;
/** Log patterns: global (to count matches) and multiline (`^`/`$` anchor at log lines). */
export const LOG_PATTERN_FLAGS = 'gm';

export type Compiled = { ok: true; regex: RegExp } | { ok: false; problem: string };

function compile(pattern: string, flags: string, max: number, strict: boolean): Compiled {
  if (pattern.length === 0) return { ok: false, problem: 'pattern is empty' };
  if (pattern.length > max) return { ok: false, problem: `pattern is ${pattern.length} characters; the limit is ${max}` };
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, flags);
  } catch (e) {
    const reason = (e instanceof Error ? e.message : String(e)).split(': ').at(-1) ?? 'syntax error';
    return { ok: false, problem: `invalid regular expression: ${reason}` };
  }
  const nested = nestedQuantifierProblem(pattern, strict);
  if (nested !== undefined) return { ok: false, problem: nested };
  return { ok: true, regex };
}

/** A `log` check's pattern (flags `gm`). */
export function compileLogPattern(pattern: string): Compiled {
  return compile(pattern, LOG_PATTERN_FLAGS, MAX_LOG_PATTERN_LENGTH, false);
}

const MATCHES_EMPTY = new Script('new RegExp(pattern).test("")');

/**
 * An element matcher's `labelPattern`: no flags (case-sensitive, `^`/`$` anchor the whole label), a
 * search (anchor it to mean the whole label), and it may not match empty text (it would match every node).
 */
export function compileTextPattern(pattern: string): Compiled {
  const c = compile(pattern, '', MAX_TEXT_PATTERN_LENGTH, true);
  if (!c.ok) return c;
  const probe = runScan<boolean>(MATCHES_EMPTY, { pattern });
  if (!probe.ok) return { ok: false, problem: probe.problem };
  if (probe.value) return { ok: false, problem: 'pattern matches empty text, so it would match every element; require at least one character' };
  return c;
}

type Group = { repeats: boolean; alternates: boolean; optional: boolean };
const BRACE_QUANTIFIER = /\{(\d+)(,\d*)?\}/y;

function quantifierAt(pattern: string, i: number): { end: number; repeats: boolean; zero: boolean; exact?: number } | undefined {
  const c = pattern[i];
  let end: number;
  let repeats: boolean;
  let zero = c === '*' || c === '?';
  let exact: number | undefined;
  if (c === '*' || c === '+') {
    end = i + 1;
    repeats = true;
  } else if (c === '?') {
    end = i + 1;
    repeats = false;
  } else if (c === '{') {
    BRACE_QUANTIFIER.lastIndex = i;
    const m = BRACE_QUANTIFIER.exec(pattern);
    if (m === null) return undefined;
    end = i + m[0].length;
    repeats = m[2] !== undefined;
    if (m[2] === undefined) exact = Number(m[1]);
    zero = Number(m[1]) === 0;
  } else {
    return undefined;
  }
  if (pattern[end] === '?') end += 1;
  return exact === undefined ? { end, repeats, zero } : { end, repeats, zero, exact };
}

function endOfClass(pattern: string, start: number): number {
  let i = start + 1;
  if (pattern[i] === '^') i += 1;
  while (i < pattern.length) {
    if (pattern[i] === '\\') i += 2;
    else if (pattern[i] === ']') return i + 1;
    else i += 1;
  }
  return pattern.length;
}

/** Why a (compiling) pattern has a group that can blow up, or undefined. A heuristic: it refuses some safe shapes too. */
export function nestedQuantifierProblem(pattern: string, strict = false): string | undefined {
  const stack: Group[] = [];
  let closed: Group | undefined;
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    const justClosed = closed;
    closed = undefined;
    if (c === '\\') {
      i += 2;
    } else if (c === '[') {
      i = endOfClass(pattern, i);
    } else if (c === '(') {
      stack.push({ repeats: false, alternates: false, optional: false });
      i += pattern[i + 1] === '?' ? 2 : 1;
    } else if (c === ')') {
      const group = stack.pop();
      if (group !== undefined) {
        const parent = stack.at(-1);
        if (parent !== undefined) {
          if (group.repeats) parent.repeats = true;
          if (group.optional) parent.optional = true;
        }
        closed = group;
      }
      i += 1;
    } else if (c === '|') {
      const top = stack.at(-1);
      if (top !== undefined) top.alternates = true;
      i += 1;
    } else {
      const q = quantifierAt(pattern, i);
      if (q === undefined) {
        i += 1;
        continue;
      }
      const top = stack.at(-1);
      if (top !== undefined && q.zero) top.optional = true;
      if (q.repeats) {
        if (top !== undefined) top.repeats = true;
        if (justClosed !== undefined && (justClosed.repeats || justClosed.alternates)) {
          return 'nested quantifier: a repeated group that itself repeats or alternates (like "(a+)+") can take exponential time; rewrite it without the nesting';
        }
      }
      if (strict && justClosed !== undefined) {
        if (justClosed.alternates) return 'quantified group with alternatives (like "(a|b)?") can take exponential time; list the alternatives in full instead';
        if (q.exact !== undefined && q.exact > 1 && justClosed.optional) return 'a group that can match empty text is repeated an exact number of times (like "(a?b?){40}"); write it without the repeat';
      }
      i = q.end;
    }
  }
  return undefined;
}
