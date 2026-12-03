import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { PACKAGE_ROOT } from '../paths.js';

/**
 * Every command line Diemon sends to SimLock and agent-device is spelled here, as argv arrays
 * (never a shell string). Both tools are pinned dependencies of Diemon and run from its own
 * node_modules/.bin, directly (no npx, no sh), so a timeout stops the real process.
 */

/** agent-device reads this only when it SPAWNS its daemon: it must never reach an ordinary call. */
export const DEVICE_SET_ENV = 'AGENT_DEVICE_IOS_SIMULATOR_DEVICE_SET';

export const DEFAULT_TTL_MINUTES = 120;
export const LEASE_WAIT_MINUTES = 5;
export const LEASE_TIMEOUT_MS = (LEASE_WAIT_MINUTES + 1) * 60_000;
export const RELEASE_TIMEOUT_MS = 2 * 60_000;
export const COMMAND_TIMEOUT_MS = 90_000;
export const OPEN_TIMEOUT_MS = 3 * 60_000;
export const MAX_FILL_BYTES = 64 * 1024;

export type Invocation = { cmd: string; args: string[]; cwd: string; env?: Record<string, string | undefined> };

/**
 * The pinned local bin: Diemon's own node_modules/.bin, or the hoisted one next to it (when Diemon
 * itself was installed as a dependency, or by npx). `npx --no-install` stands in only when neither
 * exists; it never reaches the network.
 */
export function localTool(bin: 'simlock' | 'agent-device', root: string = PACKAGE_ROOT): { cmd: string; prefix: string[] } {
  for (const shim of [join(root, 'node_modules', '.bin', bin), join(root, '..', '.bin', bin), join(root, '..', '..', '.bin', bin)]) {
    try {
      accessSync(shim, constants.X_OK);
      return { cmd: shim, prefix: [] };
    } catch {
      // try the next place
    }
  }
  return { cmd: 'npx', prefix: ['--no-install', bin] };
}

const local = (bin: 'simlock' | 'agent-device', args: string[], env?: Invocation['env']): Invocation => {
  const tool = localTool(bin);
  return { cmd: tool.cmd, args: [...tool.prefix, ...args], cwd: PACKAGE_ROOT, ...(env === undefined ? {} : { env }) };
};

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

/** Lease ids, udids, session names: one argv element that can never be read as a flag. */
export function assertToken(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length > 200 || !TOKEN.test(value)) throw new Error(`${what} must be a plain id: ${JSON.stringify(String(value)).slice(0, 80)}`);
  return value;
}

/** A ref (`@e8`) or selector (`label="General"`): one argv element, never a flag. */
export function assertTarget(target: unknown, what = 'target'): string {
  if (typeof target !== 'string' || target.trim() === '') throw new Error(`${what} must be a non-empty string`);
  if (target.includes('\0')) throw new Error(`${what} must not contain a NUL character`);
  if (target.trimStart().startsWith('-')) throw new Error(`${what} must not start with "-"`);
  return target;
}

export function assertBundleId(bundleId: unknown): string {
  if (typeof bundleId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(bundleId)) throw new Error(`bundle id must be like com.example.app: ${JSON.stringify(String(bundleId)).slice(0, 80)}`);
  return bundleId;
}

export function assertDeviceModel(device: unknown): string {
  if (typeof device !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,63}$/.test(device)) throw new Error(`device must be a simulator model name like "iPhone 16": ${JSON.stringify(String(device)).slice(0, 80)}`);
  return device;
}

export function assertPoint(x: unknown, y: unknown): { x: number; y: number } {
  const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10_000;
  if (!ok(x) || !ok(y)) throw new Error(`a point must be two numbers from 0 to 10000: ${String(x)}, ${String(y)}`);
  return { x, y };
}

export type Direction = 'up' | 'down' | 'left' | 'right';
export function assertDirection(dir: unknown): Direction {
  if (dir !== 'up' && dir !== 'down' && dir !== 'left' && dir !== 'right') throw new Error(`direction must be up, down, left or right: ${JSON.stringify(String(dir)).slice(0, 40)}`);
  return dir;
}

/** `iOS 18.4` or `18.4` -> `18.4` for `simlock lease --os`. */
export function osVersion(runtime: string): string {
  return runtime.replace(/^iOS\s*/i, '').trim();
}

export const simlock = {
  /** A DETACHED lease with a TTL: a crashed Diemon leaves nothing renewing it, so it expires by itself. */
  lease: (o: { device: string; ttlMinutes: number; runtime?: string; mode?: SimMode }): Invocation =>
    local('simlock', [
      'lease',
      '--platform',
      'ios',
      '--device',
      assertDeviceModel(o.device),
      ...(o.runtime === undefined ? [] : ['--os', osVersion(o.runtime)]),
      ...(o.mode === undefined ? [] : ['--mode', assertMode(o.mode)]),
      '--detach',
      '--ttl',
      `${o.ttlMinutes}m`,
      '--timeout',
      `${LEASE_WAIT_MINUTES}m`,
    ]),
  /** A lease id only: never `release --all`. */
  release: (leaseId: string): Invocation => local('simlock', ['release', assertToken(leaseId, 'lease id')]),
  listLeases: (): Invocation => local('simlock', ['list', '--leases']),
  version: (): Invocation => local('simlock', ['--version']),
  /** `simlock status --json`: capacity and the warm pool's targets (configured or learned, ready, booting). */
  status: (): Invocation => local('simlock', ['status', '--json']),
  /**
   * `simlock simctl spawn <udid> defaults import com.apple.assistant.support <plist>` inside a leased simulator: the
   * "Offline Dictation Status" preferences a full simulator's Siri daemon writes at its first boot. SimLock erases a
   * device between leases, and an erased SLIM device never gets them: every keyboard then loops in the dictation
   * availability check (thousands of Siri errors a second, typing freezes). So it is imported on EVERY slim lease.
   * Through SimLock's own simctl passthrough, which reaches its private device set.
   */
  seedOfflineDictation: (udid: string): Invocation =>
    local('simlock', ['simctl', 'spawn', assertToken(udid, 'udid'), 'defaults', 'import', 'com.apple.assistant.support', OFFLINE_DICTATION_PLIST]),
  /** `simlock warm forget ios <model> [<os>] --mode <mode>`: SimLock stops keeping a learned kind warm (its idle devices shut down). */
  warmForget: (o: { device: string; runtime?: string; mode: SimMode }): Invocation =>
    local('simlock', ['warm', 'forget', 'ios', assertDeviceModel(o.device), ...(o.runtime === undefined ? [] : [osVersion(o.runtime)]), '--mode', assertMode(o.mode)]),
};

export type SimMode = 'slim' | 'full';
export function assertMode(mode: unknown): SimMode {
  if (mode !== 'slim' && mode !== 'full') throw new Error(`simulator mode must be slim or full: ${JSON.stringify(String(mode)).slice(0, 40)}`);
  return mode;
}

/** Captured from a full iOS 26.4 simulator: language flags of the dictation service, nothing about a person or an account. */
export const OFFLINE_DICTATION_PLIST = join(PACKAGE_ROOT, 'assets', 'simulator', 'com.apple.assistant.support.plist');

/** Where an agent-device command is aimed. */
export type DeviceTarget = { udid: string; deviceSet: string; session: string };

/** The command-specific arguments of each agent-device command (without the device flags `agentDevice()` adds). */
export const ad = {
  open: (target: string, relaunch: boolean): string[] => ['open', target, ...(relaunch ? ['--relaunch'] : []), '--platform', 'ios'],
  /** `snapshot -i` numbers refs for the agent; plain `snapshot` is the full tree (StaticText included), which checks are evaluated on. */
  snapshot: (full: boolean): string[] => (full ? ['snapshot'] : ['snapshot', '-i']),
  press: (target: string): string[] => ['press', target, '--settle'],
  pressAt: (x: number, y: number): string[] => ['press', String(Math.round(x)), String(Math.round(y)), '--settle'],
  /** The text goes on stdin, never on argv. */
  fill: (target: string): string[] => ['fill', target, '--text-stdin', '--settle'],
  clear: (target: string): string[] => ['fill', target, '', '--settle'],
  scroll: (dir: Direction): string[] => ['scroll', dir, '--settle'],
  back: (): string[] => ['back', '--settle'],
  screenshot: (path: string): string[] => ['screenshot', path, '--no-record'],
  close: (): string[] => ['close'],
  version: (): string[] => ['--version'],
};

/**
 * An ordinary agent-device call: device set, udid and session on every call, JSON output, and the
 * device-set variable removed from the child (only a daemon spawn may read it).
 */
export function agentDevice(logical: readonly string[], t: DeviceTarget): Invocation {
  return local('agent-device', [...logical, '--ios-simulator-device-set', t.deviceSet, '--udid', t.udid, '--session', t.session, '--json'], { [DEVICE_SET_ENV]: undefined });
}

export function agentDeviceVersion(): Invocation {
  return local('agent-device', ad.version());
}

/** `xcrun simctl --set <device set> ...`: the only way to reach a SimLock simulator with simctl. */
export function simctl(deviceSet: string, args: string[]): Invocation {
  if (!deviceSet.startsWith('/') || deviceSet.includes('\0')) throw new Error('device set must be an absolute path');
  return { cmd: 'xcrun', args: ['simctl', '--set', deviceSet, ...args], cwd: PACKAGE_ROOT };
}
