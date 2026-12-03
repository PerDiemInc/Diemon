import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionResult } from '../src/agent/session.js';
import { RunStore } from '../src/audit/store.js';
import { type ExploreDeps, ExploreError, explorePrompt, exploreApp, validateExploreAnswer } from '../src/commands/explore.js';
import { loadConfig } from '../src/config/load.js';
import { readRegistry } from '../src/device/leaseRegistry.js';
import type { Exec, ExecOptions } from '../src/exec.js';
import { loadJourneyFile } from '../src/journey/load.js';
import { loadToolkitConfig } from '../src/toolkit/config.js';
import { writeToolkitState } from '../src/toolkit/state.js';
import { createToolkit } from '../src/toolkit/tools.js';
import { ABOUT_PAGE, FakeDevice, SETTINGS_SNAPSHOT, tempDir } from './helpers.js';

const ABOUT_JOURNEY = {
  id: 'general-about',
  title: 'General > About shows the iOS version',
  tags: ['explored'],
  intent: '1. Tap "General". Tap "About". Take a snapshot; check about-ios. STOP.',
  checks: [{ id: 'about-ios', required: true, description: 'The iOS Version row shows on About.', expect: { element: { labelPattern: '^iOS Version' }, state: 'present' } }],
};

function setup(replies: unknown[], over: Partial<ExploreDeps> = {}): { root: string; deps: ExploreDeps; prompts: string[]; released: string[]; holder: { device?: FakeDevice; agentPrompt?: string } } {
  const root = tempDir();
  writeFileSync(join(root, 'diemon.config.yaml'), 'app:\n  bundleId: com.apple.Preferences\nsafety:\n  neverPress: ["Sign Out"]\n');
  const prompts: string[] = [];
  const released: string[] = [];
  const holder: { device?: FakeDevice; agentPrompt?: string } = {};
  const exec: Exec = async (cmd, _args, opts?: ExecOptions) => {
    if (cmd !== 'claude') throw new Error(`explore ran ${cmd}`);
    prompts.push(opts?.input ?? '');
    return { code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(replies[prompts.length - 1]) }), stderr: '' };
  };
  const deps: ExploreDeps = {
    exec,
    now: () => new Date('2026-12-01T10:00:00Z'),
    lease: async () => ({ id: 'lse_x', udid: 'UDID-X', deviceSet: '/tmp/devices' }),
    release: async (l) => {
      released.push(l.id);
      return { ok: true };
    },
    device: (_l, store: RunStore) => {
      holder.device = new FakeDevice(store, { home: SETTINGS_SNAPSHOT, about: ABOUT_PAGE }, { General: 'about' });
      return holder.device;
    },
    prepareApp: async () => {},
    install: async () => {},
    // a scripted agent driving the real toolkit, as `claude -p` would
    runAgent: async (o) => {
      holder.agentPrompt = o.prompt;
      const tk = loadToolkitConfig(o.toolkitConfigPath);
      const journey = loadJourneyFile(tk.journeyPath);
      const store = new RunStore(tk.runDir, { journeyId: journey.id });
      const toolkit = createToolkit({ device: holder.device as FakeDevice, store, journey, bundleId: tk.bundleId, neverPress: tk.neverPress, urlSchemes: tk.urlSchemes, logMarks: tk.logMarks, maxCalls: tk.maxCalls, saveState: (s) => writeToolkitState(tk.sessionDir, s) });
      await toolkit.call('snapshot', {});
      await toolkit.call('press', { target: 'label="General"' });
      await toolkit.call('snapshot', {});
      await toolkit.call('note_finding', { title: 'No back label', detail: 'The About page has no back button label.', evidenceIds: [] });
      await toolkit.call('finish', { summary: 'SCREENS: Settings; General ("About"). FLOWS: General > About shows "iOS Version".' });
      return { status: 'finished', turns: 5, finishedVia: 'finish', summary: 'done', streamPath: join(o.cwd, 'claude-stream.jsonl') } as SessionResult;
    },
    toolkitEntry: '/nonexistent/toolkit.js',
    log: () => {},
    ...over,
  };
  return { root, deps, prompts, released, holder };
}

describe('diemon explore (fake device, agent and claude)', () => {
  it('explores with the toolkit, then drafts an app map and journeys from what it saw', async () => {
    const { root, deps, prompts, released, holder } = setup([{ appMap: '## Screens\n- Settings\n- General > About', journeys: [ABOUT_JOURNEY, { ...ABOUT_JOURNEY, id: 'taken' }], notes: ['Check the About label.'] }]);
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const r = await exploreApp(config, { minutes: 3, existingIds: [] }, deps);

    expect(holder.agentPrompt).toContain('Do not call check');
    expect(holder.agentPrompt).toContain('about 3 minutes');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('SCREENS: Settings; General');
    expect(prompts[0]).toContain('"iOS Version"');
    expect(prompts[0]).toContain('No back label');
    expect(r.written).toEqual(['journeys/general-about.yaml', 'journeys/taken.yaml']);
    expect(loadJourneyFile(join(root, 'journeys', 'general-about.yaml'))).toMatchObject({ status: 'draft', tags: ['explored'] });
    expect(readFileSync(join(root, 'journeys', 'general-about.yaml'), 'utf8')).toContain('# Drafted by `diemon explore`');
    expect(readFileSync(join(root, '.diemon', 'app-map.md'), 'utf8')).toMatch(/# App map: com\.apple\.Preferences[\s\S]*General > About[\s\S]*## Findings\n\n- No back label/);
    expect(r.findings).toBe(1);
    expect(released).toEqual(['lse_x']);
    expect(holder.device?.closed).toBe(true);
    expect(readRegistry(root)).toEqual([]);
  });

  it('retries the drafts once, and releases the simulator when the session fails', async () => {
    const bad = { appMap: '', journeys: [{ ...ABOUT_JOURNEY, intent: 'Look around.' }] };
    const { root, deps, prompts } = setup([bad, bad]);
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    await expect(exploreApp(config, { minutes: 2, existingIds: [] }, deps)).rejects.toThrow(/invalid twice/);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toMatch(/appMap[\s\S]*never named in the intent/);
    expect(existsSync(join(root, 'journeys'))).toBe(false);

    const failing = setup([], { runAgent: async () => Promise.reject(new Error('claude crashed')) });
    const config2 = loadConfig(join(failing.root, 'diemon.config.yaml'));
    await expect(exploreApp(config2, { minutes: 1, existingIds: [] }, failing.deps)).rejects.toThrow(ExploreError);
    expect(failing.released).toEqual(['lse_x']);
    expect(failing.prompts).toHaveLength(0);
  });

  it('keeps existing ids free and the prompt safe', () => {
    expect(validateExploreAnswer({ appMap: 'x', journeys: [ABOUT_JOURNEY] }, { config: { logs: {}, signIn: undefined }, existingIds: ['general-about'] })).toMatchObject({ problems: [expect.stringMatching(/already taken/)] });
    const prompt = explorePrompt({ bundleId: 'com.example.app', minutes: 10, focus: 'search' });
    expect(prompt).toContain('focusing on: search');
    expect(prompt).toMatch(/Never complete a purchase, payment/);
    expect(prompt).not.toMatch(/\bcheck,/);
  });
});
