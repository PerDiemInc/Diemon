/** The dashboard: one static page, no build step. Data comes from the JSON API of src/ui/server.ts. */
export const UI_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Diemon</title>
<style>
:root{--bg:#fff;--fg:#1b1f24;--muted:#5b6570;--line:#e3e6ea;--card:#f6f8fa;--accent:#0969da;--pass:#1a7f37;--fail:#cf222e;--inc:#9a6700;--blk:#6639ba}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9aa4ae;--line:#30363d;--card:#161b22;--accent:#4493f8}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
header{display:flex;gap:16px;align-items:center;padding:12px 16px;border-bottom:1px solid var(--line);flex-wrap:wrap}
header h1{font-size:18px;margin:0}nav button{background:none;border:0;color:var(--muted);font:inherit;padding:6px 10px;border-radius:6px;cursor:pointer}
nav button.on{color:var(--fg);background:var(--card)}main{max-width:1100px;margin:0 auto;padding:16px}
.card{border:1px solid var(--line);border-radius:8px;padding:12px 16px;margin:12px 0;background:var(--card)}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap;cursor:pointer}.muted{color:var(--muted);font-size:12px}
.badge{display:inline-block;padding:1px 8px;border-radius:10px;color:#fff;font-size:12px;font-weight:600}
.pass{background:var(--pass)}.fail{background:var(--fail)}.inconclusive,.pending,.not-checked{background:var(--inc)}.blocked{background:var(--blk)}
table{border-collapse:collapse;width:100%;display:block;overflow-x:auto}th,td{text-align:left;border-top:1px solid var(--line);padding:6px 8px;vertical-align:top}
img{max-width:180px;border:1px solid var(--line);border-radius:6px;display:block;margin-top:4px}a{color:var(--accent)}
pre{white-space:pre-wrap}
</style></head><body>
<header><h1>Diemon</h1><nav><button data-tab="runs" class="on">Runs</button><button data-tab="journeys">Journeys</button><button data-tab="bugs">Bugs</button></nav></header>
<main id="main"><p class="muted">Loading...</p></main>
<script>
const main = document.getElementById('main');
const el = (tag, attrs = {}, ...children) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) { if (k === 'onclick') e.onclick = v; else e.setAttribute(k, v); }
  for (const c of children) e.append(c instanceof Node ? c : document.createTextNode(String(c ?? '')));
  return e;
};
const badge = (v) => el('span', { class: 'badge ' + v }, String(v).toUpperCase());
const api = (p) => fetch(p).then((r) => r.json());
const fileUrl = (runId, p) => '/runs/' + encodeURIComponent(runId) + '/' + p.split('/').map(encodeURIComponent).join('/');
const secs = (ms) => (Math.round(ms / 100) / 10) + ' s';

async function runs() {
  const list = await api('/api/runs');
  main.replaceChildren();
  if (list.length === 0) { main.append(el('p', { class: 'muted' }, 'No runs yet. Run diemon run.')); return; }
  for (const r of list) {
    main.append(el('div', { class: 'card' }, el('div', { class: 'row', onclick: () => run(r.runId) }, badge(r.verdict), el('strong', {}, r.runId),
      el('span', { class: 'muted' }, r.bundleId + ' · ' + r.journeys.length + ' journeys · ' + secs(r.durationMs) + ' · exit ' + r.exitCode))));
  }
}

async function run(id) {
  const r = await api('/api/runs/' + encodeURIComponent(id));
  main.replaceChildren(el('p', {}, el('a', { href: '#', onclick: (e) => { e.preventDefault(); runs(); } }, '← all runs'), ' · ', el('a', { href: fileUrl(id, 'report.html'), target: '_blank' }, 'report.html')));
  main.append(el('h2', {}, badge(r.verdict), ' ', r.runId), el('p', { class: 'muted' }, r.app.bundleId + ' on ' + r.simulator.device + ' · model ' + r.agent.model + ' · ' + r.startedAt));
  for (const n of r.notes) main.append(el('p', { class: 'muted' }, n));
  for (const j of r.journeys) {
    const card = el('div', { class: 'card' }, el('h3', {}, badge(j.verdict), ' ', j.id), el('p', {}, j.title),
      el('p', { class: 'muted' }, 'session ' + j.session.status + ', ' + j.session.turns + ' turns, ' + j.toolCalls + ' tool calls' + (j.session.reason ? ' — ' + j.session.reason : '')));
    for (const reason of j.reasons) card.append(el('p', { class: 'muted' }, reason));
    const tbody = el('tbody');
    for (const c of j.checks) {
      const ev = el('td');
      for (const id2 of c.evidenceIds) { const p = j.evidencePaths[id2]; ev.append(p ? el('a', { href: fileUrl(id, p), target: '_blank' }, id2) : id2, ' '); }
      const shot = j.failureScreenshots[c.id];
      if (shot && j.evidencePaths[shot]) ev.append(el('a', { href: fileUrl(id, j.evidencePaths[shot]), target: '_blank' }, el('img', { src: fileUrl(id, j.evidencePaths[shot]), alt: 'screenshot' })));
      tbody.append(el('tr', {}, el('td', {}, el('code', {}, c.id)), el('td', {}, c.kind + (c.judged ? ' (judged)' : '')), el('td', {}, c.required ? 'yes' : 'no'), el('td', {}, badge(c.outcome)), el('td', {}, c.detail, el('div', { class: 'muted' }, c.description)), ev));
    }
    card.append(el('table', {}, el('thead', {}, el('tr', {}, ...['Check', 'Kind', 'Required', 'Result', 'Detail', 'Evidence'].map((h) => el('th', {}, h)))), tbody));
    if (j.bugs.length) card.append(el('p', {}, 'Bug drafts: ', ...j.bugs.flatMap((b) => [el('a', { href: fileUrl(id, b), target: '_blank' }, b), ' '])));
    for (const f of j.findings) card.append(el('p', {}, el('strong', {}, 'Finding: ' + f.title), ' ', f.detail));
    for (const n of j.uxNotes) card.append(el('p', { class: 'muted' }, 'UX (' + n.sentiment + ') ' + n.screen + ': ' + n.observation));
    if (j.finalScreenshot) card.append(el('a', { href: fileUrl(id, j.finalScreenshot), target: '_blank' }, el('img', { src: fileUrl(id, j.finalScreenshot), alt: 'final screen' })));
    main.append(card);
  }
}

async function journeys() {
  const data = await api('/api/journeys');
  main.replaceChildren();
  for (const e of data.errors) main.append(el('p', { class: 'muted' }, e));
  const tbody = el('tbody');
  for (const j of data.journeys) tbody.append(el('tr', {}, el('td', {}, el('code', {}, j.id)), el('td', {}, j.title), el('td', {}, j.status), el('td', {}, j.tags.join(', ')),
    el('td', {}, j.last ? el('a', { href: '#', onclick: (e) => { e.preventDefault(); run(j.last.runId); } }, badge(j.last.verdict)) : el('span', { class: 'muted' }, 'never run'))));
  main.append(el('table', {}, el('thead', {}, el('tr', {}, ...['Journey', 'Title', 'Status', 'Tags', 'Last verdict'].map((h) => el('th', {}, h)))), tbody));
}

async function bugs() {
  const list = await api('/api/bugs');
  main.replaceChildren();
  if (list.length === 0) { main.append(el('p', { class: 'muted' }, 'No bug drafts: every failed required check writes one.')); return; }
  for (const b of list) main.append(el('div', { class: 'card' }, el('a', { href: fileUrl(b.runId, b.path), target: '_blank' }, b.title), el('div', { class: 'muted' }, b.runId + ' · ' + b.path)));
}

const tabs = { runs, journeys, bugs };
for (const b of document.querySelectorAll('nav button')) b.onclick = () => {
  for (const x of document.querySelectorAll('nav button')) x.classList.toggle('on', x === b);
  tabs[b.dataset.tab]().catch((e) => main.replaceChildren(el('p', {}, 'Error: ' + e)));
};
runs().catch((e) => main.replaceChildren(el('p', {}, 'Error: ' + e)));
</script>
</body></html>
`;
