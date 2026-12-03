import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runOneShot } from '../src/agent/oneShot.js';
import { StreamInterpreter } from '../src/agent/stream.js';
import { type Usage, addUsage, formatUsage, totalTokens, usageFromResult } from '../src/agent/usage.js';
import { claudeReviewer } from '../src/checks/judged.js';
import { loadConfig } from '../src/config/load.js';
import type { Lease } from '../src/device/simlock.js';
import type { Exec } from '../src/exec.js';
import { loadJourneys } from '../src/journey/load.js';
import { appendCost, costTotals, readCosts } from '../src/run/costs.js';
import { type RunDeps, runJourneys } from '../src/run/orchestrator.js';
import { handler } from '../src/ui/server.js';
import { FakeDevice, SETTINGS_SNAPSHOT, tempDir } from './helpers.js';

const RESULT = { type: 'result', subtype: 'success', is_error: false, result: '{"passed": true, "reason": "ok"}', num_turns: 3, total_cost_usd: 0.0421, usage: { input_tokens: 12, output_tokens: 340, cache_creation_input_tokens: 5000, cache_read_input_tokens: 20000 } };

describe('usage from claude -p', () => {
  it('reads cost, tokens and turns from a result event and adds them up', () => {
    const u = usageFromResult(RESULT) as Usage;
    expect(u).toEqual({ costUsd: 0.0421, inputTokens: 12, outputTokens: 340, cacheCreationTokens: 5000, cacheReadTokens: 20000, turns: 3, calls: 1 });
    expect(usageFromResult({ type: 'result' })).toBeUndefined();
    const sum = addUsage(u, u, undefined);
    expect(sum).toMatchObject({ costUsd: 0.0842, calls: 2, turns: 6 });
    expect(totalTokens(sum)).toBe(2 * 25352);
    expect(formatUsage(sum)).toBe('$0.08, 51k tokens (2 calls)');
    expect(formatUsage(undefined)).toBe('no model calls');
  });

  it('the stream interpreter keeps the usage of the final result', () => {
    const si = new StreamInterpreter({ maxTurns: 5, stuckAfterRepeats: 4, server: 'diemon-toolkit', expectedTools: [] });
    si.line(JSON.stringify(RESULT));
    expect(si.usage?.costUsd).toBe(0.0421);
  });

  it('one-shot calls report their usage, even when the answer is then refused', async () => {
    const cwd = tempDir();
    const fake: Exec = async () => ({ code: 0, stdout: JSON.stringify({ ...RESULT, result: 'not json' }), stderr: '' });
    const seen: Usage[] = [];
    await expect(runOneShot({ prompt: 'p', cwd, exec: fake, onUsage: (u) => seen.push(u) })).rejects.toThrow('no JSON object');
    expect(seen).toHaveLength(1);
    const reviewer = claudeReviewer({ exec: async () => ({ code: 0, stdout: JSON.stringify(RESULT), stderr: '' }) });
    const shot = join(cwd, 's.png');
    writeFileSync(shot, 'png');
    const answer = await reviewer({ question: 'q', description: 'd', screenshotPath: shot, workDir: join(cwd, 'w'), model: 'm' });
    expect(answer).toMatchObject({ passed: true, usage: { costUsd: 0.0421 } });
  });

  it('keeps a ledger per command and serves it to the dashboard', async () => {
    const root = tempDir();
    const u = usageFromResult(RESULT) as Usage;
    appendCost(root, { at: '2026-12-01T00:00:00Z', command: 'author', usage: u, journeys: ['a'] });
    appendCost(root, { at: '2026-12-01T00:01:00Z', command: 'run', runId: 'r1', usage: addUsage(u, u) });
    const entries = readCosts(root);
    expect(entries).toHaveLength(2);
    expect(costTotals(entries).run.costUsd).toBe(0.0842);
    const res = { status: 0, body: '', writeHead(s: number) { this.status = s; }, end(b: string) { this.body = b; } };
    handler({ runsDir: join(root, 'runs'), journeys: () => ({ journeys: [], errors: [] }), costs: () => readCosts(root) })({ method: 'GET', url: '/api/costs' } as never, res as never);
    const body = JSON.parse(res.body) as { totals: Record<string, { costUsd: number }>; recent: { command: string }[] };
    expect(body.totals.author?.costUsd).toBe(0.0421);
    expect(body.recent[0]?.command).toBe('run');
  });
});

describe('cost per run and --max-cost', () => {
  const journey = (id: string): string => `id: ${id}\ntitle: ${id}\nintent: Look. STOP.\nchecks:\n  - { id: c, description: d, expect: { element: { label: "General" } } }\n  - { id: j, required: false, description: d, expect: { judged: { question: "ok?" } } }\n`;

  it('records each journey (agent + judged reviews), sums the run, and stops starting journeys over budget', async () => {
    const root = tempDir();
    writeFileSync(join(root, 'diemon.config.yaml'), 'app: { bundleId: com.apple.Preferences }\nsimulator: { mode: full }\n');
    mkdirSync(join(root, 'journeys'));
    for (const id of ['a1', 'a2', 'a3']) writeFileSync(join(root, 'journeys', `${id}.yaml`), journey(id));
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const lease: Lease = { id: 'lse_c', udid: 'U', deviceSet: '/tmp/c' };
    let device: FakeDevice | undefined;
    const agentUsage: Usage = { costUsd: 0.6, inputTokens: 100, outputTokens: 100, cacheCreationTokens: 0, cacheReadTokens: 800, turns: 4, calls: 1 };
    const reviewUsage: Usage = { costUsd: 0.05, inputTokens: 10, outputTokens: 10, cacheCreationTokens: 0, cacheReadTokens: 0, turns: 1, calls: 1 };
    let agents = 0;
    const deps: RunDeps = {
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      now: () => new Date(),
      lease: async () => lease,
      release: async () => ({ ok: true }),
      device: (_l, store) => {
        device = new FakeDevice(store, { home: SETTINGS_SNAPSHOT });
        return device;
      },
      prepareApp: async () => undefined,
      install: async () => {},
      runAgent: async (o) => {
        agents += 1;
        const { loadToolkitConfig } = await import('../src/toolkit/config.js');
        const { loadJourneyFile } = await import('../src/journey/load.js');
        const { createToolkit } = await import('../src/toolkit/tools.js');
        const { writeToolkitState } = await import('../src/toolkit/state.js');
        const { RunStore } = await import('../src/audit/store.js');
        const tk = loadToolkitConfig(o.toolkitConfigPath);
        const j = loadJourneyFile(tk.journeyPath);
        const toolkit = createToolkit({ device: device as FakeDevice, store: new RunStore(tk.runDir, { journeyId: j.id }), journey: j, bundleId: tk.bundleId, neverPress: [], urlSchemes: [], logMarks: {}, maxCalls: 50, saveState: (s) => writeToolkitState(tk.sessionDir, s) });
        await toolkit.call('check', { id: 'c' });
        await toolkit.call('check', { id: 'j' });
        await toolkit.call('finish', { summary: 's' });
        return { status: 'finished', turns: 4, finishedVia: 'finish', streamPath: '', usage: agentUsage };
      },
      reviewer: async () => ({ passed: true, detail: 'judged: fine', usage: reviewUsage }),
      toolkitEntry: '/x',
      log: () => {},
    };
    const { report, runDir } = await runJourneys(config, { journeys: loadJourneys(config).journeys, runId: 'cost-1', replay: 'off', record: false, maxCostUsd: 1 }, deps);
    expect(agents).toBe(2);
    expect(report.journeys.map((j) => j.verdict)).toEqual(['pass', 'pass', 'blocked']);
    expect(report.journeys[0]?.usage).toMatchObject({ costUsd: 0.65, calls: 2 });
    expect(report.journeys[2]?.reasons[0]).toBe('budget: not started, the run had spent $1.30 of --max-cost $1.00');
    expect(report.usage).toMatchObject({ costUsd: 1.3, calls: 4 });
    expect(report.budget).toEqual({ maxCostUsd: 1, spentUsd: 1.3, stopped: true });
    expect(report.exitCode).toBe(3);
    expect(readCosts(root).at(-1)).toMatchObject({ command: 'run', runId: 'cost-1', usage: { costUsd: 1.3 } });
    const { readFileSync } = await import('node:fs');
    const md = readFileSync(join(runDir, 'report.md'), 'utf8');
    expect(md).toContain('- Cost: $1.30, 2.0k tokens (4 calls); --max-cost $1.00 (reached: the rest were not started)');
    expect(md).toContain('Cost: $0.65');
    expect(readFileSync(join(runDir, 'report.html'), 'utf8')).toContain('Cost: $1.30');
  });
});
