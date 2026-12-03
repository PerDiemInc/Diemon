import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateCommand } from '../src/checks/command.js';
import { evaluateElement } from '../src/checks/element.js';
import { evaluateLog, markLogs, readLogSince } from '../src/checks/log.js';
import { realExec } from '../src/exec.js';
import { ABOUT_PAGE, SETTINGS_SNAPSHOT, snapshotJson, tempDir } from './helpers.js';

const present = (element: Record<string, unknown>) => ({ element, state: 'present' as const });
const absent = (element: Record<string, unknown>) => ({ element, state: 'absent' as const });

describe('element checks', () => {
  it('finds rows of the real Settings snapshot by label, text, identifier and role alias', () => {
    expect(evaluateElement(present({ label: 'General' }), SETTINGS_SNAPSHOT).passed).toBe(true);
    expect(evaluateElement(present({ text: 'Settings', role: 'StaticText' }), SETTINGS_SNAPSHOT).passed).toBe(true);
    expect(evaluateElement(present({ text: 'Settings', role: 'navigation-bar' }), SETTINGS_SNAPSHOT).passed).toBe(true);
    expect(evaluateElement(present({ identifier: 'com.apple.settings.general' }), SETTINGS_SNAPSHOT).passed).toBe(true);
    expect(evaluateElement(present({ labelPattern: '^Apple Intelligence' }), SETTINGS_SNAPSHOT).passed).toBe(true);
    const miss = evaluateElement(present({ label: 'Display & Brightness' }), SETTINGS_SNAPSHOT);
    expect(miss.passed).toBe(false);
    expect(miss.detail).toMatch(/no element matches/);
  });

  it('label matches only the accessibility label, text also matches value and identifier', () => {
    expect(evaluateElement(present({ label: '26.4' }), ABOUT_PAGE).passed).toBe(false);
    expect(evaluateElement(present({ text: '26.4' }), ABOUT_PAGE).passed).toBe(true);
    expect(evaluateElement(present({ label: 'Name' }), ABOUT_PAGE).passed).toBe(true);
    expect(evaluateElement(present({ labelPattern: '^iOS Version' }), ABOUT_PAGE).passed).toBe(true);
  });

  it('never matches the value of a field the agent typed into', () => {
    const typed = snapshotJson([{ type: 'SearchField', kind: 'search', label: 'Search', value: 'Wi-Fi', editable: true }, { type: 'StaticText', kind: 'text', label: 'x' }]);
    expect(evaluateElement(present({ text: 'Wi-Fi' }), typed).passed).toBe(false);
  });

  it('absent passes only on a complete, full snapshot', () => {
    expect(evaluateElement(absent({ label: 'Nope' }), ABOUT_PAGE).passed).toBe(true);
    expect(evaluateElement(absent({ label: 'Name' }), ABOUT_PAGE)).toMatchObject({ passed: false, detail: expect.stringMatching(/should be absent/) });
    expect(evaluateElement(absent({ label: 'Nope' }), snapshotJson([{ type: 'StaticText', label: 'x' }], { truncated: true })).detail).toMatch(/truncated/);
    expect(evaluateElement(absent({ label: 'Nope' }), snapshotJson([{ type: 'StaticText', label: 'x' }], { dropped: 3 })).detail).toMatch(/dropped 3/);
    expect(evaluateElement(absent({ label: 'Nope' }), snapshotJson([{ type: 'Button', kind: 'button', label: 'x' }])).detail).toMatch(/full snapshot/);
  });

  it('selected and enabled flags', () => {
    const s = snapshotJson([{ type: 'Button', label: 'Tab A', selected: true }, { type: 'Button', label: 'Go', enabled: false }]);
    expect(evaluateElement(present({ label: 'Tab A', selected: true }), s).passed).toBe(true);
    expect(evaluateElement(present({ label: 'Go', enabled: true }), s).passed).toBe(false);
    expect(evaluateElement(present({ label: 'Go', enabled: false }), s).passed).toBe(true);
  });

  it('fails (never throws) on unreadable evidence', () => {
    expect(evaluateElement(present({ label: 'A' }), 'not json')).toMatchObject({ passed: false, detail: expect.stringMatching(/unreadable/) });
    expect(evaluateElement(present({ label: 'A' }), JSON.stringify({ success: false }))).toMatchObject({ passed: false });
  });
});

describe('log checks', () => {
  it('counts matches in what the journey wrote, not what was there before', () => {
    const dir = tempDir();
    const file = join(dir, 'api.log');
    writeFileSync(file, 'POST /v1/orders 201\n');
    const marks = markLogs({ api: file });
    appendFileSync(file, 'GET /v1/menu 200\nPOST /v1/orders 201\n');
    const slice = readLogSince(marks.api as { path: string; offset: number });
    expect(slice.text).toBe('GET /v1/menu 200\nPOST /v1/orders 201\n');
    const log = { source: 'api', pattern: 'POST /v1/orders 201', minCount: 1 };
    expect(evaluateLog(log, slice.text).passed).toBe(true);
    expect(evaluateLog({ ...log, minCount: 2 }, slice.text)).toMatchObject({ passed: false, detail: expect.stringMatching(/needed 2/) });
    expect(evaluateLog({ ...log, minCount: 1, maxCount: 0 }, slice.text).passed).toBe(false);
    expect(evaluateLog(log, '').passed).toBe(false);
  });

  it('reads a rotated (shrunk) log from the start and a missing one as empty', () => {
    const dir = tempDir();
    const file = join(dir, 'app.log');
    writeFileSync(file, 'a long first line\n');
    const marks = markLogs({ app: file, missing: join(dir, 'nope.log') });
    writeFileSync(file, 'new\n');
    expect(readLogSince(marks.app as { path: string; offset: number })).toMatchObject({ text: 'new\n', note: expect.stringMatching(/rotated/) });
    expect(readLogSince(marks.missing as { path: string; offset: number }).text).toBe('');
  });

  it('anchors ^ and $ at log lines', () => {
    expect(evaluateLog({ source: 'x', pattern: '^ERROR', minCount: 1 }, 'ok\nERROR boom\n').passed).toBe(true);
  });
});

describe('command checks', () => {
  it('passes on exit 0, fails otherwise, with redacted output', async () => {
    const cwd = tempDir();
    expect(await evaluateCommand(realExec, { run: 'echo ok', timeoutSeconds: 10 }, { cwd })).toMatchObject({ passed: true, detail: expect.stringMatching(/exited 0: ok/) });
    const failed = await evaluateCommand(realExec, { run: 'echo "password=hunter2hunter2"; exit 3', timeoutSeconds: 10 }, { cwd });
    expect(failed.passed).toBe(false);
    expect(failed.detail).toMatch(/exited 3/);
    expect(failed.output).not.toContain('hunter2hunter2');
  });

  it('fails a command that runs past its timeout', async () => {
    const r = await evaluateCommand(realExec, { run: 'sleep 5', timeoutSeconds: 1 }, { cwd: tempDir() });
    expect(r).toMatchObject({ passed: false, detail: expect.stringMatching(/did not finish within 1 s/) });
  });

  it('gets the env it is given', async () => {
    const r = await evaluateCommand(realExec, { run: 'test "$DIEMON_JOURNEY_ID" = demo', timeoutSeconds: 10 }, { cwd: tempDir(), env: { DIEMON_JOURNEY_ID: 'demo' } });
    expect(r.passed).toBe(true);
  });
});
