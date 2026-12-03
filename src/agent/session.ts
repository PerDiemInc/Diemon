import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, constants, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { childEnv, terminateGroup, trackChild } from '../exec.js';
import { redact } from '../safety/redact.js';
import { TOOL_NAMES } from '../toolkit/tools.js';
import { AUTH_FIX, ISOLATION_ARGS, brief, claudeEnvOverlay, isAuthFailureText, modelArgs, tail } from './claude.js';
import type { Usage } from './usage.js';
import { LineSplitter, StreamInterpreter, oversizedRecord, type LineEvent, type StreamSignal } from './stream.js';

/** The MCP server name the toolkit is registered under; its tools are `mcp__diemon-toolkit__<tool>`. */
export const TOOLKIT_SERVER = 'diemon-toolkit';
/** Exactly the toolkit's tools, and nothing else, may be used. */
export const TOOLKIT_ALLOWED_TOOLS: readonly string[] = TOOL_NAMES.map((name) => `mcp__${TOOLKIT_SERVER}__${name}`);

export type AgentSessionOptions = {
  /** The prompt (sent on stdin). */
  prompt: string;
  /** A file naming the toolkit as the MCP server `diemon` (`{"mcpServers": {"diemon": {...}}}`). */
  mcpConfigPath: string;
  /** The run directory: claude starts here, and `claude-stream.jsonl` / `claude-prompt.txt` are written here. Must exist. */
  cwd: string;
  /** Assistant turns allowed; the session is killed when the next one starts. */
  maxTurns: number;
  /** The session is killed (whole process group) after this long. */
  wallClockMs: number;
  /** Same call, same result, this many times in a row (or a repeating pattern of up to four calls): `blocked`, reason "stuck". Default 4. */
  stuckAfterRepeats?: number;
  /** Default `claude` from PATH. */
  claudeBin?: string;
  model?: string;
  /** Overlaid on the inherited environment. The variables in `STRIPPED_ENV` are removed whatever this says. */
  env?: Record<string, string | undefined>;
  /** How long claude may linger after `finish` or its final result before it is stopped. Default 10 s. */
  exitGraceMs?: number;
  /** SIGTERM to SIGKILL. Default 2 s. */
  killGraceMs?: number;
};

export type SessionStatus = 'finished' | 'budget_exhausted' | 'timeout' | 'crashed' | 'blocked';

export type SessionResult = {
  status: SessionStatus;
  /** Assistant turns seen (one per assistant message id); one more than `maxTurns` when that was exceeded. */
  turns: number;
  /** The agent's own summary (from `finish`, else the final result text), redacted and capped. Data, not a verdict. */
  summary?: string;
  /** Why the session did not simply finish. */
  reason?: string;
  /** True when headless Claude subscription authentication failed. The run is `blocked`; nothing else is tried. */
  authFailure?: boolean;
  /** `finished` only: `finish` returned, or claude exited 0 after its final result without calling it. */
  finishedVia?: 'finish' | 'clean_exit';
  /** The redacted raw event stream. */
  streamPath: string;
  /** What the session cost (from claude's final `result` event); absent when it reported none. */
  usage?: Usage;
  warnings?: string[];
};

/** The longest delay `setTimeout` accepts; more fires at once. */
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_STUCK_AFTER = 4;
const DEFAULT_EXIT_GRACE_MS = 10_000;
const DEFAULT_KILL_GRACE_MS = 2000;
/** After claude exits, how long to wait for its stdout to close (a grandchild may hold it). */
const DRAIN_MS = 1000;
const STDERR_KEEP_CHARS = 16 * 1024;
const REASON_STDERR_CHARS = 2000;

export const STREAM_FILE = 'claude-stream.jsonl';
export const PROMPT_FILE = 'claude-prompt.txt';
/** The copy of the MCP config the session actually uses (only the toolkit, alwaysLoad); removed afterwards. */
export const MCP_FILE = 'claude-mcp.json';

type Decision = { status: Exclude<SessionStatus, 'finished'>; reason: string; authFailure?: true };

type McpConfig = { problem: string } | { problem?: undefined; qa: Record<string, unknown>; dropped: string[] };

/** Reads the MCP config: it must define the toolkit as the server `diemon`. Other servers are reported so they can be dropped. */
function readMcpConfig(path: string): McpConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return { problem: `cannot read the MCP config ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const servers = typeof parsed === 'object' && parsed !== null ? (parsed as { mcpServers?: unknown }).mcpServers : undefined;
  if (typeof servers !== 'object' || servers === null || !Object.prototype.hasOwnProperty.call(servers, TOOLKIT_SERVER)) {
    return { problem: `the MCP config ${path} must define the toolkit as an MCP server named "${TOOLKIT_SERVER}" (found: ${typeof servers === 'object' && servers !== null ? Object.keys(servers).join(', ') || 'none' : 'no mcpServers'})` };
  }
  const qa = (servers as Record<string, unknown>)[TOOLKIT_SERVER];
  if (typeof qa !== 'object' || qa === null || Array.isArray(qa)) return { problem: `the MCP config ${path}: the server "${TOOLKIT_SERVER}" must be an object` };
  return { qa: qa as Record<string, unknown>, dropped: Object.keys(servers).filter((name) => name !== TOOLKIT_SERVER) };
}

/** Opens `path` for appending (or rewriting) without following a symlink planted there. */
function openOutput(path: string, truncate: boolean): number {
  return openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | (truncate ? constants.O_TRUNC : constants.O_APPEND), 0o600);
}

/**
 * Runs one journey as a headless `claude -p` session and reports how it ended. It does NOT judge
 * the journey: that is the orchestrator's job, from the toolkit's recorded checks.
 *
 * claude is started with built-in tools off, only the toolkit's tools allowed, the developer's
 * settings not loaded and an allowlisted environment (see `claude.ts`), in its own process group
 * that `killAllTracked()` also reaches. The prompt goes in on stdin. The stream-json output is
 * read line by line (garbage tolerated, one line capped at 5 MB) and written to
 * `<cwd>/claude-stream.jsonl` redacted.
 *
 * HOW IT ENDS (first match wins)
 *   the wall clock, the turn budget or a loop fired first       timeout / budget_exhausted / blocked("stuck"), claude is killed
 *   `finish` returned without error                      finished  (claude gets `exitGraceMs` to exit, then is stopped)
 *   the CLI's own error events or stderr say authentication failed   blocked, authFailure (no retry)
 *   exit 0 after a successful result event                       finished  (via clean_exit)
 *   anything else                                                crashed, with the redacted stderr tail
 * Everything the model says and every tool result is untrusted data: it is counted and compared,
 * never executed or obeyed.
 */
export async function runAgentSession(o: AgentSessionOptions): Promise<SessionResult> {
  if (!Number.isInteger(o.maxTurns) || o.maxTurns < 1) throw new Error(`maxTurns must be a positive integer, got ${String(o.maxTurns)}`);
  if (!Number.isFinite(o.wallClockMs) || o.wallClockMs <= 0 || o.wallClockMs > MAX_TIMER_MS) {
    throw new Error(`wallClockMs must be between 1 and ${MAX_TIMER_MS}, got ${String(o.wallClockMs)}`);
  }
  const stuckAfter = o.stuckAfterRepeats ?? DEFAULT_STUCK_AFTER;
  if (!Number.isInteger(stuckAfter) || stuckAfter < 2) throw new Error(`stuckAfterRepeats must be an integer of at least 2, got ${String(stuckAfter)}`);
  const exitGraceMs = o.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;
  const killGraceMs = o.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  const streamPath = join(o.cwd, STREAM_FILE);
  const early = (reason: string): SessionResult => ({ status: 'crashed', turns: 0, reason, streamPath });

  const mcp = readMcpConfig(resolvePath(o.mcpConfigPath));
  if (mcp.problem !== undefined) return early(mcp.problem);
  try {
    if (!statSync(o.cwd).isDirectory()) return early(`the run directory ${o.cwd} is not a directory`);
  } catch {
    return early(`the run directory ${o.cwd} does not exist`);
  }

  const prompt = o.prompt;
  const warnings: string[] = [];
  if (mcp.dropped.length > 0) warnings.push(`left out of the MCP config the session uses: ${mcp.dropped.join(', ')} (only "${TOOLKIT_SERVER}" is kept)`);

  // The session gets a copy that holds ONLY the toolkit, marked alwaysLoad so claude connects it before
  // the first turn (otherwise it connects in the background and a model that starts without its tools
  // answers in text and exits 0). The copy is removed when the session ends.
  const mcpConfigPath = join(o.cwd, MCP_FILE);
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    ...ISOLATION_ARGS,
    '--mcp-config',
    mcpConfigPath,
    '--allowedTools',
    TOOLKIT_ALLOWED_TOOLS.join(','),
    ...modelArgs(o.model),
  ];

  const writeFile = (path: string, text: string): void => {
    const fd = openOutput(path, true);
    try {
      writeSync(fd, text);
    } finally {
      closeSync(fd);
    }
  };
  const removeMcpCopy = (): void => {
    try {
      unlinkSync(mcpConfigPath);
    } catch {
      // already gone
    }
  };
  let streamFd: number;
  try {
    writeFile(join(o.cwd, PROMPT_FILE), redact(prompt));
    writeFile(mcpConfigPath, JSON.stringify({ mcpServers: { [TOOLKIT_SERVER]: { ...mcp.qa, alwaysLoad: true } } }));
    // a fresh file: a second session in the same directory must not append to the first one's stream
    streamFd = openOutput(streamPath, true);
  } catch (error) {
    removeMcpCopy();
    return early(`cannot write to the run directory ${o.cwd}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let streamOk = true;
  const record = (line: string): void => {
    if (line === '' || !streamOk) return;
    try {
      writeSync(streamFd, `${line}\n`);
    } catch (error) {
      streamOk = false;
      warnings.push(`stopped writing ${STREAM_FILE}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const interpreter = new StreamInterpreter({ maxTurns: o.maxTurns, stuckAfterRepeats: stuckAfter, server: TOOLKIT_SERVER, expectedTools: TOOLKIT_ALLOWED_TOOLS });
  const splitter = new LineSplitter();

  return new Promise<SessionResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(o.claudeBin ?? 'claude', args, { cwd: o.cwd, env: childEnv(claudeEnvOverlay(o.env)), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      closeSync(streamFd);
      removeMcpCopy();
      resolve({ ...early(`could not start ${o.claudeBin ?? 'claude'}: ${error instanceof Error ? error.message : String(error)}`), warnings });
      return;
    }
    const pgid = child.pid;
    const untrack = trackChild(child);

    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let stdoutClosed = false;
    let spawnError: Error | undefined;
    let decision: Decision | undefined;
    let lingered = false;
    let settled = false;
    let stderr = '';
    let wallTimer: NodeJS.Timeout | undefined;
    let lingerTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    let stopping: Promise<void> | undefined;
    let turnsAtDecision: number | undefined;

    /** Stops the whole process group: SIGTERM, then SIGKILL after the grace. Idempotent. */
    const stop = (): Promise<void> => {
      stopping ??=
        pgid === undefined
          ? Promise.resolve()
          : terminateGroup(pgid, killGraceMs).then((r) => {
              if (!r.gone) warnings.push('the claude process group did not stop after SIGKILL');
            });
      return stopping;
    };

    const decide = (d: Decision): void => {
      // once claude has said it finished (finish, or a successful final result) nothing changes that
      if (settled || decision !== undefined || interpreter.finished !== undefined) return;
      if (interpreter.result !== undefined && !interpreter.result.isError) return;
      decision = d;
      turnsAtDecision = interpreter.turns;
      void stop();
    };

    /** claude has said it is done (finish, or its final result): give it a moment to exit by itself. */
    const linger = (): void => {
      if (lingerTimer !== undefined || decision !== undefined || settled) return;
      lingerTimer = setTimeout(() => {
        lingered = true;
        void stop();
      }, exitGraceMs);
    };

    const onSignals = (signals: StreamSignal[]): void => {
      for (const signal of signals) {
        if (signal.kind === 'budget') decide({ status: 'budget_exhausted', reason: signal.reason });
        else if (signal.kind === 'stuck') decide({ status: 'blocked', reason: signal.reason });
        else if (signal.kind === 'mcp_failed' || signal.kind === 'isolation') decide({ status: 'crashed', reason: signal.reason });
        else if (signal.kind === 'auth') decide({ status: 'blocked', authFailure: true, reason: `${AUTH_FIX} (${signal.reason})` });
        else linger();
      }
    };

    const onLine = (event: LineEvent): void => {
      if (settled) return;
      if (event.kind === 'oversized') {
        record(oversizedRecord(event.chars));
        if (!warnings.some((w) => w.startsWith('dropped'))) warnings.push(`dropped a stdout line of ${event.chars} characters (limit 5 MiB)`);
        return;
      }
      const { record: line, signals } = interpreter.line(event.text);
      record(line);
      onSignals(signals);
    };

    const build = (): SessionResult => {
      const result = interpreter.result;
      const cleanFinish = decision === undefined && interpreter.finished === undefined && result !== undefined && !result.isError && (exited?.code === 0 || lingered);
      if (cleanFinish && exited?.code !== 0) warnings.push('claude did not exit after its final result; it was stopped');
      const base = { turns: turnsAtDecision ?? interpreter.turns, streamPath, ...(warnings.length > 0 ? { warnings } : {}), ...(interpreter.usage === undefined ? {} : { usage: interpreter.usage }) };

      if (decision !== undefined) return { ...base, ...decision };
      if (interpreter.finished !== undefined) return { ...base, status: 'finished', finishedVia: 'finish', summary: interpreter.finished.summary };
      if (spawnError !== undefined) {
        return { ...base, status: 'crashed', reason: `could not start ${o.claudeBin ?? 'claude'}: ${spawnError.message}` };
      }
      if (cleanFinish) {
        // A model that never had its tools answers in text and exits 0; that is not a finished journey.
        if (interpreter.toolCalls === 0) {
          return { ...base, status: 'crashed', reason: 'agent finished without using any tool (the toolkit was never called; was it available?)' };
        }
        return { ...base, status: 'finished', finishedVia: 'clean_exit', ...(result.text === '' ? {} : { summary: redact(result.text) }) };
      }

      const stderrAuth = isAuthFailureText(stderr);
      if (interpreter.authEvidence !== undefined || stderrAuth) {
        const evidence = interpreter.authEvidence ?? brief(tail(stderr, 300), 300);
        return { ...base, status: 'blocked', authFailure: true, reason: `${AUTH_FIX} (${evidence})` };
      }

      const stderrTail = tail(stderr, REASON_STDERR_CHARS);
      const resultError = result?.isError === true ? `claude reported an error${result.subtype === undefined ? '' : ` (${result.subtype})`}: ${result.text}` : undefined;
      if (exited === undefined) return { ...base, status: 'crashed', reason: 'claude did not report how it ended' };
      if (exited.code === null) {
        // stopped by a signal: if claude had already said why it failed (an error result), that is the reason
        if (resultError !== undefined) return { ...base, status: 'crashed', reason: resultError };
        return { ...base, status: 'crashed', reason: `claude was killed by signal ${exited.signal ?? 'unknown'}${stderrTail === '' ? '' : `: ${stderrTail}`}` };
      }
      if (exited.code !== 0) {
        const detail = stderrTail !== '' ? stderrTail : result?.text ?? '';
        return { ...base, status: 'crashed', reason: `claude exited with code ${exited.code}${detail === '' ? '' : `: ${detail}`}` };
      }
      if (result === undefined) {
        return { ...base, status: 'crashed', reason: `claude exited 0 without a result event (the stream ended early)${stderrTail === '' ? '' : `: ${stderrTail}`}` };
      }
      return { ...base, status: 'crashed', reason: resultError ?? 'claude ended with an unusable result' };
    };

    const settle = async (): Promise<void> => {
      if (settled) return;
      settled = true;
      if (wallTimer !== undefined) clearTimeout(wallTimer);
      if (lingerTimer !== undefined) clearTimeout(lingerTimer);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      // Whatever the child left behind (the toolkit server, a grandchild holding the pipes) goes with it.
      await stop();
      untrack();
      removeMcpCopy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      try {
        closeSync(streamFd);
      } catch {
        // already closed
      }
      resolve(build());
    };

    const maybeSettle = (): void => {
      if (exited !== undefined && stdoutClosed) void settle();
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (!settled) splitter.push(chunk, onLine);
    });
    child.stdout?.on('end', () => {
      if (!settled) splitter.end(onLine);
    });
    child.stdout?.on('close', () => {
      stdoutClosed = true;
      maybeSettle();
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_KEEP_CHARS);
    });
    child.on('error', (error) => {
      if (pgid === undefined) {
        spawnError = error; // it never started
        void settle();
      } else {
        warnings.push(`child process error: ${error.message}`);
      }
    });
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      // 'close' follows at once unless a grandchild still holds the pipes; do not wait for it forever.
      drainTimer = setTimeout(() => {
        if (!settled) splitter.end(onLine);
        void settle();
      }, DRAIN_MS);
      maybeSettle();
    });

    // A child that exits before reading all of its input closes the pipe (EPIPE); its exit is what counts.
    child.stdin?.on('error', () => {});
    child.stdin?.end(prompt);

    wallTimer = setTimeout(() => {
      if (interpreter.finished !== undefined || (interpreter.result !== undefined && !interpreter.result.isError)) {
        lingered = true;
        void stop();
      } else {
        decide({ status: 'timeout', reason: `wall clock of ${o.wallClockMs} ms exceeded` });
      }
    }, o.wallClockMs);
  });
}
