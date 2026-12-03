import { describe, expect, it } from 'vitest';
import { RunStore } from '../src/audit/store.js';
import { parseJourney } from '../src/journey/load.js';
import { type CheckResult, finalizeChecks, journeyVerdict, runVerdict } from '../src/run/verdict.js';
import type { RecordedCheck } from '../src/toolkit/state.js';
import { ABOUT_PAGE, snapshotJson, tempDir } from './helpers.js';

const journey = parseJourney(
  `id: demo
title: Demo
intent: x
checks:
  - { id: name, description: d, expect: { element: { label: "Name" } } }
  - { id: ios, description: d, expect: { element: { labelPattern: "^iOS Version" } } }
  - { id: opt, required: false, description: d, expect: { element: { label: "Nope" } } }
  - { id: cmd, required: false, description: d, expect: { command: { run: "true" } } }
  - { id: look, required: false, description: d, expect: { judged: { question: "blue?" } } }
`,
  'demo.yaml',
);

const at = '2026-01-01T00:00:00.000Z';
const rec = (id: string, evidenceIds: string[], passed: boolean | null = true, kind: RecordedCheck['kind'] = 'element'): RecordedCheck => ({ id, kind, evidenceIds, passed, detail: 'claimed', at });

describe('finalizeChecks', () => {
  it('re-evaluates from evidence and ignores what the toolkit claimed', () => {
    const store = new RunStore(tempDir());
    const about = store.evidence.put('snapshot', ABOUT_PAGE);
    const results = finalizeChecks(journey, [rec('name', [about.id], false), rec('opt', [about.id], true)], store.evidence, 'com.apple.Preferences');
    expect(results.find((r) => r.id === 'name')?.outcome).toBe('pass');
    expect(results.find((r) => r.id === 'opt')?.outcome).toBe('fail');
    expect(results.find((r) => r.id === 'ios')?.outcome).toBe('not-checked');
    expect(results.find((r) => r.id === 'cmd')?.outcome).toBe('not-checked');
    expect(results.find((r) => r.id === 'look')).toMatchObject({ outcome: 'not-checked', judged: true });
  });

  it('the latest countable result wins; unknown, wrong-kind and other-app evidence does not count', () => {
    const store = new RunStore(tempDir());
    const empty = store.evidence.put('snapshot', snapshotJson([{ type: 'StaticText', label: 'x' }]));
    const about = store.evidence.put('snapshot', ABOUT_PAGE);
    const otherApp = store.evidence.put('snapshot', snapshotJson([{ type: 'Button', label: 'Name' }], { app: 'com.apple.springboard' }));
    const log = store.evidence.put('log', 'Name');
    const results = finalizeChecks(
      journey,
      [rec('name', [empty.id]), rec('name', [about.id]), rec('ios', [about.id]), rec('ios', [otherApp.id]), rec('ios', ['ev_999']), rec('ios', [log.id])],
      store.evidence,
      'com.apple.Preferences',
    );
    expect(results.find((r) => r.id === 'name')).toMatchObject({ outcome: 'pass', attempts: 2 });
    expect(results.find((r) => r.id === 'ios')).toMatchObject({ outcome: 'pass', evidenceIds: [about.id] });
  });

  it('takes command results and judged reviews from after the session', () => {
    const store = new RunStore(tempDir());
    const shot = store.evidence.put('screenshot', Buffer.from('png'));
    const results = finalizeChecks(journey, [rec('look', [shot.id], null, 'judged')], store.evidence, 'com.apple.Preferences', {
      cmd: { outcome: { passed: false, detail: 'exited 1' }, evidenceIds: [] },
    });
    expect(results.find((r) => r.id === 'cmd')?.outcome).toBe('fail');
    expect(results.find((r) => r.id === 'look')?.outcome).toBe('pending');
  });
});

const result = (id: string, required: boolean, outcome: CheckResult['outcome']): CheckResult => ({ id, kind: 'element', required, description: '', outcome, detail: outcome, evidenceIds: [], judged: false, attempts: 1 });

describe('journeyVerdict', () => {
  const done = { finished: true };
  it('PASS when every required check passed, even with an optional failure (listed)', () => {
    expect(journeyVerdict([result('a', true, 'pass'), result('b', false, 'fail')], done)).toEqual({ verdict: 'pass', reasons: ['optional check b failed (does not change the verdict)'] });
  });
  it('FAIL beats INCONCLUSIVE', () => {
    expect(journeyVerdict([result('a', true, 'fail'), result('b', true, 'not-checked')], { finished: false }).verdict).toBe('fail');
  });
  it('INCONCLUSIVE when a required check is undecided or the agent stopped early', () => {
    expect(journeyVerdict([result('a', true, 'not-checked')], done).verdict).toBe('inconclusive');
    expect(journeyVerdict([result('a', true, 'pending')], done).reasons[0]).toMatch(/not reviewed/);
    expect(journeyVerdict([result('a', true, 'pass')], { finished: false, reason: 'timeout' })).toEqual({ verdict: 'inconclusive', reasons: ['the agent stopped early: timeout'] });
  });
  it('BLOCKED when setup failed', () => {
    expect(journeyVerdict([result('a', true, 'pass')], done, 'no simulator')).toEqual({ verdict: 'blocked', reasons: ['no simulator'] });
  });
});

describe('runVerdict', () => {
  it('is the worst journey: blocked > fail > inconclusive > pass', () => {
    expect(runVerdict(['pass', 'pass'])).toBe('pass');
    expect(runVerdict(['pass', 'inconclusive'])).toBe('inconclusive');
    expect(runVerdict(['inconclusive', 'fail', 'pass'])).toBe('fail');
    expect(runVerdict(['fail', 'blocked'])).toBe('blocked');
    expect(runVerdict([])).toBe('inconclusive');
  });
});
