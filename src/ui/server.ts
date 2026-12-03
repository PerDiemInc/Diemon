import { createReadStream, existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { RUN_ID, lastVerdicts, listRunIds, readRunReport } from '../commands/runs.js';
import type { LoadedJourney } from '../journey/load.js';
import { totalTokens } from '../agent/usage.js';
import { BUGS_DIR } from '../report/model.js';
import { type CostEntry, costTotals } from '../run/costs.js';
import { UI_PAGE } from './page.js';

const TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
};

export type UiOptions = { runsDir: string; journeys: () => { journeys: LoadedJourney[]; errors: string[] }; costs?: () => CostEntry[] };

function send(res: ServerResponse, status: number, body: string, type = 'application/json; charset=utf-8'): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}
const json = (res: ServerResponse, value: unknown, status = 200): void => send(res, status, JSON.stringify(value));

/** A file inside the run directory, or undefined (no `..`, no symlink out of it). */
export function safeRunFile(runsDir: string, runId: string, rel: string): string | undefined {
  if (!RUN_ID.test(runId) || rel === '' || rel.includes('\0') || rel.split('/').includes('..')) return undefined;
  const base = resolve(runsDir, runId);
  const full = resolve(base, rel);
  if (!full.startsWith(base + sep) || !existsSync(full)) return undefined;
  try {
    const real = realpathSync(full);
    if (!real.startsWith(realpathSync(base) + sep) || !statSync(real).isFile()) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

/**
 * The dashboard's request handler: GET only.
 *   /                          the page
 *   /api/runs                  run summaries, newest first
 *   /api/runs/<id>             a run's run-report.json
 *   /api/journeys              journeys with their last verdict
 *   /api/bugs                  every bug draft of every run
 *   /api/costs                 model cost per command (.diemon/costs.jsonl), totals and the latest entries
 *   /runs/<id>/<path>          a file of a run (screenshots, report.html, bugs/*.md)
 */
export function handler(opts: UiOptions): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '{"error":"method not allowed"}');
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = decodeURIComponent(url.pathname);
      if (path === '/') return send(res, 200, UI_PAGE, 'text/html; charset=utf-8');
      if (path === '/api/runs') {
        const runs = listRunIds(opts.runsDir)
          .slice(0, 200)
          .flatMap((id) => {
            try {
              const r = readRunReport(opts.runsDir, id);
              return [
                {
                  runId: r.runId,
                  startedAt: r.startedAt,
                  durationMs: r.durationMs,
                  verdict: r.verdict,
                  exitCode: r.exitCode,
                  bundleId: r.app.bundleId,
                  journeys: r.journeys.map((j) => ({ id: j.id, verdict: j.verdict, mode: j.mode ?? 'live' })),
                  ...(r.usage === undefined ? {} : { costUsd: r.usage.costUsd, tokens: totalTokens(r.usage) }),
                },
              ];
            } catch {
              return [];
            }
          });
        return json(res, runs);
      }
      const runMatch = /^\/api\/runs\/([^/]+)$/.exec(path);
      if (runMatch !== null) {
        try {
          return json(res, readRunReport(opts.runsDir, runMatch[1] as string));
        } catch {
          return json(res, { error: 'no such run' }, 404);
        }
      }
      if (path === '/api/journeys') {
        const { journeys, errors } = opts.journeys();
        const last = lastVerdicts(opts.runsDir);
        return json(res, { errors, journeys: journeys.map((j) => ({ id: j.id, title: j.title, status: j.status, tags: j.tags, start: j.start, checks: j.checks.length, last: last.get(j.id) ?? null })) });
      }
      if (path === '/api/costs') {
        const entries = opts.costs?.() ?? [];
        const totals = costTotals(entries);
        return json(res, { totals: Object.fromEntries(Object.entries(totals).map(([k, u]) => [k, { costUsd: u.costUsd, tokens: totalTokens(u), calls: u.calls }])), recent: entries.slice(-50).reverse().map((e) => ({ at: e.at, command: e.command, runId: e.runId ?? null, journeys: e.journeys ?? [], costUsd: e.usage.costUsd, tokens: totalTokens(e.usage) })) });
      }
      if (path === '/api/bugs') {
        const bugs: { runId: string; path: string; title: string }[] = [];
        for (const runId of listRunIds(opts.runsDir).slice(0, 100)) {
          const dir = join(opts.runsDir, runId, BUGS_DIR);
          if (!existsSync(dir)) continue;
          for (const name of readdirSync(dir).filter((n) => n.endsWith('.md'))) {
            const text = readFileSync(join(dir, name), 'utf8');
            bugs.push({ runId, path: `${BUGS_DIR}/${name}`, title: (text.split('\n')[0] ?? name).replace(/^#\s*/, '') });
          }
        }
        return json(res, bugs);
      }
      const fileMatch = /^\/runs\/([^/]+)\/(.+)$/.exec(path);
      if (fileMatch !== null) {
        const file = safeRunFile(opts.runsDir, fileMatch[1] as string, fileMatch[2] as string);
        if (file === undefined) return json(res, { error: 'not found' }, 404);
        res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; img-src 'self'; style-src 'unsafe-inline'" });
        if (req.method === 'HEAD') return res.end();
        createReadStream(file).pipe(res);
        return;
      }
      return json(res, { error: 'not found' }, 404);
    } catch (error) {
      return json(res, { error: String(error).slice(0, 200) }, 500);
    }
  };
}

/** Starts the dashboard on 127.0.0.1 only. */
export function startUi(opts: UiOptions & { port: number }): Promise<{ server: Server; url: string }> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer(handler(opts));
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : opts.port;
      resolvePromise({ server, url: `http://127.0.0.1:${port}/` });
    });
  });
}

