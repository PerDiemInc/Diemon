import { formatTokens, formatUsage, formatUsd } from '../agent/usage.js';
import { describeOutcome } from '../build/cache.js';
import type { Check, Journey } from '../journey/schema.js';
import type { CheckResult, Verdict } from '../run/verdict.js';
import type { JourneyReport, RunReport } from './model.js';

const VERDICT_LABEL: Record<Verdict, string> = { pass: 'PASS', fail: 'FAIL', inconclusive: 'INCONCLUSIVE', blocked: 'BLOCKED' };
const OUTCOME_LABEL: Record<CheckResult['outcome'], string> = { pass: 'PASS', fail: 'FAIL', 'not-checked': 'NOT CHECKED', pending: 'PENDING' };

export const verdictLabel = (v: Verdict): string => VERDICT_LABEL[v];

function modeCounts(r: RunReport): string {
  const count = (m: string): number => r.journeys.filter((j) => (j.mode ?? 'live') === m && j.session.status !== 'not_run').length;
  return `${count('replay')} replay, ${count('replay+fallback')} replay+fallback, ${count('live')} live`;
}

/** How a journey ran (mode, timings, why), what it cost, and its recording, in short lines. */
export function howLines(j: JourneyReport): string[] {
  const out: string[] = [];
  const rp = j.replay;
  if (j.mode !== undefined && j.session.status !== 'not_run') {
    const parts = [`Mode: ${j.mode}`];
    if (rp?.steps !== undefined) parts.push(`${rp.replayed ?? 0} of ${rp.steps} steps replayed in ${secs(rp.replayMs ?? 0)}`);
    if (rp?.agentMs !== undefined) parts.push(`agent ${secs(rp.agentMs)}`);
    if (j.mode === 'live' && rp?.why !== undefined) parts.push(`live because: ${rp.why}`);
    out.push(parts.join('; '));
    if (rp?.stale !== undefined) out.push(`Stale at step ${rp.stale.step} (${rp.stale.what}): ${rp.stale.reason}`);
  }
  if (j.usage !== undefined && j.session.status !== 'not_run') {
    out.push(`Cost: ${formatUsage(j.usage)}${rp?.saved === undefined ? '' : `; saved ${formatTokens(rp.saved.tokens)} tokens (${formatUsd(rp.saved.usd)}) against the live pass ${rp.saved.baselineRunId} (${formatTokens(rp.saved.baselineTokens)} tokens, ${secs(rp.saved.baselineMs)})`}`);
  }
  if (rp?.recording !== undefined) out.push(`Replay script: ${rp.recording}`);
  return out;
}

const mdCell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const secs = (ms: number): string => `${Math.round(ms / 100) / 10} s`;

/** The expectation of a check in words, for reports and bug drafts. */
export function describeExpect(check: Pick<Check, 'expect'>): string {
  const e = check.expect;
  if ('element' in e) {
    const parts = Object.entries(e.element).map(([k, v]) => `${k} ${JSON.stringify(v)}`);
    return `an element with ${parts.join(', ')} is ${e.state}`;
  }
  if ('log' in e) return `log "${e.log.source}" matches /${e.log.pattern}/ at least ${e.log.minCount} time${e.log.minCount === 1 ? '' : 's'}${e.log.maxCount === undefined ? '' : ` and at most ${e.log.maxCount}`}`;
  if ('command' in e) return `\`${e.command.run}\` exits 0`;
  return `a reviewer looking at the screenshot answers yes to: ${e.judged.question}`;
}

function checkLine(c: CheckResult, j: JourneyReport): string {
  const ev = c.evidenceIds.map((id) => (j.evidencePaths[id] === undefined ? id : `[${id}](${j.evidencePaths[id]})`)).join(', ');
  return `| ${c.id} | ${c.kind}${c.judged ? ' (judged)' : ''} | ${c.required ? 'yes' : 'no'} | **${OUTCOME_LABEL[c.outcome]}** | ${mdCell(c.detail)} | ${ev} |`;
}

/** report.md */
export function renderMarkdown(r: RunReport): string {
  const counts = (['pass', 'fail', 'inconclusive', 'blocked'] as const).map((v) => `${r.journeys.filter((j) => j.verdict === v).length} ${v}`).join(', ');
  const lines: string[] = [
    `# Diemon run ${r.runId}: ${VERDICT_LABEL[r.verdict]}`,
    '',
    `- App: \`${r.app.bundleId}\` (${r.app.install === 'system' ? 'system app, not installed' : r.app.install})`,
    `- Simulator: ${r.simulator.device}${r.simulator.runtime === undefined ? '' : ` (${r.simulator.runtime})`}${r.simulator.leaseId === undefined ? '' : `, lease ${r.simulator.leaseId}${r.simulator.kept === true ? ' (kept)' : ''}`}`,
    `- Agent model: ${r.agent.model}; judged checks: ${r.agent.judgeModel}`,
    ...(r.simulator.mode === undefined ? [] : [`- Simulator mode: ${r.simulator.mode}${r.simulator.modeWhy === undefined ? '' : ` (${r.simulator.modeWhy})`}; warm pool: ${r.simulator.warmPool ?? 1}`]),
    ...(r.app.buildCache === undefined ? [] : [`- Build cache: ${describeOutcome(r.app.buildCache)}`]),
    ...(r.replay === undefined ? [] : [`- Replay: ${r.replay.mode}; record clean passes: ${r.replay.record ? 'yes' : 'no'}; ${modeCounts(r)}`]),
    ...(r.usage === undefined ? [] : [`- Cost: ${formatUsage(r.usage)}${r.budget === undefined ? '' : `; --max-cost ${formatUsd(r.budget.maxCostUsd)}${r.budget.stopped ? ' (reached: the rest were not started)' : ''}`}`]),
    `- Started ${r.startedAt}, took ${secs(r.durationMs)}`,
    `- Journeys: ${counts}. Exit code ${r.exitCode}.`,
    '',
  ];
  if (r.notes.length > 0) lines.push('## Notes', '', ...r.notes.map((n) => `- ${n}`), '');
  for (const j of r.journeys) {
    lines.push(`## ${j.id}: ${VERDICT_LABEL[j.verdict]}`, '', `${j.title}`, '');
    lines.push(`- Session: ${j.session.status}, ${j.session.turns} turns, ${j.toolCalls} tool calls${j.refusals > 0 ? `, ${j.refusals} refused` : ''}, ${secs(j.durationMs)}`);
    for (const line of howLines(j)) lines.push(`- ${line}`);
    if (j.session.reason !== undefined) lines.push(`- Why: ${j.session.reason}`);
    for (const reason of j.reasons) lines.push(`- ${reason}`);
    if (j.session.summary !== undefined) lines.push(`- Agent's summary (not a verdict): ${j.session.summary.replace(/\s+/g, ' ')}`);
    if (j.finalScreenshot !== undefined) lines.push(`- Final screen: [screenshot](${j.finalScreenshot})`);
    lines.push('', '| Check | Kind | Required | Result | Detail | Evidence |', '| --- | --- | --- | --- | --- | --- |', ...j.checks.map((c) => checkLine(c, j)), '');
    if (j.bugs.length > 0) lines.push('Bug drafts:', '', ...j.bugs.map((b) => `- [${b}](${b})`), '');
    if (j.findings.length > 0) lines.push("Agent's findings (observations, not verdicts):", '', ...j.findings.map((f) => `- **${f.title}**: ${f.detail.replace(/\s+/g, ' ')} (${f.evidenceIds.join(', ')})`), '');
    if (j.uxNotes.length > 0) lines.push('UX notes:', '', ...j.uxNotes.map((n) => `- ${n.sentiment === 'good' ? 'Good' : 'Problem'} on ${n.screen}: ${n.observation.replace(/\s+/g, ' ')}`), '');
  }
  return `${lines.join('\n')}\n`;
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const safeHref = (p: string): string => (/^[A-Za-z0-9_./-]+$/.test(p) && !p.includes('..') ? p : '#');

/** report.html: one self-contained page (inline CSS, no scripts); screenshots are linked relative to the run directory. */
export function renderHtml(r: RunReport): string {
  const badge = (v: string, cls: string): string => `<span class="badge ${cls}">${esc(v)}</span>`;
  const journeys = r.journeys
    .map((j) => {
      const rows = j.checks
        .map((c) => {
          const ev = c.evidenceIds
            .map((id) => {
              const p = j.evidencePaths[id];
              return p === undefined ? esc(id) : `<a href="${safeHref(p)}">${esc(id)}</a>`;
            })
            .join(', ');
          const shot = j.failureScreenshots[c.id];
          const thumb = shot !== undefined && j.evidencePaths[shot] !== undefined ? `<a href="${safeHref(j.evidencePaths[shot] as string)}"><img src="${safeHref(j.evidencePaths[shot] as string)}" alt="screenshot at failure"></a>` : '';
          return `<tr><td><code>${esc(c.id)}</code></td><td>${esc(c.kind)}${c.judged ? ' <em>(judged)</em>' : ''}</td><td>${c.required ? 'yes' : 'no'}</td><td>${badge(OUTCOME_LABEL[c.outcome], c.outcome)}</td><td>${esc(c.detail)}<div class="desc">${esc(c.description)}</div></td><td>${ev}${thumb}</td></tr>`;
        })
        .join('\n');
      const final = j.finalScreenshot === undefined ? '' : `<figure><a href="${safeHref(j.finalScreenshot)}"><img class="final" src="${safeHref(j.finalScreenshot)}" alt="final screen"></a><figcaption>Final screen</figcaption></figure>`;
      const list = (title: string, items: string[]): string => (items.length === 0 ? '' : `<h4>${esc(title)}</h4><ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`);
      return `<section class="journey">
<h2>${badge(VERDICT_LABEL[j.verdict], j.verdict)} ${esc(j.id)}</h2>
<p class="title">${esc(j.title)}</p>
<p class="meta">Session ${esc(j.session.status)}, ${j.session.turns} turns, ${j.toolCalls} tool calls, ${secs(j.durationMs)}${j.session.reason === undefined ? '' : ` &mdash; ${esc(j.session.reason)}`}</p>
${howLines(j).length === 0 ? '' : `<p class="meta">${howLines(j).map(esc).join('<br>')}</p>`}
${list('Why', j.reasons.map(esc))}
<table><thead><tr><th>Check</th><th>Kind</th><th>Required</th><th>Result</th><th>Detail</th><th>Evidence</th></tr></thead><tbody>
${rows}
</tbody></table>
${list('Bug drafts', j.bugs.map((b) => `<a href="${safeHref(b)}">${esc(b)}</a>`))}
${list("Agent's findings (observations, not verdicts)", j.findings.map((f) => `<strong>${esc(f.title)}</strong>: ${esc(f.detail)} (${f.evidenceIds.map(esc).join(', ')})`))}
${list('UX notes', j.uxNotes.map((n) => `${n.sentiment === 'good' ? 'Good' : 'Problem'} on <em>${esc(n.screen)}</em>: ${esc(n.observation)}`))}
${j.session.summary === undefined ? '' : `<details><summary>Agent's summary (not a verdict)</summary><p>${esc(j.session.summary)}</p></details>`}
<details><summary>Intent</summary><pre>${esc(j.intent)}</pre></details>
${final}
</section>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Diemon ${esc(r.runId)}</title>
<style>
:root{--bg:#fff;--fg:#1b1f24;--muted:#5b6570;--line:#e3e6ea;--pass:#1a7f37;--fail:#cf222e;--inc:#9a6700;--blk:#6639ba;--card:#f6f8fa}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9aa4ae;--line:#30363d;--card:#161b22}}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px}
h1{font-size:22px;margin:0 0 8px}h2{font-size:18px;margin:0}
.meta,.desc,figcaption{color:var(--muted);font-size:12px}
.journey{border:1px solid var(--line);border-radius:8px;padding:16px;margin:16px 0;background:var(--card)}
table{border-collapse:collapse;width:100%;margin-top:8px;display:block;overflow-x:auto}
th,td{text-align:left;border-top:1px solid var(--line);padding:6px 8px;vertical-align:top}
.badge{display:inline-block;padding:1px 8px;border-radius:10px;color:#fff;font-size:12px;font-weight:600}
.pass{background:var(--pass)}.fail{background:var(--fail)}.inconclusive,.pending,.not-checked{background:var(--inc)}.blocked{background:var(--blk)}
img{max-width:160px;display:block;margin-top:4px;border:1px solid var(--line);border-radius:6px}img.final{max-width:240px}
pre{white-space:pre-wrap}code{font-size:13px}
</style></head><body><main>
<h1>${badge(VERDICT_LABEL[r.verdict], r.verdict)} Diemon run ${esc(r.runId)}</h1>
<p class="meta">App <code>${esc(r.app.bundleId)}</code> on ${esc(r.simulator.device)}${r.simulator.mode === undefined ? '' : ` (${esc(r.simulator.mode)})`} &middot; model ${esc(r.agent.model)} &middot; ${esc(r.startedAt)} &middot; ${secs(r.durationMs)} &middot; exit code ${r.exitCode}</p>
<p class="meta">${[r.usage === undefined ? '' : `Cost: ${esc(formatUsage(r.usage))}`, r.budget === undefined ? '' : `--max-cost ${esc(formatUsd(r.budget.maxCostUsd))}${r.budget.stopped ? ' (reached)' : ''}`, r.app.buildCache === undefined ? '' : `Build cache: ${esc(describeOutcome(r.app.buildCache))}`, r.replay === undefined ? '' : `Replay ${esc(r.replay.mode)}: ${esc(modeCounts(r))}`].filter((x) => x !== '').join(' &middot; ')}</p>
${r.notes.length === 0 ? '' : `<ul>${r.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`}
${journeys}
<p class="meta">Verdicts come from the checks, evaluated by code; the agent's own words are shown as observations only.</p>
</main></body></html>
`;
}

/** A bug draft for one failed required check. */
export function renderBug(o: { journey: Pick<Journey, 'id' | 'title' | 'intent'>; check: Check; result: CheckResult; screenshot?: string; runId: string; bundleId: string; device: string }): string {
  const lines = [
    `# ${o.journey.title}: ${o.check.id} failed`,
    '',
    `- Journey: \`${o.journey.id}\``,
    `- App: \`${o.bundleId}\` on ${o.device}`,
    `- Diemon run: ${o.runId}`,
    '',
    '## Steps',
    '',
    o.journey.intent.trim(),
    '',
    '## Expected',
    '',
    `${o.check.description}`,
    '',
    `(${describeExpect(o.check)})`,
    '',
    '## Actual',
    '',
    o.result.detail,
    '',
    '## Screenshot',
    '',
    o.screenshot === undefined ? '(none captured)' : `![screenshot](../${o.screenshot})`,
    '',
    `Evidence: ${o.result.evidenceIds.join(', ') || 'none'}. This is a draft written by Diemon: check it before filing.`,
    '',
  ];
  return lines.join('\n');
}
