import { statSync } from 'node:fs';
import { type Exec, realExec } from '../exec.js';
import { type Usage, usageFromResult } from './usage.js';
import { AUTH_FIX, ISOLATION_ARGS, brief, claudeEnvOverlay, isAuthFailureText, modelArgs, tail } from './claude.js';

export type OneShotErrorKind = 'auth' | 'timeout' | 'crash' | 'invalid_output';

export class OneShotError extends Error {
  override readonly name = 'OneShotError';
  constructor(
    readonly kind: OneShotErrorKind,
    message: string,
    readonly details: string,
  ) {
    super(`claude ${kind}: ${message}`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The first JSON object in a model's reply (whole text, a fenced block, or the first balanced `{...}`). */
export function extractJsonObject(text: string): Record<string, unknown> | undefined {
  const t = text.trim();
  const tryParse = (s: string): Record<string, unknown> | undefined => {
    try {
      const v: unknown = JSON.parse(s);
      return isObject(v) ? v : undefined;
    } catch {
      return undefined;
    }
  };
  const whole = tryParse(t);
  if (whole !== undefined) return whole;
  const fenced = /```[A-Za-z0-9_-]*\s*\n([\s\S]*?)```/.exec(t)?.[1];
  if (fenced !== undefined) {
    const inner = tryParse(fenced.trim());
    if (inner !== undefined) return inner;
  }
  for (let start = t.indexOf('{'); start !== -1; start = t.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    for (let i = start; i < t.length; i += 1) {
      const c = t[i];
      if (inString) {
        if (c === '\\') i += 1;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) {
          const found = tryParse(t.slice(start, i + 1));
          if (found !== undefined) return found;
          break;
        }
      }
    }
  }
  return undefined;
}

/** A Read permission rule for one absolute directory (`Read(//abs/dir/**)`). */
export function readRule(dir: string): string {
  if (!/^\/[A-Za-z0-9_./ -]+$/.test(dir) || dir.split('/').includes('..')) throw new Error(`the directory ${JSON.stringify(dir.slice(0, 200))} cannot go into a permission rule`);
  return `Read(/${dir}/**)`;
}

export type OneShotOptions = {
  prompt: string;
  cwd: string;
  model?: string;
  timeoutMs?: number;
  /** Give the model the Read tool, limited to this absolute directory (to look at screenshots). */
  readDir?: string;
  claudeBin?: string;
  exec?: Exec;
  /** Called with what the call cost, whenever claude reported it (also for an answer that is then refused). */
  onUsage?: (usage: Usage) => void;
};

/**
 * One `claude -p --output-format json` call that must answer with a JSON object. Same isolation as a
 * journey session; with `readDir` the only tool is Read, limited to that directory.
 */
export async function runOneShot(o: OneShotOptions): Promise<Record<string, unknown>> {
  const exec = o.exec ?? realExec;
  const timeoutMs = o.timeoutMs ?? 120_000;
  try {
    if (!statSync(o.cwd).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new OneShotError('crash', 'the working directory is missing', o.cwd);
  }
  const isolation = o.readDir === undefined ? [...ISOLATION_ARGS] : [...ISOLATION_ARGS.slice(0, -2), '--tools', 'Read', '--allowedTools', readRule(o.readDir)];
  const args = ['-p', '--output-format', 'json', ...isolation, ...modelArgs(o.model)];
  const r = await exec(o.claudeBin ?? 'claude', args, { cwd: o.cwd, env: claudeEnvOverlay(), timeoutMs, input: o.prompt });
  if (r.code === 124) throw new OneShotError('timeout', `no answer within ${timeoutMs} ms`, tail(r.stderr, 500));
  if (r.code === 127) throw new OneShotError('crash', 'the claude CLI was not found on PATH (install Claude Code)', tail(r.stderr, 500));

  let envelope: Record<string, unknown> | undefined;
  try {
    const v: unknown = JSON.parse(r.stdout.trim());
    envelope = Array.isArray(v) ? ([...v].reverse().find((e) => isObject(e) && e.type === 'result') as Record<string, unknown> | undefined) : isObject(v) ? v : undefined;
  } catch {
    envelope = undefined;
  }
  const usage = usageFromResult(envelope);
  if (usage !== undefined) o.onUsage?.(usage);
  const isError = envelope?.is_error === true || (typeof envelope?.subtype === 'string' && envelope.subtype.startsWith('error'));
  const resultText = typeof envelope?.result === 'string' ? envelope.result : '';
  if (r.code !== 0 || isError) {
    if (isAuthFailureText(r.stderr) || isAuthFailureText(resultText, { errorText: true }) || envelope?.api_error_status === 401) throw new OneShotError('auth', AUTH_FIX, tail(`${r.stderr}\n${resultText}`, 300));
    throw new OneShotError('crash', `claude failed (exit ${r.code})`, tail(`${r.stderr}\n${resultText}`, 1000));
  }
  if (envelope === undefined) throw new OneShotError('invalid_output', 'claude did not print a JSON result', brief(r.stdout.trim() || '(nothing)', 500));
  const object = extractJsonObject(resultText);
  if (object === undefined) throw new OneShotError('invalid_output', 'the reply holds no JSON object', brief(resultText, 500));
  return object;
}
