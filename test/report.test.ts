import { describe, expect, it } from 'vitest';
import { parseJourney } from '../src/journey/load.js';
import type { RunReport } from '../src/report/model.js';
import { describeExpect, renderBug, renderHtml, renderMarkdown } from '../src/report/render.js';

const report: RunReport = {
  version: 1,
  tool: { name: 'diemon', version: '0.1.0' },
  runId: '20260101-120000-abc123',
  startedAt: '2026-01-01T12:00:00.000Z',
  finishedAt: '2026-01-01T12:01:00.000Z',
  durationMs: 60_000,
  app: { bundleId: 'com.example.app', install: 'installed' },
  simulator: { device: 'iPhone 16', leaseId: 'lse_1', udid: 'U' },
  agent: { model: 'sonnet', judgeModel: 'sonnet' },
  verdict: 'fail',
  exitCode: 1,
  notes: [],
  journeys: [
    {
      id: 'checkout',
      title: 'Checkout <script>alert(1)</script>',
      file: 'journeys/checkout.yaml',
      intent: '1. Tap Cart.',
      tags: [],
      start: 'fresh',
      verdict: 'fail',
      reasons: ['required check total failed: no element matches {"label":"Total | $5"}'],
      startedAt: '2026-01-01T12:00:00.000Z',
      durationMs: 30_000,
      session: { status: 'finished', turns: 9, summary: 'I saw the cart.' },
      checks: [
        { id: 'total', kind: 'element', required: true, description: 'Total shows', outcome: 'fail', detail: 'no element matches {"label":"Total | $5"}', evidenceIds: ['ev_3'], judged: false, attempts: 1 },
        { id: 'pretty', kind: 'judged', required: false, description: 'Looks right', outcome: 'pass', detail: 'judged by a model: fine', evidenceIds: ['ev_4'], judged: true, attempts: 1 },
      ],
      findings: [{ title: 'Total missing', detail: 'No total row.', evidenceIds: ['ev_4'] }],
      uxNotes: [{ screen: 'Cart', sentiment: 'problem', observation: 'Tiny text', evidenceIds: ['ev_4'] }],
      evidencePaths: { ev_3: 'snapshots/ev_3.json', ev_4: 'screenshots/ev_4.png', ev_5: 'screenshots/ev_5.png' },
      finalScreenshot: 'screenshots/ev_6.png',
      failureScreenshots: { total: 'ev_5' },
      bugs: ['bugs/1.md'],
      refusals: 1,
      toolCalls: 12,
    },
  ],
};

describe('report rendering', () => {
  it('markdown lists verdicts, checks, evidence links, bugs and findings', () => {
    const md = renderMarkdown(report);
    expect(md).toMatch(/^# Diemon run 20260101-120000-abc123: FAIL/);
    expect(md).toContain('| total | element | yes | **FAIL** | no element matches {"label":"Total \\| $5"} | [ev_3](snapshots/ev_3.json) |');
    expect(md).toContain('| pretty | judged (judged) | no | **PASS** |');
    expect(md).toContain('- [bugs/1.md](bugs/1.md)');
    expect(md).toContain("Agent's summary (not a verdict): I saw the cart.");
  });

  it('html is self-contained, escapes everything, and links screenshots relatively', () => {
    const html = renderHtml(report);
    expect(html).not.toContain('<script>');
    expect(html).toContain('Checkout &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<img src="screenshots/ev_5.png"');
    expect(html).toContain('href="bugs/1.md"');
    expect(html).not.toMatch(/<link|https?:\/\//);
  });

  it('a bug draft has title, steps, expected, actual and screenshot', () => {
    const journey = parseJourney('id: checkout\ntitle: Checkout\nintent: "1. Tap Cart."\nchecks:\n  - { id: total, description: Total shows, expect: { element: { label: Total } } }\n', 'checkout.yaml');
    const check = journey.checks[0] as (typeof journey.checks)[number];
    const md = renderBug({ journey, check, result: report.journeys[0]?.checks[0] as never, screenshot: 'screenshots/ev_5.png', runId: 'r1', bundleId: 'com.example.app', device: 'iPhone 16' });
    expect(md).toMatch(/^# Checkout: total failed/);
    expect(md).toMatch(/## Steps\n\n1\. Tap Cart\./);
    expect(md).toMatch(/## Expected\n\nTotal shows\n\n\(an element with label "Total" is present\)/);
    expect(md).toMatch(/## Actual\n\nno element matches/);
    expect(md).toContain('![screenshot](../screenshots/ev_5.png)');
  });

  it('describes every kind of expectation', () => {
    expect(describeExpect({ expect: { log: { source: 'api', pattern: 'POST', minCount: 2 } } })).toBe('log "api" matches /POST/ at least 2 times');
    expect(describeExpect({ expect: { command: { run: './x.sh', timeoutSeconds: 30 } } })).toBe('`./x.sh` exits 0');
    expect(describeExpect({ expect: { judged: { question: 'Blue?' } } })).toMatch(/Blue\?/);
  });
});
