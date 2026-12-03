import { type ChildProcess, spawn } from 'node:child_process';

/**
 * Running commands. Every tool Diemon drives (SimLock, agent-device, simctl, claude) is started
 * with an argument ARRAY, never a shell string, in its own process group so a timeout stops the
 * whole tree. The one exception is `runShell`, used only for the commands the user wrote in
 * diemon.config.yaml (hooks, build) and in journeys (`command` checks).
 */

export type ExecOptions = {
  cwd?: string;
  /** Overlaid on the inherited environment; `undefined` deletes the key from the child. */
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  /** Written to the child's stdin, then stdin is closed. */
  input?: string;
};

export type ExecResult = { code: number; stdout: string; stderr: string };

export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

const MAX_BUFFER = 10 * 1024 * 1024;
const TERM_GRACE_MS = 2000;

const live = new Set<number>();
let exitHookInstalled = false;

function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Kills every process group this process started and has not seen finish (on exit, Ctrl-C). */
export function killAllTracked(signal: NodeJS.Signals = 'SIGKILL'): void {
  for (const pgid of live) signalGroup(pgid, signal);
}

export function trackChild(child: ChildProcess): () => void {
  const pgid = child.pid;
  if (pgid === undefined) return () => {};
  live.add(pgid);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => killAllTracked('SIGKILL'));
  }
  return () => {
    live.delete(pgid);
  };
}

/** SIGTERM to the group, then SIGKILL after the grace period. */
export async function terminateGroup(pgid: number, graceMs = TERM_GRACE_MS): Promise<{ gone: boolean }> {
  const alive = (): boolean => {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  };
  if (!alive()) return { gone: true };
  signalGroup(pgid, 'SIGTERM');
  const until = Date.now() + graceMs;
  while (Date.now() < until) {
    if (!alive()) return { gone: true };
    await new Promise((r) => setTimeout(r, 50));
  }
  signalGroup(pgid, 'SIGKILL');
  await new Promise((r) => setTimeout(r, 200));
  return { gone: !alive() };
}

export function childEnv(overlay?: ExecOptions['env']): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overlay ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** Runs a command; resolves for every outcome (exit 124 on timeout, 127 when the binary is missing). */
export const realExec: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: childEnv(opts.env), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    const untrack = trackChild(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: ExecResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      untrack();
      resolve(result);
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_BUFFER) stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_BUFFER) stderr += chunk;
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ code: error.code === 'ENOENT' ? 127 : 1, stdout, stderr: stderr || error.message });
    });
    child.on('close', (code, signal) => {
      if (timedOut) finish({ code: 124, stdout, stderr: `${stderr}${stderr.endsWith('\n') || stderr === '' ? '' : '\n'}timed out after ${opts.timeoutMs} ms` });
      else finish({ code: code ?? 1, stdout, stderr: code === null ? stderr || `terminated by signal ${signal ?? 'unknown'}` : stderr });
    });
    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        if (child.pid !== undefined) void terminateGroup(child.pid);
      }, opts.timeoutMs);
    }
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input ?? '');
  });

/**
 * Runs a command line the USER wrote (a hook, a build command, a `command` check) with `/bin/sh -c`.
 * Never used for text that came from the app, the agent or a model.
 */
export function runShell(exec: Exec, commandLine: string, opts: ExecOptions = {}): Promise<ExecResult> {
  return exec('/bin/sh', ['-c', commandLine], opts);
}
