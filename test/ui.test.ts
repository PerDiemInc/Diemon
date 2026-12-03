import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { safeRunFile, startUi } from '../src/ui/server.js';
import { tempDir } from './helpers.js';

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

function runsFixture(): string {
  const runs = tempDir();
  const dir = join(runs, '20260101-000000-aaa');
  mkdirSync(join(dir, 'bugs'), { recursive: true });
  mkdirSync(join(dir, 'screenshots'), { recursive: true });
  writeFileSync(
    join(dir, 'run-report.json'),
    JSON.stringify({ runId: '20260101-000000-aaa', startedAt: 'x', durationMs: 1, verdict: 'fail', exitCode: 1, app: { bundleId: 'com.x.y' }, journeys: [{ id: 'j1', verdict: 'fail' }] }),
  );
  writeFileSync(join(dir, 'bugs', '1.md'), '# J1: c failed\n');
  writeFileSync(join(dir, 'screenshots', 'ev_1.png'), 'png');
  writeFileSync(join(runs, 'secret.txt'), 'outside');
  return runs;
}

describe('ui', () => {
  it('serves the page, the run API, bugs and run files on 127.0.0.1', async () => {
    const runs = runsFixture();
    const started = await startUi({ port: 0, runsDir: runs, journeys: () => ({ journeys: [], errors: [] }) });
    server = started.server;
    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const get = (p: string) => fetch(new URL(p, started.url));
    expect(await (await get('/')).text()).toContain('<title>Diemon</title>');
    expect(await (await get('/api/runs')).json()).toMatchObject([{ runId: '20260101-000000-aaa', verdict: 'fail' }]);
    expect(await (await get('/api/runs/20260101-000000-aaa')).json()).toMatchObject({ verdict: 'fail' });
    expect(await (await get('/api/bugs')).json()).toEqual([{ runId: '20260101-000000-aaa', path: 'bugs/1.md', title: 'J1: c failed' }]);
    const png = await get('/runs/20260101-000000-aaa/screenshots/ev_1.png');
    expect(png.headers.get('content-type')).toBe('image/png');
    expect((await get('/runs/20260101-000000-aaa/../secret.txt')).status).toBe(404);
    expect((await get('/runs/20260101-000000-aaa/%2e%2e/secret.txt')).status).toBe(404);
    expect((await get('/api/journeys')).status).toBe(200);
    expect((await fetch(new URL('/api/runs', started.url), { method: 'POST' })).status).toBe(405);
  });

  it('refuses paths out of the run directory, including through a symlink', () => {
    const runs = runsFixture();
    symlinkSync(join(runs, 'secret.txt'), join(runs, '20260101-000000-aaa', 'link.txt'));
    expect(safeRunFile(runs, '20260101-000000-aaa', 'bugs/1.md')).toBeDefined();
    expect(safeRunFile(runs, '20260101-000000-aaa', '../secret.txt')).toBeUndefined();
    expect(safeRunFile(runs, '20260101-000000-aaa', 'link.txt')).toBeUndefined();
    expect(safeRunFile(runs, '..', 'secret.txt')).toBeUndefined();
  });
});
