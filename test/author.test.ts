import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/cliArgs.js';
import { AuthorError, authorJourney, authorPrompt, slugify, validateDraft } from '../src/commands/author.js';
import { parseConfig } from '../src/config/load.js';
import type { Exec, ExecOptions } from '../src/exec.js';
import { loadJourneyFile } from '../src/journey/load.js';
import { tempDir } from './helpers.js';

const GOOD = {
  journey: {
    id: 'wifi-toggle',
    title: 'Wi-Fi settings open from the main list',
    status: 'active',
    start: 'fresh',
    tags: ['smoke'],
    intent: '1. Take a snapshot.\n2. Tap "Wi-Fi". Take a snapshot; check wifi-title.\n3. STOP.',
    checks: [{ id: 'wifi-title', required: true, description: 'On the Wi-Fi page, its title shows.', expect: { element: { text: 'Wi-Fi', role: 'StaticText' }, state: 'present' } }],
  },
  notes: ['The label "Wi-Fi" is a guess; confirm it on screen.'],
};

/** A fake `claude -p` that answers each call with the next reply, and records every call. */
function fakeClaude(replies: unknown[]): { exec: Exec; calls: { cmd: string; args: string[]; opts?: ExecOptions }[] } {
  const calls: { cmd: string; args: string[]; opts?: ExecOptions }[] = [];
  const exec: Exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, ...(opts === undefined ? {} : { opts }) });
    const reply = replies[calls.length - 1];
    const result = typeof reply === 'string' ? reply : JSON.stringify(reply);
    return { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }), stderr: '' };
  };
  return { exec, calls };
}

function project(extra = ''): ReturnType<typeof parseConfig> {
  const dir = tempDir();
  const file = join(dir, 'diemon.config.yaml');
  writeFileSync(file, `app:\n  bundleId: com.apple.Preferences\n${extra}`);
  return parseConfig(readFileSync(file, 'utf8'), file);
}

describe('diemon author', () => {
  it('drafts a valid journey with one tool-less claude -p call and never touches a device', async () => {
    const config = project();
    const { exec, calls } = fakeClaude([GOOD]);
    const r = await authorJourney({ description: 'Open Wi-Fi from Settings and see its page', config, exec });
    expect(r.attempts).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls.every((c) => c.cmd === 'claude')).toBe(true);
    const args = calls[0]?.args ?? [];
    expect(args.slice(0, 3)).toEqual(['-p', '--output-format', 'json']);
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).not.toContain('--mcp-config');
    expect(args).toContain('--model');
    expect(calls[0]?.opts?.input).toContain('Open Wi-Fi from Settings');

    expect(r.file).toBe(join(config.root, 'journeys', 'wifi-toggle.yaml'));
    const text = readFileSync(r.file, 'utf8');
    expect(text.split('\n')[0]).toBe('# yaml-language-server: $schema=https://unpkg.com/diemon/schemas/journey.schema.json');
    expect(text).toContain('# Review: The label "Wi-Fi" is a guess');
    expect(text).toContain('expect: { element: { text: Wi-Fi, role: StaticText }, state: present }');
    const loaded = loadJourneyFile(r.file);
    expect(loaded).toMatchObject({ id: 'wifi-toggle', status: 'draft', checks: [{ id: 'wifi-title' }] });
    expect(loaded.intent).toBe(GOOD.journey.intent);
  });

  it('retries once with the problems when the first answer is invalid', async () => {
    const config = project();
    const bad = { journey: { ...GOOD.journey, checks: [{ ...GOOD.journey.checks[0], expect: { element: {} } }] } };
    const { exec, calls } = fakeClaude(['Sure! Here is a journey.', GOOD]);
    const r = await authorJourney({ description: 'wifi', config, exec, id: 'wifi' });
    expect(r.attempts).toBe(2);
    expect(r.journey.id).toBe('wifi');
    expect(calls[1]?.opts?.input).toContain('Your previous answer was rejected');

    const twice = fakeClaude([bad, bad]);
    await expect(authorJourney({ description: 'wifi', config: project(), exec: twice.exec })).rejects.toThrow(AuthorError);
    expect(twice.calls).toHaveLength(2);
    expect(twice.calls[1]?.opts?.input).toMatch(/at least one of text, label/);
  });

  it('writes nothing when both answers are invalid', async () => {
    const config = project();
    const { exec } = fakeClaude([{ nope: true }, { journey: { id: 'x' } }]);
    await expect(authorJourney({ description: 'anything', config, exec })).rejects.toThrow(/invalid twice, so nothing was written/);
    expect(existsSync(join(config.root, 'journeys'))).toBe(false);
  });

  it('rejects command checks, unknown log sources, signed-in without a macro and checks the intent never names', () => {
    const config = project('logs:\n  api: ./api.log\n');
    const o = { config, fallbackId: 'x' };
    const withCheck = (check: object, extra: object = {}): Record<string, unknown> => ({ journey: { ...GOOD.journey, ...extra, checks: [{ id: 'wifi-title', required: true, description: 'd', expect: check }] } });
    expect(validateDraft(withCheck({ command: { run: 'rm -rf /' } }), o)).toMatchObject({ problems: [expect.stringMatching(/command checks are not drafted/)] });
    expect(validateDraft(withCheck({ log: { source: 'db', pattern: 'x' } }), o)).toMatchObject({ problems: [expect.stringMatching(/not under logs/)] });
    expect(validateDraft(withCheck({ log: { source: 'api', pattern: 'POST /x' } }), o)).not.toHaveProperty('problems');
    expect(validateDraft(withCheck({ judged: { question: 'ok?' } }, { start: 'signed-in' }), o)).toMatchObject({ problems: [expect.stringMatching(/signIn/)] });
    expect(validateDraft(withCheck({ judged: { question: 'ok?' } }, { intent: '1. Look. STOP.' }), o)).toMatchObject({ problems: [expect.stringMatching(/never named/)] });
    expect(validateDraft(withCheck({ judged: { question: 'ok?' } }, { intent: '1. check wifi-title.' }), o)).toMatchObject({ problems: [expect.stringMatching(/STOP/)] });
  });

  it('forces status draft, fixes a bad id, and refuses to overwrite without --force', async () => {
    const config = project();
    expect(validateDraft({ journey: { ...GOOD.journey, id: 'Bad ID!' } }, { config, fallbackId: 'x' })).toMatchObject({ journey: { id: 'bad-id', status: 'draft' } });
    mkdirSync(join(config.root, 'journeys'));
    writeFileSync(join(config.root, 'journeys', 'wifi-toggle.yaml'), 'mine');
    const { exec, calls } = fakeClaude([GOOD, GOOD]);
    await expect(authorJourney({ description: 'wifi', config, exec, id: 'wifi-toggle' })).rejects.toThrow(/already exists/);
    expect(calls).toHaveLength(0);
    await expect(authorJourney({ description: 'wifi', config, exec })).rejects.toThrow(/already exists/);
    await authorJourney({ description: 'wifi', config, exec, force: true });
    expect(readFileSync(join(config.root, 'journeys', 'wifi-toggle.yaml'), 'utf8')).toContain('status: draft');
  });

  it('tells the model what this project allows', () => {
    const config = project('logs:\n  api: ./api.log\n');
    const prompt = authorPrompt({ description: 'sign in', config, id: 'sign-in' });
    expect(prompt).toContain('source one of: api');
    expect(prompt).toContain('never "signed-in"');
    expect(prompt).toContain('id: "sign-in"');
    expect(prompt).toContain('Never write command checks');
    expect(slugify('Sign in with a WRONG password!')).toBe('sign-in-with-a-wrong-password');
    expect(slugify('!!!')).toBe('drafted-journey');
  });

  it('parses `diemon author` arguments', () => {
    expect(parseArgs(['author', 'Turn on dark mode', '--id', 'dark-mode'])).toMatchObject({ command: 'author', positionals: ['Turn on dark mode'], id: 'dark-mode' });
    expect(parseArgs(['author', 'turn', 'on', 'dark', 'mode', '--force'])).toMatchObject({ positionals: ['turn on dark mode'], force: true });
    expect(() => parseArgs(['author'])).toThrow(/usage: diemon author/);
    expect(() => parseArgs(['run', '--id', 'x'])).toThrow(/does not apply/);
  });

  it('imports nothing that can reach a device', () => {
    const source = readFileSync(join(import.meta.dirname, '..', 'src', 'commands', 'author.ts'), 'utf8');
    expect(source).not.toMatch(/from '\.\.\/(device|run|toolkit)\//);
  });
});
