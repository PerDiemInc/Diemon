import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { simulatorChecks } from '../src/commands/doctor.js';
import { loadConfig } from '../src/config/load.js';
import { OFFLINE_DICTATION_PLIST, simlock } from '../src/device/commands.js';
import type { Lease } from '../src/device/simlock.js';
import { describeWarmPool, parseWarmTargets, resolveSimMode, seedSlimSimulator, slimSupported, warmTargetCommand } from '../src/device/simulator.js';
import type { Exec } from '../src/exec.js';
import { loadJourneys } from '../src/journey/load.js';
import { type RunDeps, runJourneys } from '../src/run/orchestrator.js';
import { FakeDevice, SETTINGS_SNAPSHOT, tempDir } from './helpers.js';

const runtimes = (...versions: string[]): string => JSON.stringify({ runtimes: versions.map((v) => ({ name: `iOS ${v}`, version: v, isAvailable: true, platform: 'iOS' })) });

function exec(answers: Record<string, { code?: number; stdout: string }>, calls: string[] = []): Exec {
  return async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    const key = Object.keys(answers).find((k) => line.includes(k));
    const a = key === undefined ? { code: 1, stdout: '' } : answers[key];
    return { code: a?.code ?? 0, stdout: a?.stdout ?? '', stderr: '' };
  };
}

const STATUS = JSON.stringify({
  warmPool: {
    enabled: true,
    reserveRunning: { ios: 0, android: 0 },
    targets: [
      { platform: 'ios', model: 'iPhone 16', mode: 'slim', origin: 'learned', count: 1, ready: 1, booting: 0 },
      { platform: 'android', model: 'Pixel', mode: 'full', origin: 'learned', count: 1, ready: 1, booting: 0 },
    ],
  },
});

describe('slim simulators', () => {
  it('uses slim when an iOS 18.5+ runtime is installed, full below, and the config when it says', async () => {
    expect(slimSupported('18.5')).toBe(true);
    expect(slimSupported('26.4')).toBe(true);
    expect(slimSupported('18.4')).toBe(false);
    expect(await resolveSimMode(exec({ 'list runtimes': { stdout: runtimes('17.5', '26.4') } }), {})).toMatchObject({ mode: 'slim' });
    expect(await resolveSimMode(exec({ 'list runtimes': { stdout: runtimes('17.5', '26.4') } }), { runtime: 'iOS 17.5' })).toMatchObject({ mode: 'full', why: 'iOS 17.5 is below slim\'s 18.5 floor' });
    expect(await resolveSimMode(exec({ 'list runtimes': { stdout: runtimes('18.2') } }), {})).toMatchObject({ mode: 'full' });
    expect(await resolveSimMode(exec({}), {})).toMatchObject({ mode: 'full' });
    expect(await resolveSimMode(exec({}), { mode: 'slim' })).toEqual({ mode: 'slim', why: 'simulator.mode in the config' });
  });

  it('leases with --mode and imports the dictation preferences through SimLock (never killall)', async () => {
    expect(simlock.lease({ device: 'iPhone 16', ttlMinutes: 60, mode: 'slim' }).args).toEqual(expect.arrayContaining(['--mode', 'slim']));
    expect(simlock.lease({ device: 'iPhone 16', ttlMinutes: 60 }).args).not.toContain('--mode');
    const inv = simlock.seedOfflineDictation('UDID-1');
    expect(inv.args).toEqual(['simctl', 'spawn', 'UDID-1', 'defaults', 'import', 'com.apple.assistant.support', OFFLINE_DICTATION_PLIST]);
    expect(existsSync(OFFLINE_DICTATION_PLIST)).toBe(true);
    expect(readFileSync(OFFLINE_DICTATION_PLIST, 'utf8')).toContain('<key>Offline Dictation Status</key>');
    const calls: string[] = [];
    const lease: Lease = { id: 'lse_1', udid: 'UDID-1', deviceSet: '/tmp/set' };
    expect(await seedSlimSimulator(exec({ 'defaults import': { stdout: '' } }, calls), lease)).toMatchObject({ ok: true });
    expect(await seedSlimSimulator(exec({ 'defaults import': { code: 2, stdout: '' } }), lease)).toMatchObject({ ok: false });
    expect(calls.join('\n')).not.toContain('killall');
  });

  it('seeds every slim lease of a run before the app is opened', async () => {
    const root = tempDir();
    writeFileSync(join(root, 'diemon.config.yaml'), 'app: { bundleId: com.apple.Preferences }\n');
    mkdirSync(join(root, 'journeys'));
    writeFileSync(join(root, 'journeys', 'a.yaml'), 'id: a\ntitle: A\nintent: Look. STOP.\nchecks:\n  - { id: c, description: d, expect: { element: { label: "General" } } }\n');
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const order: string[] = [];
    const deps: RunDeps = {
      exec: exec({}),
      now: () => new Date(),
      simulatorMode: async () => ({ mode: 'slim', why: 'test' }),
      lease: async (o) => {
        order.push(`lease ${o.mode}`);
        return { id: 'lse_s', udid: 'U', deviceSet: '/tmp/s' };
      },
      prepareSimulator: async (_l, mode) => {
        order.push(`prepare ${mode}`);
        return { ok: false, detail: 'importing failed' };
      },
      warmPool: async ({ phase, size }) => (phase === 'before' ? `pool note ${size}` : undefined),
      release: async () => ({ ok: true }),
      device: (_l, store) => {
        order.push('device');
        return new FakeDevice(store, { home: SETTINGS_SNAPSHOT });
      },
      prepareApp: async () => undefined,
      install: async () => {},
      runAgent: async () => ({ status: 'crashed', turns: 0, reason: 'no agent in this test', streamPath: '' }),
      reviewer: async () => ({ problem: 'none' }),
      toolkitEntry: '/x',
      log: () => {},
    };
    const { report } = await runJourneys(config, { journeys: loadJourneys(config).journeys, runId: 'slim-1', replay: 'off' }, deps);
    expect(order).toEqual(['lease slim', 'prepare slim', 'device']);
    expect(report.simulator).toMatchObject({ mode: 'slim', modeWhy: 'test', warmPool: 1 });
    expect(report.notes).toContain('pool note 1');
    expect(report.notes.some((n) => n.startsWith('importing failed: typing may freeze'))).toBe(true);
  });
});

describe('the warm pool', () => {
  it('reads SimLock status and compares it with simulator.warmPool', () => {
    const status = parseWarmTargets(STATUS);
    expect(status.targets).toHaveLength(1);
    const kind = { device: 'iPhone 16', mode: 'slim' as const };
    expect(describeWarmPool(status, kind, 1)).toMatchObject({ ok: true, line: expect.stringContaining('1 ready (learned target of 1)') });
    const two = describeWarmPool(status, kind, 2);
    expect(two.ok).toBe(false);
    expect(two.line).toContain(warmTargetCommand(kind, 2));
    expect(warmTargetCommand(kind, 2)).toBe(`simlock config set warmPool.targets '[{"platform":"ios","model":"iPhone 16","mode":"slim","count":2}]' (then restart the SimLock daemon)`);
    expect(describeWarmPool({ enabled: false, targets: [] }, kind, 1).ok).toBe(false);
    expect(describeWarmPool(status, { ...kind, mode: 'full' }, 1).line).toContain('none yet');
    expect(simlock.warmForget({ device: 'iPhone 16', runtime: 'iOS 26.4', mode: 'slim' }).args).toEqual(['warm', 'forget', 'ios', 'iPhone 16', '26.4', '--mode', 'slim']);
  });

  it('doctor reports the mode and the pool', async () => {
    const r = await simulatorChecks(exec({ 'list runtimes': { stdout: runtimes('26.4') }, 'status --json': { stdout: STATUS } }), { device: 'iPhone 16', warmPool: 1 });
    expect(r.map((x) => x.name)).toEqual(['sim mode', 'warm pool']);
    expect(r[0]?.detail).toContain('slim (iOS 26.4 supports slim');
    expect(r[1]).toMatchObject({ ok: true, detail: expect.stringContaining('1 ready') });
    const down = await simulatorChecks(exec({ 'list runtimes': { stdout: runtimes('26.4') } }), { device: 'iPhone 16', warmPool: 1 });
    expect(down[1]).toMatchObject({ ok: true, warn: true });
  });
});
