import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OneShotError, runOneShot } from '../agent/oneShot.js';
import type { LoadedConfig } from '../config/schema.js';
import { agentDeviceVersion, simlock } from '../device/commands.js';
import { resolveSimMode, warmPoolLine } from '../device/simulator.js';
import type { Exec, ExecResult } from '../exec.js';
import { PACKAGE_ROOT, TOOLKIT_ENTRY } from '../paths.js';

export type CheckResult = { name: string; ok: boolean; detail: string; warn?: boolean };

/** The exact versions Diemon is built and tested against (also pinned in package.json). */
export const PINNED = { simlock: '0.8.0', agentDevice: '0.21.41' } as const;
export const MIN_NODE = [22, 13] as const;
export const MIN_FREE_GB = 10;

const QUICK_MS = 20_000;
const pass = (name: string, detail: string): CheckResult => ({ name, ok: true, detail });
const fail = (name: string, detail: string): CheckResult => ({ name, ok: false, detail });
const why = (r: ExecResult): string => `exit ${r.code}: ${((r.stderr.trim() || r.stdout.trim() || 'no output').split('\n')[0] ?? '').slice(0, 200)}`;
const semver = (text: string): string | undefined => /\b(\d+\.\d+\.\d+)\b/.exec(text)?.[1];

export function checkNodeVersion(version: string = process.versions.node): CheckResult {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return ok ? pass('node', `v${version}`) : fail('node', `v${version} is too old: Diemon (and SimLock) need Node >= ${MIN_NODE.join('.')}`);
}

async function checkXcode(exec: Exec): Promise<CheckResult> {
  const r = await exec('xcodebuild', ['-version'], { timeoutMs: QUICK_MS * 2 });
  if (r.code !== 0) return fail('xcode', `xcodebuild is not usable (install Xcode and run xcode-select): ${why(r)}`);
  return pass('xcode', r.stdout.trim().split('\n')[0] ?? 'ok');
}

async function checkSimctl(exec: Exec): Promise<CheckResult> {
  const r = await exec('xcrun', ['simctl', 'list', 'runtimes', '--json'], { timeoutMs: QUICK_MS * 2 });
  if (r.code !== 0) return fail('simctl', `xcrun simctl is not usable: ${why(r)}`);
  try {
    const runtimes = (JSON.parse(r.stdout) as { runtimes?: { name?: string; isAvailable?: boolean; platform?: string }[] }).runtimes ?? [];
    const ios = runtimes.filter((x) => x.isAvailable !== false && (x.platform === 'iOS' || /^iOS/.test(x.name ?? '')));
    if (ios.length === 0) return fail('simctl', 'no iOS simulator runtime is installed (Xcode > Settings > Components)');
    return pass('simctl', `iOS runtimes: ${ios.map((x) => x.name ?? '?').join(', ')}`);
  } catch {
    return pass('simctl', 'available');
  }
}

async function checkPinned(exec: Exec, name: string, inv: { cmd: string; args: string[]; cwd: string }, expected: string): Promise<CheckResult> {
  const r = await exec(inv.cmd, inv.args, { cwd: inv.cwd, timeoutMs: QUICK_MS * 2 });
  if (r.code !== 0) return fail(name, `could not run ${name} --version (expected ${expected}; reinstall Diemon): ${why(r)}`);
  const found = semver(r.stdout);
  return found === expected ? pass(name, found) : fail(name, `expected ${expected}, found ${found ?? r.stdout.trim().slice(0, 60)}`);
}

async function checkClaude(exec: Exec): Promise<CheckResult> {
  const r = await exec('claude', ['--version'], { timeoutMs: QUICK_MS });
  if (r.code !== 0) return fail('claude', `the Claude Code CLI is not on PATH (npm i -g @anthropic-ai/claude-code, then log in): ${why(r)}`);
  return pass('claude', r.stdout.trim().split('\n')[0] ?? 'ok');
}

async function checkDisk(exec: Exec): Promise<CheckResult> {
  const r = await exec('df', ['-Pk', PACKAGE_ROOT], { timeoutMs: QUICK_MS });
  if (r.code !== 0) return fail('disk', `could not run df: ${why(r)}`);
  const row = r.stdout.trim().split('\n').at(-1)?.trim().split(/\s+/);
  const kb = Number(row?.[3]);
  if (!Number.isFinite(kb)) return fail('disk', 'could not read df output');
  const gb = kb / 1024 / 1024;
  return gb >= MIN_FREE_GB ? pass('disk', `${gb.toFixed(1)} GB free`) : fail('disk', `${gb.toFixed(1)} GB free; simulators need at least ${MIN_FREE_GB} GB`);
}

function checkBuilt(): CheckResult {
  return existsSync(TOOLKIT_ENTRY) ? pass('toolkit', 'built') : fail('toolkit', `${TOOLKIT_ENTRY} is missing: run npm run build in the Diemon package`);
}

export async function checkClaudeHeadless(exec: Exec): Promise<CheckResult> {
  const cwd = mkdtempSync(join(tmpdir(), 'diemon-doctor-'));
  try {
    const answer = await runOneShot({ prompt: 'Reply with exactly {"ok": true} and nothing else.', cwd, exec, timeoutMs: 90_000 });
    return answer.ok === true ? pass('claude -p', 'a headless call answered') : fail('claude -p', `unexpected answer: ${JSON.stringify(answer).slice(0, 120)}`);
  } catch (error) {
    if (error instanceof OneShotError) return fail('claude -p', `${error.message}${error.details === '' ? '' : ` (${error.details.replace(/\s+/g, ' ').slice(0, 300)})`}`);
    return fail('claude -p', String(error));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** The simulator mode a run would use and the state of SimLock's warm pool for that kind (`diemon doctor` with a config). */
export async function simulatorChecks(exec: Exec, sim: Pick<LoadedConfig['simulator'], 'device' | 'runtime' | 'mode' | 'warmPool'>): Promise<CheckResult[]> {
  const mode = await resolveSimMode(exec, sim);
  const out: CheckResult[] = [pass('sim mode', `${mode.mode} (${mode.why})${mode.mode === 'slim' ? '; the offline dictation preferences are imported on every lease' : ''}`)];
  const pool = await warmPoolLine(exec, { device: sim.device, ...(sim.runtime === undefined ? {} : { runtime: sim.runtime }), mode: mode.mode }, sim.warmPool);
  out.push(pool === undefined ? { name: 'warm pool', ok: true, warn: true, detail: 'could not read `simlock status --json` (is the SimLock daemon running? it starts with the first lease)' } : { name: 'warm pool', ok: true, ...(pool.ok ? {} : { warn: true }), detail: pool.line });
  return out;
}

async function guarded(name: string, fn: () => Promise<CheckResult> | CheckResult): Promise<CheckResult> {
  try {
    return await fn();
  } catch (error) {
    return fail(name, `check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function runDoctor(exec: Exec, opts: { deep?: boolean; extra?: CheckResult[] } = {}): Promise<CheckResult[]> {
  const results = await Promise.all([
    guarded('node', () => checkNodeVersion()),
    guarded('xcode', () => checkXcode(exec)),
    guarded('simctl', () => checkSimctl(exec)),
    guarded('simlock', () => checkPinned(exec, 'simlock', simlock.version(), PINNED.simlock)),
    guarded('agent-device', () => checkPinned(exec, 'agent-device', agentDeviceVersion(), PINNED.agentDevice)),
    guarded('claude', () => checkClaude(exec)),
    guarded('disk', () => checkDisk(exec)),
    guarded('toolkit', () => checkBuilt()),
  ]);
  results.push(...(opts.extra ?? []));
  if (opts.deep === true) results.push(await guarded('claude -p', () => checkClaudeHeadless(exec)));
  return results;
}

export function formatDoctor(results: readonly CheckResult[]): string {
  const width = Math.max(0, ...results.map((r) => r.name.length));
  const lines = results.map((r) => `${r.ok ? (r.warn === true ? '[warn]' : '[ ok ]') : '[FAIL]'} ${r.name.padEnd(width)}  ${r.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  lines.push('', failed === 0 ? 'all checks passed' : `${failed} of ${results.length} checks failed`);
  return lines.join('\n');
}
