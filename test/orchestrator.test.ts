import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionResult } from '../src/agent/session.js';
import { RunStore } from '../src/audit/store.js';
import { loadConfig } from '../src/config/load.js';
import { readRegistry } from '../src/device/leaseRegistry.js';
import type { Lease } from '../src/device/simlock.js';
import { realExec } from '../src/exec.js';
import { loadJourneyFile, loadJourneys } from '../src/journey/load.js';
import { type RunDeps, describePlan, runJourneys } from '../src/run/orchestrator.js';
import { loadToolkitConfig } from '../src/toolkit/config.js';
import { writeToolkitState } from '../src/toolkit/state.js';
import { createToolkit } from '../src/toolkit/tools.js';
import { ABOUT_PAGE, FakeDevice, SETTINGS_SNAPSHOT, tempDir } from './helpers.js';

const CONFIG = `app:
  bundleId: com.apple.Preferences
simulator: { device: "iPhone 16" }
agent: { model: sonnet, maxTurns: 20, timeoutMinutes: 1 }
hooks:
  beforeRun: "echo before > hook-before.txt"
  beforeJourney: "echo $DIEMON_JOURNEY_ID >> hook-journeys.txt"
  afterRun: "echo after > hook-after.txt"
`;

const ABOUT = `id: about
title: About shows name and version
intent: Tap General, then About.
checks:
  - { id: about-name, description: 'The "Name" row is there.', expect: { element: { label: "Name" } } }
  - { id: about-ios, description: 'The "iOS Version" row is there.', expect: { element: { labelPattern: "^iOS Version" } } }
  - { id: host-ok, required: false, description: 'A host command passes.', expect: { command: { run: "test -f hook-before.txt" } } }
  - { id: looks-ok, required: false, description: 'It looks right.', expect: { judged: { question: "Is the About page shown?" } } }
`;

const BROKEN = `id: broken
title: A row that is not there
intent: Look for Bluetooth.
checks:
  - { id: bluetooth-row, description: 'The "Bluetooth" row is there.', expect: { element: { label: "Bluetooth" } } }
`;

/** A scripted stand-in for `claude -p`: it drives the real toolkit in-process with the same calls an agent would make. */
function fakeAgent(holder: { device?: FakeDevice }): RunDeps['runAgent'] {
  return async (o) => {
    const tk = loadToolkitConfig(o.toolkitConfigPath);
    const journey = loadJourneyFile(tk.journeyPath);
    const store = new RunStore(tk.runDir, { journeyId: journey.id });
    const toolkit = createToolkit({ device: holder.device as FakeDevice, store, journey, bundleId: tk.bundleId, neverPress: tk.neverPress, urlSchemes: tk.urlSchemes, logMarks: tk.logMarks, maxCalls: tk.maxCalls, saveState: (s) => writeToolkitState(tk.sessionDir, s) });
    expect(o.prompt).toContain(`"id": "${journey.id}"`);
    await toolkit.call('snapshot', {});
    if (journey.id === 'about') {
      await toolkit.call('press', { target: 'label="General"' });
      await toolkit.call('check', { id: 'about-name' });
      await toolkit.call('check', { id: 'about-ios' });
      await toolkit.call('check', { id: 'looks-ok' });
    } else {
      await toolkit.call('check', { id: 'bluetooth-row' });
      await toolkit.call('note_finding', { title: 'No Bluetooth row', detail: 'The list has no Bluetooth row.', evidenceIds: [] });
    }
    await toolkit.call('finish', { summary: 'done' });
    return { status: 'finished', turns: 6, finishedVia: 'finish', summary: 'done', streamPath: join(o.cwd, 'claude-stream.jsonl') } as SessionResult;
  };
}

function project(): { root: string } {
  const root = tempDir();
  writeFileSync(join(root, 'diemon.config.yaml'), CONFIG);
  mkdirSync(join(root, 'journeys'));
  writeFileSync(join(root, 'journeys', 'about.yaml'), ABOUT);
  writeFileSync(join(root, 'journeys', 'broken.yaml'), BROKEN);
  return { root };
}

function deps(holder: { device?: FakeDevice }, over: Partial<RunDeps> = {}): RunDeps & { released: string[] } {
  const released: string[] = [];
  const lease: Lease = { id: 'lse_test1', udid: 'UDID-1', deviceSet: '/tmp/devices' };
  return {
    released,
    exec: realExec,
    now: () => new Date(),
    lease: async () => lease,
    release: async (l) => {
      released.push(l.id);
      return { ok: true };
    },
    device: (_l, store: RunStore) => {
      holder.device = new FakeDevice(store, { home: SETTINGS_SNAPSHOT, about: ABOUT_PAGE }, { General: 'about' });
      return holder.device;
    },
    prepareApp: async () => {},
    install: async () => {
      throw new Error('a system app is never installed');
    },
    runAgent: fakeAgent(holder),
    reviewer: async () => ({ passed: true, detail: 'judged by a model from the screenshot: the About page is shown' }),
    toolkitEntry: '/nonexistent/toolkit.js',
    log: () => {},
    ...over,
  };
}

describe('runJourneys (fake device and agent)', () => {
  it('runs every journey, writes the reports and a bug draft, and releases the simulator', async () => {
    const { root } = project();
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const holder: { device?: FakeDevice } = {};
    const d = deps(holder);
    const { report, runDir } = await runJourneys(config, { journeys: loadJourneys(config).journeys, runId: 'run-1' }, d);

    expect(report.verdict).toBe('fail');
    expect(report.exitCode).toBe(1);
    const about = report.journeys.find((j) => j.id === 'about');
    expect(about?.verdict).toBe('pass');
    expect(about?.checks.map((c) => [c.id, c.outcome])).toEqual([
      ['about-name', 'pass'],
      ['about-ios', 'pass'],
      ['host-ok', 'pass'],
      ['looks-ok', 'pass'],
    ]);
    expect(about?.checks.find((c) => c.id === 'looks-ok')?.judged).toBe(true);
    const broken = report.journeys.find((j) => j.id === 'broken');
    expect(broken).toMatchObject({ verdict: 'fail', bugs: ['bugs/1.md'] });
    expect(broken?.findings[0]?.title).toBe('No Bluetooth row');

    for (const f of ['run-report.json', 'report.md', 'report.html', 'audit.jsonl', 'bugs/1.md']) expect(existsSync(join(runDir, f))).toBe(true);
    const bug = readFileSync(join(runDir, 'bugs', '1.md'), 'utf8');
    expect(bug).toMatch(/^# A row that is not there: bluetooth-row failed/);
    expect(bug).toMatch(/## Steps\n\nLook for Bluetooth\./);
    expect(bug).toMatch(/!\[screenshot\]\(\.\.\/screenshots\/ev_\d+\.png\)/);
    expect(readFileSync(join(runDir, 'report.md'), 'utf8')).toMatch(/# Diemon run run-1: FAIL/);
    expect(existsSync(join(runDir, 'sessions', 'about', 'toolkit-config.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(runDir, 'sessions', 'about', 'mcp-config.json'), 'utf8')).mcpServers["diemon-toolkit"].args[0]).toBe('/nonexistent/toolkit.js');

    expect(holder.device?.opened).toBe(2);
    expect(holder.device?.closed).toBe(true);
    expect(d.released).toEqual(['lse_test1']);
    expect(readRegistry(root)).toEqual([]);
    expect(readFileSync(join(root, 'hook-journeys.txt'), 'utf8')).toBe('about\nbroken\n');
    expect(existsSync(join(root, 'hook-after.txt'))).toBe(true);
  });

  it('BLOCKS every journey when the simulator cannot be leased, and still runs afterRun', async () => {
    const { root } = project();
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const { report } = await runJourneys(config, { journeys: loadJourneys(config).journeys, runId: 'run-2' }, deps({}, { lease: async () => Promise.reject(new Error('no device type')) }));
    expect(report).toMatchObject({ verdict: 'blocked', exitCode: 3 });
    expect(report.journeys.every((j) => j.verdict === 'blocked' && j.reasons[0]?.includes('no device type'))).toBe(true);
    expect(existsSync(join(root, 'hook-after.txt'))).toBe(true);
  });

  it('BLOCKS when the beforeRun hook fails, without leasing', async () => {
    const { root } = project();
    writeFileSync(join(root, 'diemon.config.yaml'), CONFIG.replace('echo before > hook-before.txt', 'exit 7'));
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    let leased = false;
    const { report } = await runJourneys(config, { journeys: loadJourneys(config).journeys, runId: 'run-3' }, deps({}, { lease: async () => { leased = true; throw new Error('x'); } }));
    expect(report.verdict).toBe('blocked');
    expect(report.journeys[0]?.reasons[0]).toMatch(/hook beforeRun .* exited 7/);
    expect(leased).toBe(false);
  });

  it('is INCONCLUSIVE when the agent stops before reaching a required check', async () => {
    const { root } = project();
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const about = loadJourneys(config).journeys.filter((j) => j.id === 'about');
    const { report } = await runJourneys(config, { journeys: about, runId: 'run-4' }, deps({}, { runAgent: async (o) => ({ status: 'timeout', turns: 3, reason: 'wall clock exceeded', streamPath: join(o.cwd, 's') }) as SessionResult }));
    expect(report).toMatchObject({ verdict: 'inconclusive', exitCode: 5 });
    expect(report.journeys[0]?.reasons[0]).toMatch(/stopped early: wall clock exceeded/);
  });

  it('keeps the simulator with --keep-sim and records it for diemon clean', async () => {
    const { root } = project();
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const d = deps({});
    const { report } = await runJourneys(config, { journeys: loadJourneys(config).journeys.slice(0, 1), keepSim: true, runId: 'run-5' }, d);
    expect(d.released).toEqual([]);
    expect(report.simulator.kept).toBe(true);
    expect(readRegistry(root)).toMatchObject([{ leaseId: 'lse_test1', kept: true }]);
  });

  it('describes a dry run without touching anything', () => {
    const { root } = project();
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const lines = describePlan(config, loadJourneys(config).journeys);
    expect(lines.join('\n')).toMatch(/system app/);
    expect(lines.join('\n')).toMatch(/- about \[active\]/);
  });
});
