import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../src/audit/store.js';
import { markLogs } from '../src/checks/log.js';
import { parseJourney } from '../src/journey/load.js';
import { createToolkit } from '../src/toolkit/tools.js';
import { ABOUT_PAGE, FakeDevice, SETTINGS_SNAPSHOT, snapshotJson, tempDir } from './helpers.js';

const journey = parseJourney(
  `id: demo
title: Demo
intent: x
checks:
  - { id: about-name, description: d, expect: { element: { label: "Name" } } }
  - { id: typed, description: d, expect: { element: { text: "hello world" } } }
  - { id: api, description: d, expect: { log: { source: api, pattern: "POST /orders 201" } } }
  - { id: cmd, required: false, description: d, expect: { command: { run: "true" } } }
  - { id: look, required: false, description: d, expect: { judged: { question: "blue?" } } }
`,
  'demo.yaml',
);

function setup(screens: Record<string, string> = { home: SETTINGS_SNAPSHOT, about: ABOUT_PAGE }) {
  const dir = tempDir();
  const store = new RunStore(dir, { journeyId: 'demo' });
  const device = new FakeDevice(store, screens, { General: 'about' });
  const logFile = join(dir, 'api.log');
  writeFileSync(logFile, 'POST /orders 201 (before the journey)\n');
  const saved: unknown[] = [];
  const toolkit = createToolkit({
    device,
    store,
    journey,
    bundleId: 'com.apple.Preferences',
    neverPress: ['Pay', 'Apple Account'],
    urlSchemes: ['prefs'],
    logMarks: markLogs({ api: logFile }),
    maxCalls: 30,
    saveState: (s) => saved.push(structuredClone(s)),
    sleep: async () => {},
  });
  return { toolkit, device, store, logFile, saved };
}

describe('toolkit', () => {
  it('lists its tools with JSON schemas', () => {
    const { toolkit } = setup();
    expect(toolkit.tools.map((t) => t.name)).toEqual(['snapshot', 'screenshot', 'press', 'type', 'scroll', 'swipe', 'back', 'wait', 'relaunch_app', 'open_deep_link', 'check', 'note_finding', 'note_ux', 'finish']);
    expect(toolkit.tools.find((t) => t.name === 'press')?.jsonSchema).toMatchObject({ type: 'object', required: ['target'] });
  });

  it('drives the app and records an element check evaluated by code', async () => {
    const { toolkit, device } = setup();
    expect((await toolkit.call('snapshot', {})).text).toMatch(/@e17 \[button\] "General"/);
    await toolkit.call('press', { target: '@e17' });
    expect(device.pressed).toEqual(['@e17']);
    device.screen = 'about';
    const r = await toolkit.call('check', { id: 'about-name' });
    expect(r.text).toMatch(/check about-name: PASS/);
    expect(toolkit.state().checks).toMatchObject([{ id: 'about-name', kind: 'element', passed: true }]);
  });

  it('takes a screenshot for a failed required check', async () => {
    const { toolkit } = setup();
    const r = await toolkit.call('check', { id: 'about-name' });
    expect(r.text).toMatch(/FAIL[\s\S]*A screenshot was stored as ev_\d+/);
    expect(toolkit.state().screenshots).toMatchObject([{ checkId: 'about-name' }]);
  });

  it('refuses neverPress labels, unknown refs, and records the refusal', async () => {
    const { toolkit, device } = setup();
    await toolkit.call('snapshot', {});
    const r = await toolkit.call('press', { target: '@e7' });
    expect(r).toMatchObject({ isError: true, text: expect.stringMatching(/neverPress/) });
    expect((await toolkit.call('press', { target: 'label="Pay now"' })).isError).toBe(true);
    expect((await toolkit.call('press', { target: '@e999' })).text).toMatch(/take a snapshot/i);
    expect(device.pressed).toEqual([]);
    expect(toolkit.state().refusals).toHaveLength(3);
  });

  it('refuses a check another app is in front of, and one a system alert covers', async () => {
    const { toolkit } = setup({ home: snapshotJson([{ type: 'Button', label: 'Name' }], { app: 'com.apple.springboard' }) });
    expect((await toolkit.call('check', { id: 'about-name' })).text).toMatch(/app in front is com\.apple\.springboard/);
    const alert = setup({ home: snapshotJson([{ type: 'Alert', kind: 'alert', label: 'Allow tracking?' }, { type: 'StaticText', label: 'Name' }]) });
    expect((await alert.toolkit.call('check', { id: 'about-name' })).text).toMatch(/system alert/);
    expect(alert.toolkit.state().checks).toEqual([]);
  });

  it('never echoes typed text and refuses a check typing could satisfy', async () => {
    const { toolkit, store } = setup({ home: snapshotJson([{ type: 'StaticText', kind: 'text', label: 'hello world' }]) });
    const r = await toolkit.call('type', { target: 'label="Search"', text: 'hello world' });
    expect(r.text).toBe('Typed 11 characters into label="Search".\n(no screen changes reported; take a snapshot to see the screen)');
    expect((await toolkit.call('check', { id: 'typed' })).text).toMatch(/text you typed/);
    const audit = (await import('node:fs')).readFileSync(join(store.dir, 'audit.jsonl'), 'utf8');
    expect(audit).not.toContain('hello world');
  });

  it('evaluates a log check over what the journey wrote, and leaves command checks to Diemon', async () => {
    const { toolkit, logFile } = setup();
    expect((await toolkit.call('check', { id: 'api' })).text).toMatch(/check api: FAIL/);
    appendFileSync(logFile, 'POST /orders 201\n');
    expect((await toolkit.call('check', { id: 'api' })).text).toMatch(/check api: PASS/);
    expect((await toolkit.call('check', { id: 'cmd' })).text).toMatch(/after you finish/);
    expect((await toolkit.call('check', { id: 'look' })).text).toMatch(/PENDING REVIEW/);
  });

  it('opens deep links only to the app own schemes', async () => {
    const { toolkit } = setup();
    expect((await toolkit.call('open_deep_link', { url: 'https://example.com' })).text).toMatch(/not one of the app's own schemes/);
    expect((await toolkit.call('open_deep_link', { url: 'prefs:root=General' })).isError).toBeUndefined();
    expect((await toolkit.call('open_deep_link', { url: 'prefs://a b' })).text).toMatch(/whitespace/);
  });

  it('validates input, caps checks per id and calls, and stops after finish', async () => {
    const { toolkit, saved } = setup();
    expect((await toolkit.call('press', { target: '-rf' })).text).toMatch(/invalid input/);
    expect((await toolkit.call('nope', {})).text).toMatch(/unknown tool/);
    expect((await toolkit.call('check', { id: 'zzz' })).text).toMatch(/unknown check id/);
    for (let i = 0; i < 3; i += 1) await toolkit.call('check', { id: 'about-name' });
    expect((await toolkit.call('check', { id: 'about-name' })).text).toMatch(/already has 3 results/);
    expect((await toolkit.call('finish', { summary: 'done' })).text).toMatch(/finished/);
    expect((await toolkit.call('snapshot', {})).text).toMatch(/finished/);
    expect(toolkit.state().finished).toEqual({ summary: 'done' });
    expect(saved.length).toBe(toolkit.state().callCount);
  });
});
