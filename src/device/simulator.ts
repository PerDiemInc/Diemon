import type { LoadedConfig } from '../config/schema.js';
import type { Exec } from '../exec.js';
import { redact } from '../safety/redact.js';
import { osVersion, type SimMode, simlock } from './commands.js';
import type { Lease } from './simlock.js';

/**
 * Slim simulators and SimLock's warm pool.
 *
 * SLIM: SimLock 0.8.0's `lease --mode slim` boots a simulator with a set of system services turned off (about 4x
 * less memory per simulator). It persists only on iOS 18.5 and later (SimLock's own floor), so `simulator.mode`
 * defaults to slim when the host has such a runtime (the configured one, or any), else full. On every slim lease
 * Diemon imports the offline dictation preferences (see `simlock.seedOfflineDictation`).
 *
 * WARM POOL: SimLock keeps idle simulators of the kinds it has leased booted ("learned" targets), and its own config
 * can name more (`warmPool.targets`). Diemon never edits SimLock's config. `simulator.warmPool` says what Diemon
 * expects: 1 is SimLock's learned default; 0 makes Diemon forget the kind after a run (`simlock warm forget`); more
 * than 1 needs a configured target, which `diemon doctor` and the run notes spell out.
 */

/** SimLock's floor for slim: launchctl overrides persist across reboots from iOS 18.5. */
export function slimSupported(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 18 || (major === 18 && minor >= 5);
}

type Runtime = { name?: string; version?: string; isAvailable?: boolean; platform?: string };

/** The available iOS runtime versions (`xcrun simctl list runtimes --json`, a host query that touches no device). */
export async function iosRuntimes(exec: Exec): Promise<string[]> {
  const r = await exec('xcrun', ['simctl', 'list', 'runtimes', '--json'], { timeoutMs: 40_000 });
  if (r.code !== 0) throw new Error(`xcrun simctl list runtimes failed (exit ${r.code})`);
  const runtimes = (JSON.parse(r.stdout) as { runtimes?: Runtime[] }).runtimes ?? [];
  return runtimes
    .filter((x) => x.isAvailable !== false && (x.platform === 'iOS' || /^iOS/.test(x.name ?? '')))
    .map((x) => x.version ?? /(\d+(?:\.\d+)+)/.exec(x.name ?? '')?.[1] ?? '')
    .filter((v) => v !== '');
}

/** The mode a run uses, and why. Never throws: a host that cannot be asked gets full simulators. */
export async function resolveSimMode(exec: Exec, sim: Pick<LoadedConfig['simulator'], 'mode' | 'runtime'>): Promise<{ mode: SimMode; why: string }> {
  if (sim.mode !== undefined) return { mode: sim.mode, why: 'simulator.mode in the config' };
  let versions: string[];
  try {
    versions = await iosRuntimes(exec);
  } catch (error) {
    return { mode: 'full', why: `could not list the iOS runtimes (${error instanceof Error ? error.message : String(error)}), so full` };
  }
  const wanted = sim.runtime === undefined ? undefined : osVersion(sim.runtime);
  const candidates = wanted === undefined ? versions : versions.filter((v) => v === wanted || v.startsWith(`${wanted}.`));
  if (candidates.some(slimSupported)) return { mode: 'slim', why: `iOS ${candidates.filter(slimSupported).join(', ')} supports slim (18.5+)` };
  return { mode: 'full', why: candidates.length === 0 ? 'no matching iOS runtime is installed' : `iOS ${candidates.join(', ')} is below slim's 18.5 floor` };
}

/** Imports the dictation preferences into a slim lease. Best effort: the result says what happened. */
export async function seedSlimSimulator(exec: Exec, lease: Lease): Promise<{ ok: boolean; detail: string }> {
  const inv = simlock.seedOfflineDictation(lease.udid);
  const r = await exec(inv.cmd, inv.args, { cwd: inv.cwd, timeoutMs: 30_000, ...(inv.env === undefined ? {} : { env: inv.env }) });
  return r.code === 0
    ? { ok: true, detail: 'offline dictation preferences imported (slim)' }
    : { ok: false, detail: `importing the offline dictation preferences failed (exit ${r.code}): ${redact(r.stderr.trim().split('\n').slice(-1).join('')).slice(0, 200)}` };
}

export type WarmKind = { device: string; runtime?: string; mode: SimMode };
export type WarmTarget = { model: string; osVersion?: string; mode: SimMode; origin: 'configured' | 'learned'; count: number; ready: number; booting: number; short?: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The iOS warm pool targets in `simlock status --json`. */
export function parseWarmTargets(stdout: string): { enabled: boolean; targets: WarmTarget[] } {
  const json: unknown = JSON.parse(stdout.trim());
  const pool = isRecord(json) && isRecord(json.warmPool) ? json.warmPool : undefined;
  if (pool === undefined) return { enabled: false, targets: [] };
  const targets = (Array.isArray(pool.targets) ? pool.targets : []).filter(isRecord).filter((t) => t.platform === 'ios' && typeof t.model === 'string');
  return {
    enabled: pool.enabled === true,
    targets: targets.map((t) => ({
      model: t.model as string,
      ...(typeof t.osVersion === 'string' ? { osVersion: t.osVersion } : {}),
      mode: t.mode === 'slim' ? 'slim' : 'full',
      origin: t.origin === 'configured' ? 'configured' : 'learned',
      count: typeof t.count === 'number' ? t.count : 0,
      ready: typeof t.ready === 'number' ? t.ready : 0,
      booting: typeof t.booting === 'number' ? t.booting : 0,
      ...(typeof t.short === 'string' ? { short: t.short } : {}),
    })),
  };
}

const sameKind = (t: WarmTarget, k: WarmKind): boolean => t.model === k.device && t.mode === k.mode && (k.runtime === undefined || t.osVersion === undefined || t.osVersion === osVersion(k.runtime));

/** The `simlock config set` line that makes SimLock keep `size` simulators of the kind warm. */
export function warmTargetCommand(k: WarmKind, size: number): string {
  const target = { platform: 'ios', model: k.device, ...(k.runtime === undefined ? {} : { osVersion: osVersion(k.runtime) }), mode: k.mode, count: size };
  return `simlock config set warmPool.targets '${JSON.stringify([target])}' (then restart the SimLock daemon)`;
}

/** One line on the pool for this kind, compared with `simulator.warmPool`, and whether it matches what is wanted. */
export function describeWarmPool(status: { enabled: boolean; targets: WarmTarget[] }, k: WarmKind, size: number): { ok: boolean; line: string } {
  const kind = `${k.device}${k.runtime === undefined ? '' : ` ${osVersion(k.runtime)}`} (${k.mode})`;
  const mine = status.targets.filter((t) => sameKind(t, k));
  const have = mine.reduce((n, t) => n + t.count, 0);
  const ready = mine.reduce((n, t) => n + t.ready, 0);
  const booting = mine.reduce((n, t) => n + t.booting, 0);
  const now = `${ready} ready${booting > 0 ? `, ${booting} booting` : ''}`;
  if (size === 0) return { ok: true, line: `warm pool for ${kind}: not wanted (simulator.warmPool: 0); Diemon forgets the kind after each run (${now} now)` };
  if (!status.enabled) return { ok: false, line: `SimLock's warm pool is turned off, so every run boots a simulator (wanted ${size} warm for ${kind})` };
  if (size === 1) {
    if (mine.length === 0) return { ok: true, line: `warm pool for ${kind}: none yet; SimLock learns the kind on the first lease and keeps one warm` };
    return { ok: true, line: `warm pool for ${kind}: ${now} (${mine.map((t) => `${t.origin} target of ${t.count}`).join(', ')})${mine.some((t) => t.short !== undefined) ? `; short: ${mine.map((t) => t.short).filter(Boolean).join(', ')}` : ''}` };
  }
  const configured = mine.filter((t) => t.origin === 'configured').reduce((n, t) => n + t.count, 0);
  if (configured >= size) return { ok: true, line: `warm pool for ${kind}: ${now} of a configured ${configured}` };
  return { ok: false, line: `warm pool for ${kind}: ${now}, ${have === 0 ? 'no target' : `targets of ${have}`}; simulator.warmPool wants ${size}, which needs a configured SimLock target: ${warmTargetCommand(k, size)}` };
}

/** Reads the pool and describes it; undefined when SimLock cannot be asked (never throws). */
export async function warmPoolLine(exec: Exec, k: WarmKind, size: number): Promise<{ ok: boolean; line: string } | undefined> {
  try {
    const inv = simlock.status();
    const r = await exec(inv.cmd, inv.args, { cwd: inv.cwd, timeoutMs: 30_000 });
    if (r.code !== 0) return undefined;
    return describeWarmPool(parseWarmTargets(r.stdout), k, size);
  } catch {
    return undefined;
  }
}

/** `simulator.warmPool: 0`: tell SimLock to stop keeping the kind warm. Never throws. */
export async function forgetWarmKind(exec: Exec, k: WarmKind): Promise<{ ok: boolean; detail: string }> {
  try {
    const inv = simlock.warmForget(k);
    const r = await exec(inv.cmd, inv.args, { cwd: inv.cwd, timeoutMs: 30_000 });
    return r.code === 0 ? { ok: true, detail: r.stdout.trim().split('\n')[0] ?? 'forgotten' } : { ok: false, detail: `simlock warm forget failed (exit ${r.code})` };
  } catch (error) {
    return { ok: false, detail: String(error).slice(0, 200) };
  }
}
