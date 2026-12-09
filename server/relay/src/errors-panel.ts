/**
 * The Errors panel: a page served by the admin screen's web server (tailnet only) that
 * shows the error book — the busiest classes, which are new, and the newest entries, with
 * filters for source and severity (docs/errors.md).
 *
 * It is the same shape as the live browser view: DSH serves it, the user opens it in the
 * right-sidebar Browser panel or any browser tab on the tailnet, and Dan can hand them the
 * address with the errors_panel tool. Read-only: nothing here writes to the book.
 *
 * Written by Dan (DSH admin chat, 9 Dec 2026); brought into the repo with review fixes.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ErrorBook, Severity } from './errors.js'
import { liveAddress } from './browse-live.ts'

export const PANEL_PATH = '/jarvis-errors/panel'
const SEVERITIES: Severity[] = ['debug', 'info', 'warn', 'error', 'fatal']

interface WebServerLike {
  register(route: { kind: 'exact'; path: string; resource: (request: Request) => Promise<Response> }): () => void
  getOrigin?(): string
}

export const PANEL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Errors</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b0f16; color: #c9d4e3; font: 13px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { display: flex; gap: 10px; align-items: center; padding: 10px 14px; border-bottom: 1px solid #1d2635; background: #0f1520; position: sticky; top: 0; flex-wrap: wrap; }
  h1 { font-size: 14px; margin: 0 8px 0 0; color: #e8eef7; font-weight: 650; letter-spacing: .2px; }
  select, input { background: #121a26; color: #cfe3ff; border: 1px solid #243144; border-radius: 7px; padding: 4px 8px; font: inherit; }
  #count { color: #6f7f96; margin-left: auto; font-variant-numeric: tabular-nums; }
  main { padding: 12px 14px 40px; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .08em; color: #7f90a8; margin: 18px 0 8px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #17202c; vertical-align: top; }
  th { color: #7f90a8; font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; }
  .sev { font-weight: 700; font-size: 11px; padding: 1px 7px; border-radius: 999px; white-space: nowrap; }
  .debug { background: #1e293b; color: #94a3b8; } .info { background: #0b3a53; color: #7dd3fc; }
  .warn { background: #4a3410; color: #fbbf24; } .error { background: #4a1620; color: #fda4af; }
  .fatal { background: #5b0f1a; color: #fecdd3; }
  .new { color: #34d399; font-size: 11px; margin-left: 6px; }
  .kind { color: #93c5fd; font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
  .msg { color: #dbe5f5; word-break: break-word; }
  .src { color: #8aa0bd; white-space: nowrap; }
  .none { color: #6f7f96; padding: 18px 0; }
  tr.row:hover { background: #101826; }
</style>
</head>
<body>
<header>
  <h1>Errors</h1>
  <select id="hours" aria-label="Period">
    <option value="1">last hour</option>
    <option value="24" selected>last 24 hours</option>
    <option value="168">last 7 days</option>
    <option value="336">last 14 days</option>
  </select>
  <select id="source" aria-label="Source"><option value="">everywhere</option></select>
  <select id="severity" aria-label="Severity">
    <option value="">any severity</option>
    <option value="warn">warn and worse</option>
    <option value="error">errors and fatal</option>
    <option value="fatal">fatal only</option>
  </select>
  <input id="text" placeholder="words…" aria-label="Words" size="14">
  <span id="count"></span>
</header>
<main>
  <h2>Busiest classes</h2>
  <table><thead><tr><th>Class</th><th>Count</th><th>Sev</th><th>Sample</th><th>Last seen</th></tr></thead><tbody id="classes"></tbody></table>
  <h2>Newest entries</h2>
  <table><thead><tr><th>When</th><th>Sev</th><th>Class</th><th>Message</th><th>Source</th></tr></thead><tbody id="entries"></tbody></table>
</main>
<script>
  const $ = (id) => document.getElementById(id);
  const css = (s) => ['debug','info','warn','error','fatal'].includes(s) ? s : 'info';
  // The data sits beside the page: /jarvis-errors/panel/panel.json (a bare relative
  // "panel.json" would resolve to /jarvis-errors/panel.json, which nothing serves).
  const dataUrl = location.pathname.replace(/\\/+$/, '') + '/panel.json';
  function when(ms) {
    const d = new Date(ms);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  function ago(ms) {
    const m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + ' min ago';
    const h = Math.round(m / 60);
    return h < 48 ? h + ' h ago' : Math.round(h / 24) + ' days ago';
  }
  function cell(tr, text, cls) {
    const td = document.createElement('td');
    if (cls) td.className = cls;
    td.textContent = text;
    tr.append(td);
    return td;
  }
  function badge(tr, severity) {
    const td = document.createElement('td');
    const b = document.createElement('span');
    b.className = 'sev ' + css(severity);
    b.textContent = severity;
    td.append(b);
    tr.append(td);
  }
  function empty(body, text) {
    const tr = document.createElement('tr');
    cell(tr, text, 'none').colSpan = 5;
    body.append(tr);
  }
  let timer;
  let next;
  async function load() {
    clearTimeout(next);
    const q = new URLSearchParams({ hours: $('hours').value });
    if ($('source').value) q.set('source', $('source').value);
    if ($('severity').value) q.set('severity', $('severity').value);
    if ($('text').value.trim()) q.set('text', $('text').value.trim());
    let data;
    try {
      const r = await fetch(dataUrl + '?' + q.toString(), { cache: 'no-store' });
      if (r.status === 503) { $('count').textContent = 'the error book is off'; next = setTimeout(load, 15000); return; }
      if (!r.ok) throw new Error(String(r.status));
      data = await r.json();
    } catch {
      $('count').textContent = 'reconnecting…';
      next = setTimeout(load, 4000);
      return;
    }
    const chosen = $('source').value;
    const sources = data.sources || [];
    if (chosen && !sources.includes(chosen)) sources.push(chosen);
    $('source').replaceChildren(new Option('everywhere', ''), ...sources.map(s => new Option(s, s)));
    $('source').value = chosen;
    $('count').textContent = data.summary.total + ' in ' + data.days + ' day' + (data.days === 1 ? '' : 's') + ' · ' + data.summary.classes.length + ' classes';
    const classes = $('classes');
    classes.replaceChildren();
    if (data.summary.classes.length === 0) empty(classes, 'Nothing recorded in this period.');
    for (const c of data.summary.classes) {
      const tr = document.createElement('tr');
      tr.className = 'row';
      const name = cell(tr, c.kind, 'kind');
      if (c.isNew) {
        const tag = document.createElement('span');
        tag.className = 'new';
        tag.textContent = 'new';
        name.append(tag);
      }
      cell(tr, String(c.inPeriod));
      badge(tr, c.severity);
      cell(tr, c.sample, 'msg');
      cell(tr, ago(c.lastAt), 'src');
      classes.append(tr);
    }
    const entries = $('entries');
    entries.replaceChildren();
    if (data.entries.length === 0) empty(entries, 'No entries.');
    for (const e of data.entries) {
      const tr = document.createElement('tr');
      tr.className = 'row';
      cell(tr, when(e.at), 'src');
      badge(tr, e.severity);
      cell(tr, e.kind, 'kind');
      cell(tr, e.message, 'msg');
      cell(tr, e.source, 'src');
      entries.append(tr);
    }
    next = setTimeout(load, 5000);
  }
  for (const id of ['hours', 'source', 'severity']) $(id).addEventListener('change', load);
  $('text').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(load, 350); });
  load();
</script>
</body>
</html>`

export interface PanelData {
  hours: number
  /** The class table counts whole days (the book keeps day counts), so it says how many. */
  days: number
  sources: string[]
  summary: { total: number; classes: Array<{ kind: string; severity: Severity; sample: string; inPeriod: number; isNew: boolean; lastAt: number }> }
  entries: Array<{ at: number; severity: Severity; kind: string; message: string; source: string }>
}

/** The panel's data: the summary and the newest entries for the filters. Only cleaned text (no detail). */
export function panelData(book: ErrorBook, params: URLSearchParams): PanelData {
  const hours = Math.max(1, Math.min(336, Math.round(Number(params.get('hours') ?? 24)) || 24))
  const days = Math.max(1, Math.ceil(hours / 24))
  const severity = params.get('severity')
  const source = (params.get('source') ?? '').trim().slice(0, 80)
  const text = (params.get('text') ?? '').trim().slice(0, 120)
  const summary = book.summary(days)
  const entries = book.find({
    hours,
    limit: 60,
    ...(source !== '' ? { source } : {}),
    ...(text !== '' ? { text } : {}),
    ...(severity !== null && SEVERITIES.includes(severity as Severity) ? { severity: severity as Severity } : {}),
  })
  return {
    hours,
    days,
    sources: Object.keys(summary.bySource).sort(),
    summary: {
      total: summary.total,
      classes: summary.classes.slice(0, 25).map(c => ({ kind: c.kind, severity: c.severity, sample: c.sample, inPeriod: c.inPeriod, isNew: c.isNew, lastAt: c.lastAt })),
    },
    entries: entries.map(e => ({ at: e.at, severity: e.severity, kind: e.kind, message: e.message, source: e.source })),
  }
}

const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }

/** Serve the panel; address() is undefined until the web server is there. */
export function registerErrorsPanel(ctx: Context, book: () => ErrorBook | undefined): { address(): string | undefined } {
  let web: WebServerLike | undefined
  let served = false
  ctx.inject(['webServer'], (webCtx) => {
    web = (webCtx as unknown as { webServer: WebServerLike }).webServer
    const take = (path: string, resource: (request: Request) => Promise<Response>): boolean => {
      try {
        webCtx.effect(() => web!.register({ kind: 'exact', path, resource }))
        return true
      } catch (error) {
        ctx.logger.warn(`jarvis-relay: errors panel not served at ${path} (${error instanceof Error ? error.message : String(error)})`)
        return false
      }
    }
    const page = take(PANEL_PATH, async () => new Response(PANEL_HTML, { headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8' } }))
    const data = take(`${PANEL_PATH}/panel.json`, async (request) => {
      const current = book()
      if (current === undefined) {
        return new Response(JSON.stringify({ error: 'the error book is off' }), { status: 503, headers: { ...HEADERS, 'content-type': 'application/json' } })
      }
      const url = new URL(request.url, 'http://localhost')
      return new Response(JSON.stringify(panelData(current, url.searchParams)), { headers: { ...HEADERS, 'content-type': 'application/json' } })
    })
    served = page && data
    if (served) ctx.logger.info(`jarvis-relay: errors panel at ${PANEL_PATH}`)
    webCtx.effect(() => () => { served = false; web = undefined })
  })
  return {
    address(): string | undefined {
      if (!served || web === undefined) return undefined
      return liveAddress(PANEL_PATH, { adminHost: process.env.JARVIS_ADMIN_HOST, webUrl: process.env.DSH_WEB_URL }, () => web?.getOrigin?.() ?? '')
    },
  }
}

/** Dan's errors_panel tool: hands the user the panel's address. */
export function registerErrorsPanelTool(ctx: Context, host: { isDan(agent: unknown): boolean; address(): string | undefined }): void {
  ctx.tools.register(defineTool({
    name: 'errors_panel',
    description: 'Give the user the Errors panel: a page in the admin screen (tailnet only) showing the busiest error classes, which are new, and the newest entries, with filters for source and severity. Read-only.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } },
      render: (_a: unknown, v: { message: string }) => [{ type: 'text' as const, text: v.message }],
    },
    async execute(_args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const address = host.address()
      if (address === undefined) return { ok: false, message: 'The Errors panel is not being served (the admin web server is not there yet, or the error book is off).' }
      return { ok: true, message: `Errors panel: ${address}\nOpen it in the admin screen's right-side Browser panel, or any browser tab on the tailnet.` }
    },
  }))
}
