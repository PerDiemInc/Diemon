import { type Exec, runShell } from '../exec.js';
import { redact } from '../safety/redact.js';
import type { CheckOutcome } from './types.js';

const OUTPUT_CHARS = 2000;

const tail = (text: string, max: number): string => {
  const t = redact(text.trim());
  return t.length > max ? `...${t.slice(t.length - max)}` : t;
};

/**
 * A `command` check: Diemon (never the agent) runs the user's command on the host, from the
 * project root, with `DIEMON_RUN_ID`, `DIEMON_JOURNEY_ID` and `DIEMON_RUN_DIR` set. Exit 0
 * passes; anything else (a timeout included) fails with the redacted tail of its output.
 */
export async function evaluateCommand(
  exec: Exec,
  command: { run: string; timeoutSeconds: number },
  opts: { cwd: string; env?: Record<string, string | undefined> },
): Promise<CheckOutcome & { output: string }> {
  const r = await runShell(exec, command.run, { cwd: opts.cwd, timeoutMs: command.timeoutSeconds * 1000, ...(opts.env === undefined ? {} : { env: opts.env }) });
  const output = tail(`${r.stdout}${r.stderr === '' ? '' : `\n${r.stderr}`}`, OUTPUT_CHARS);
  const shown = output === '' ? '' : `: ${output.split('\n').slice(-3).join(' | ')}`;
  if (r.code === 0) return { passed: true, detail: `\`${command.run}\` exited 0${shown}`, output };
  if (r.code === 124) return { passed: false, detail: `\`${command.run}\` did not finish within ${command.timeoutSeconds} s${shown}`, output };
  return { passed: false, detail: `\`${command.run}\` exited ${r.code}${shown}`, output };
}
