import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeEnvOverlay } from '../src/agent/claude.js';
import { runAgentSession } from '../src/agent/session.js';
import { tempDir } from './helpers.js';

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');

function start(mode: string) {
  const cwd = tempDir();
  const mcpConfigPath = join(cwd, 'mcp-config.json');
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { "diemon-toolkit": { command: 'node', args: ['x'] }, extra: { command: 'y' } } }));
  process.env.FAKE_CLAUDE_MODE = mode;
  return runAgentSession({ prompt: 'the journey', mcpConfigPath, cwd, maxTurns: 5, wallClockMs: 15_000, claudeBin: FAKE, env: { FAKE_CLAUDE_MODE: mode }, exitGraceMs: 500 });
}

afterEach(() => {
  delete process.env.FAKE_CLAUDE_MODE;
  delete process.env.SOME_SECRET;
});

describe('agent session (fake claude)', () => {
  it('finishes via the toolkit finish tool, with only the toolkit server, isolated env and a redacted stream', async () => {
    process.env.SOME_SECRET = 'should-not-pass';
    const r = await start('finish');
    expect(r).toMatchObject({ status: 'finished', finishedVia: 'finish', summary: 'all done', turns: 1 });
    expect(r.warnings?.join(' ')).toMatch(/extra/);
    const stream = readFileSync(r.streamPath, 'utf8');
    const init = JSON.parse(stream.split('\n')[0] as string);
    expect(init.env_seen).toEqual({ secret: null, md: '1', alwaysLoad: true, promptBytes: 11 });
  });

  it('is blocked with authFailure when claude cannot authenticate', async () => {
    const r = await start('auth');
    expect(r).toMatchObject({ status: 'blocked', authFailure: true });
  });

  it('stops a session that shows another MCP server (isolation breach)', async () => {
    const r = await start('extra-server');
    expect(r.status).toBe('crashed');
    expect(r.reason).toMatch(/isolation breach: unexpected MCP servers: other/);
  });

  it('does not count a text-only answer as a finished journey', async () => {
    const r = await start('text-only');
    expect(r).toMatchObject({ status: 'crashed', reason: expect.stringMatching(/without using any tool/) });
  });

  it('the env overlay allowlists, forces isolation variables and strips host variables', () => {
    const o = claudeEnvOverlay({}, { PATH: '/bin', HOME: '/h', AWS_SECRET_ACCESS_KEY: 'x', CLAUDE_CODE_ENTRYPOINT: 'desktop', ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'u' });
    expect(o).toMatchObject({ AWS_SECRET_ACCESS_KEY: undefined, CLAUDE_CODE_ENTRYPOINT: undefined, ANTHROPIC_BASE_URL: undefined, MCP_CONNECTION_NONBLOCKING: '0', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' });
    expect('PATH' in o).toBe(false);
    expect('ANTHROPIC_API_KEY' in o).toBe(false);
  });
});
