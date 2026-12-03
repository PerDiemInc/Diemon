import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { Script } from 'node:vm';
import { compileLogPattern } from './pattern.js';
import { SCAN_TIMEOUT_MS } from './scan.js';
import { type CheckOutcome, brief } from './types.js';

/** How much of a journey's log slice is read and scanned. */
export const MAX_LOG_BYTES = 4 * 1024 * 1024;

/** Where each configured log file ended when a journey started: only what is written after that belongs to the journey. */
export type LogMarks = Record<string, { path: string; offset: number }>;

/** The current size of every configured log (0 for a file that does not exist yet). */
export function markLogs(logs: Record<string, string>): LogMarks {
  const marks: LogMarks = {};
  for (const [name, path] of Object.entries(logs)) {
    let offset = 0;
    try {
      offset = statSync(path).size;
    } catch {
      offset = 0;
    }
    marks[name] = { path, offset };
  }
  return marks;
}

/**
 * What was written to the log since its mark. A file that shrank (rotated or truncated) is read from
 * the start. At most the NEWEST `MAX_LOG_BYTES` are returned, cut at a line boundary.
 */
export function readLogSince(mark: { path: string; offset: number }): { text: string; note?: string } {
  if (!existsSync(mark.path)) return { text: '', note: `${mark.path} does not exist` };
  const fd = openSync(mark.path, 'r');
  try {
    const size = fstatSync(fd).size;
    let from = size >= mark.offset ? mark.offset : 0;
    const rotated = size < mark.offset;
    let cut = false;
    if (size - from > MAX_LOG_BYTES) {
      from = size - MAX_LOG_BYTES;
      cut = true;
    }
    const buffer = Buffer.alloc(size - from);
    readSync(fd, buffer, 0, buffer.length, from);
    let text = buffer.toString('utf8');
    if (cut) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    const notes = [rotated ? 'the file shrank during the journey (rotated?), so it was read from the start' : undefined, cut ? `only the newest ${MAX_LOG_BYTES} bytes were read` : undefined].filter(
      (n): n is string => n !== undefined,
    );
    return notes.length === 0 ? { text } : { text, note: notes.join('; ') };
  } finally {
    closeSync(fd);
  }
}

const COUNT_MATCHES = new Script(`(() => {
  const regex = new RegExp(pattern, flags);
  let count = 0;
  for (const match of text.matchAll(regex)) {
    if (match[0].length === 0) continue;
    count += 1;
    if (stopAt > 0 && count >= stopAt) break;
  }
  return count;
})()`);

/**
 * A `log` check over the lines a journey wrote: the pattern must match at least `minCount` times
 * (and at most `maxCount`, when given). An empty match does not count, so an empty log never passes.
 */
export function evaluateLog(log: { pattern: string; minCount: number; maxCount?: number | undefined; source: string }, text: string): CheckOutcome {
  const compiled = compileLogPattern(log.pattern);
  if (!compiled.ok) return { passed: false, detail: `log pattern rejected: ${compiled.problem}` };
  const stopAt = log.maxCount === undefined ? log.minCount : log.maxCount + 1;
  const wanted = JSON.stringify(brief(log.pattern, 80));
  let count: number;
  try {
    count = COUNT_MATCHES.runInNewContext({ pattern: log.pattern, flags: compiled.regex.flags, text, stopAt }, { timeout: SCAN_TIMEOUT_MS }) as number;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return { passed: false, detail: `the scan of log "${log.source}" for ${wanted} was stopped after ${SCAN_TIMEOUT_MS} ms; simplify the pattern` };
    return { passed: false, detail: `the scan of log "${log.source}" failed: ${brief(e instanceof Error ? e.message : String(e), 120)}` };
  }
  const lines = text === '' ? 0 : text.replace(/\n$/, '').split('\n').length;
  if (log.maxCount !== undefined && count > log.maxCount) {
    return { passed: false, detail: `${wanted} matched more than ${log.maxCount} times in the ${lines} lines log "${log.source}" got during the journey` };
  }
  if (count >= log.minCount) return { passed: true, detail: `${wanted} matched ${count === stopAt && log.maxCount === undefined ? `at least ${count}` : count} time${count === 1 ? '' : 's'} in log "${log.source}" (needed ${log.minCount})` };
  return { passed: false, detail: `${wanted} matched ${count} time${count === 1 ? '' : 's'} in the ${lines} lines log "${log.source}" got during the journey; needed ${log.minCount}` };
}
