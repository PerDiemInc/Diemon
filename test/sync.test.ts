import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/cliArgs.js';
import { SyncError, readState, syncJourneys, validateSyncAnswer } from '../src/commands/sync.js';
import { loadConfig } from '../src/config/load.js';
import { type Exec, type ExecOptions, realExec } from '../src/exec.js';
import { loadJourneyFile, loadJourneys, proposedEdits } from '../src/journey/load.js';
import { tempDir } from './helpers.js';

const CHECKOUT = `id: checkout
title: A guest checks out
status: active
intent: |-
  1. Tap "Cart". Tap "Checkout". Take a snapshot; check confirm-shown. STOP.
checks:
  - { id: confirm-shown, description: 'The confirmation shows.', expect: { element: { label: "Order placed" } } }
`;

const EDITED = {
  id: 'checkout',
  title: 'A guest checks out',
  intent: '1. Tap "Cart". Tap "Pay now". Take a snapshot; check confirm-shown. STOP.',
  checks: [{ id: 'confirm-shown', required: true, description: 'The confirmation shows.', expect: { element: { label: 'Order placed' }, state: 'present' } }],
};

const NEW = {
  id: 'apple-pay-sheet',
  title: 'The Pay now button opens the payment sheet',
  intent: '1. Tap "Cart". Take a snapshot; check pay-now-shown. STOP.',
  checks: [{ id: 'pay-now-shown', required: true, description: 'Pay now shows on the cart.', expect: { element: { label: 'Pay now' }, state: 'present' } }],
};

const ANSWER = {
  summary: 'The checkout button was renamed.',
  affected: [{ id: 'checkout', why: 'the button it taps was renamed' }, { id: 'ghost', why: 'x' }],
  edits: [{ id: 'checkout', why: '"Checkout" is now "Pay now"', journey: EDITED }],
  newJourneys: [{ why: 'the cart shows Pay now', journey: NEW }],
  notes: ['Confirm the label "Pay now".'],
};

const git = async (repo: string, ...args: string[]): Promise<string> => {
  const r = await realExec('git', ['-C', repo, '-c', 'user.name=Diemon Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

/** An app repo with a Diemon project in it: one commit with "Checkout", one that renames it. */
async function repo(): Promise<string> {
  const root = tempDir();
  await git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'diemon.config.yaml'), 'app:\n  bundleId: com.example.shop\n');
  mkdirSync(join(root, 'journeys'));
  writeFileSync(join(root, 'journeys', 'checkout.yaml'), CHECKOUT);
  mkdirSync(join(root, 'Sources'));
  writeFileSync(join(root, 'Sources', 'CartView.swift'), 'Button("Checkout") { checkout() }\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-q', '-m', 'cart screen');
  writeFileSync(join(root, 'Sources', 'CartView.swift'), 'Button("Pay now") { checkout() }\n');
  await git(root, 'commit', '-q', '-am', 'rename checkout button');
  return root;
}

/** Real git; a fake `claude` that answers each call with the next reply. */
function fakes(replies: unknown[]): { exec: Exec; prompts: string[] } {
  const prompts: string[] = [];
  const exec: Exec = async (cmd, args, opts?: ExecOptions) => {
    if (cmd !== 'claude') return realExec(cmd, args, opts);
    prompts.push(opts?.input ?? '');
    const reply = replies[prompts.length - 1];
    return { code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(reply) }), stderr: '' };
  };
  return { exec, prompts };
}

describe('diemon sync', () => {
  it('flags affected journeys, proposes edits next to the original, drafts new journeys and records the sync point', async () => {
    const root = await repo();
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const { journeys } = loadJourneys(config);
    const { exec, prompts } = fakes([ANSWER]);
    const r = await syncJourneys({ config, journeys, exec, now: () => new Date('2026-12-01T10:00:00Z') });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('rename checkout button');
    expect(prompts[0]).toContain('+Button("Pay now")');
    expect(prompts[0]).toContain('"id":"checkout"');
    expect(r.plan.affected.map((a) => a.id)).toEqual(['checkout']);
    expect(r.plan.notes).toContain('ignored an affected journey that does not exist: ghost');
    expect(r.runnable).toEqual(['checkout']);
    expect(r.written).toEqual(['journeys/apple-pay-sheet.yaml', 'journeys/checkout.proposed.yaml']);

    // the original is untouched; the proposal keeps its status; the new journey is a draft
    expect(readFileSync(join(root, 'journeys', 'checkout.yaml'), 'utf8')).toBe(CHECKOUT);
    const proposal = readFileSync(join(root, 'journeys', 'checkout.proposed.yaml'), 'utf8');
    expect(proposal).toContain('Tap "Pay now"');
    expect(proposal).toContain('status: active');
    expect(proposal).toContain('# Proposed by `diemon sync`');
    expect(loadJourneyFile(join(root, 'journeys', 'apple-pay-sheet.yaml'))).toMatchObject({ status: 'draft' });
    expect(loadJourneys(config)).toMatchObject({ errors: [] });
    expect(proposedEdits(config)).toEqual(['checkout.proposed.yaml']);

    const head = await git(root, 'rev-parse', 'HEAD');
    expect(readState(root).sync).toMatchObject({ lastCommit: head, repo: root });
    expect(r.reportFile).toBe('.diemon/sync/2026-12-01T10-00-00-000Z.md');
    expect(readFileSync(join(root, r.reportFile), 'utf8')).toMatch(/## Proposed edits \(1\)\n- `journeys\/checkout\.proposed\.yaml`/);

    // nothing new: no model call
    const again = fakes([]);
    expect(await syncJourneys({ config, journeys, exec: again.exec })).toMatchObject({ upToDate: true });
    expect(again.prompts).toHaveLength(0);
  });

  it('--since diffs from a ref; an answer invalid twice writes nothing and keeps the sync point', async () => {
    const root = await repo();
    const config = loadConfig(join(root, 'diemon.config.yaml'));
    const { journeys } = loadJourneys(config);
    const bad = { affected: [], edits: [{ id: 'nope', journey: {} }] };
    const { exec, prompts } = fakes([bad, bad]);
    await expect(syncJourneys({ config, journeys, exec, since: 'HEAD~1' })).rejects.toThrow(SyncError);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('since HEAD~1: 1 commit(s)');
    expect(prompts[0]).not.toContain('cart screen');
    expect(prompts[1]).toContain('nope is not an existing journey');
    expect(readState(root)).toEqual({});
    expect(existsSync(join(root, '.diemon', 'sync'))).toBe(false);
    expect(readdirSync(join(root, 'journeys'))).toEqual(['checkout.yaml']);
    await expect(syncJourneys({ config, journeys, exec, since: '--output=x' })).rejects.toThrow(/must be a git ref/);
  });

  it('validates edits against the original id and status, and new journeys against existing ids', () => {
    const journeys = [{ ...loadJourneyFileFromText(), status: 'quarantined' as const }];
    const config = { logs: {}, signIn: undefined };
    const r = validateSyncAnswer({ edits: [{ id: 'checkout', journey: { ...EDITED, id: 'other' } }] }, { config, journeys });
    expect(r).toMatchObject({ edits: [{ journey: { id: 'checkout', status: 'quarantined' } }], affected: [{ id: 'checkout' }] });
    expect(validateSyncAnswer({ newJourneys: [{ journey: { ...NEW, id: 'checkout' } }] }, { config, journeys })).toMatchObject({ problems: [expect.stringMatching(/already taken/)] });
    expect(validateSyncAnswer({ affected: 'all' }, { config, journeys })).toMatchObject({ problems: [expect.stringMatching(/must be a list/)] });
  });

  it('parses `diemon sync` and `diemon explore` arguments', () => {
    expect(parseArgs(['sync', '--repo', '../app', '--since', 'origin/main', '--run'])).toMatchObject({ command: 'sync', repo: '../app', since: 'origin/main', run: true });
    expect(parseArgs(['explore', '--minutes', '5', '--focus', 'search'])).toMatchObject({ command: 'explore', minutes: 5, focus: 'search' });
    expect(() => parseArgs(['explore', '--minutes', '0'])).toThrow(/--minutes/);
    expect(() => parseArgs(['run', '--run'])).toThrow(/does not apply/);
  });
});

function loadJourneyFileFromText(): ReturnType<typeof loadJourneyFile> {
  const dir = tempDir();
  writeFileSync(join(dir, 'checkout.yaml'), CHECKOUT);
  return loadJourneyFile(join(dir, 'checkout.yaml'));
}
