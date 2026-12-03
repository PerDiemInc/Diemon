import type { Exec, ExecResult } from '../exec.js';
import { redact } from '../safety/redact.js';
import { DEFAULT_TTL_MINUTES, type Invocation, LEASE_TIMEOUT_MS, RELEASE_TIMEOUT_MS, type SimMode, simlock } from './commands.js';

/** A SimLock lease on one iOS simulator. Never cache `udid` or `deviceSet` between leases. */
export type Lease = {
  /** `lse_...` */
  id: string;
  udid: string;
  /** The private simctl device set that holds the simulator. */
  deviceSet: string;
  ttlDeadlineMs?: number;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPlainId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,199}$/.test(v);
const BOOT_TIMEOUT = /Timed out waiting for device to boot/i;

async function run(exec: Exec, inv: Invocation, timeoutMs: number): Promise<ExecResult> {
  try {
    return await exec(inv.cmd, inv.args, { cwd: inv.cwd, timeoutMs, ...(inv.env === undefined ? {} : { env: inv.env }) });
  } catch (error) {
    return { code: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
  }
}

/** SimLock's `{"error":{"code","message"}}` line on stderr, or the tail of its output. */
export function simlockError(r: ExecResult): { code?: string; text: string } {
  for (const line of r.stderr.split('\n').reverse()) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const parsed: unknown = JSON.parse(t);
      if (isRecord(parsed) && isRecord(parsed.error)) {
        const code = typeof parsed.error.code === 'string' ? parsed.error.code : undefined;
        const message = typeof parsed.error.message === 'string' ? parsed.error.message : '';
        return { ...(code === undefined ? {} : { code }), text: redact(`${code ?? 'ERROR'}: ${message}`).slice(0, 500) };
      }
    } catch {
      // not the error line
    }
  }
  return { text: redact(r.stderr.trim().split('\n').slice(-3).join(' | ') || r.stdout.trim().slice(0, 500) || 'no output').slice(0, 500) };
}

/** The lease in SimLock's lease JSON (first stdout line), or why it cannot be read. */
export function parseLease(stdout: string): { ok: true; lease: Lease } | { ok: false; reason: string } {
  const first = stdout.split('\n').find((l) => l.trim() !== '');
  if (first === undefined) return { ok: false, reason: 'stdout was empty' };
  let json: unknown;
  try {
    json = JSON.parse(first);
  } catch {
    return { ok: false, reason: 'the first stdout line is not JSON' };
  }
  if (!isRecord(json)) return { ok: false, reason: 'not a JSON object' };
  const leaseObj = isRecord(json.lease) ? json.lease : undefined;
  if (!isPlainId(leaseObj?.id)) return { ok: false, reason: 'lease.id is missing' };
  const udid = isRecord(json.device) ? json.device.address : undefined;
  if (!isPlainId(udid)) return { ok: false, reason: 'device.address is missing' };
  const deviceSet = isRecord(json.environment) ? json.environment.SIMLOCK_IOS_DEVICE_SET : undefined;
  if (typeof deviceSet !== 'string' || !deviceSet.startsWith('/')) return { ok: false, reason: 'environment.SIMLOCK_IOS_DEVICE_SET is missing' };
  const deadline = leaseObj?.ttlDeadline;
  return { ok: true, lease: { id: leaseObj.id as string, udid, deviceSet, ...(typeof deadline === 'number' ? { ttlDeadlineMs: deadline } : {}) } };
}

function strayLeaseId(stdout: string): string | undefined {
  return /lse_[A-Za-z0-9_-]+/.exec(stdout)?.[0];
}

/** `simlock release <id>`; an unknown (already gone) lease counts as released. Never throws. */
export async function releaseLease(exec: Exec, leaseId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const r = await run(exec, simlock.release(leaseId), RELEASE_TIMEOUT_MS);
    if (r.code === 0) return { ok: true };
    const e = simlockError(r);
    if (e.code === 'UNKNOWN_LEASE') return { ok: true };
    return { ok: false, error: `simlock release failed (exit ${r.code}): ${e.text}` };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

/**
 * Leases a simulator (`simlock lease --platform ios --device <model> --detach --ttl <n>m`). The first
 * lease of a session can fail with "Timed out waiting for device to boot": that one error is retried
 * once. A lease that was granted but cannot be read is released before the error is thrown.
 */
export async function leaseSimulator(exec: Exec, opts: { device: string; runtime?: string; ttlMinutes?: number; mode?: SimMode }): Promise<Lease> {
  const inv = simlock.lease({ device: opts.device, ttlMinutes: opts.ttlMinutes ?? DEFAULT_TTL_MINUTES, ...(opts.runtime === undefined ? {} : { runtime: opts.runtime }), ...(opts.mode === undefined ? {} : { mode: opts.mode }) });
  const failures: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const r = await run(exec, inv, LEASE_TIMEOUT_MS);
    if (r.code === 0) {
      const parsed = parseLease(r.stdout);
      if (parsed.ok) return parsed.lease;
      const stray = strayLeaseId(r.stdout);
      if (stray !== undefined) await releaseLease(exec, stray);
      throw new Error(`simlock lease output was unreadable: ${parsed.reason}`);
    }
    const stray = strayLeaseId(r.stdout);
    if (stray !== undefined) await releaseLease(exec, stray);
    const e = simlockError(r);
    failures.push(`exit ${r.code}: ${e.text}`);
    if (!(attempt === 1 && e.code === 'INTERNAL' && BOOT_TIMEOUT.test(e.text))) break;
  }
  const hint = failures.some((f) => f.startsWith('exit 127')) ? ' (simlock is not installed: run npm install in the Diemon package)' : '';
  throw new Error(`could not lease an iOS simulator "${opts.device}": ${failures.join('; then ')}${hint}`);
}

/** `simlock list --leases`: a JSON array of `{ id, ownerId?, requesterId? }`. */
export function parseLeaseList(stdout: string): { id: string }[] {
  const text = stdout.trim();
  if (text === '') return [];
  const json: unknown = JSON.parse(text);
  if (!Array.isArray(json)) throw new Error('simlock list --leases did not print a JSON array');
  return json.filter(isRecord).filter((e) => typeof e.id === 'string').map((e) => ({ id: e.id as string }));
}

export async function listLeases(exec: Exec): Promise<{ id: string }[]> {
  const r = await run(exec, simlock.listLeases(), 30_000);
  if (r.code !== 0) throw new Error(`simlock list --leases failed: ${simlockError(r).text}`);
  return parseLeaseList(r.stdout);
}
