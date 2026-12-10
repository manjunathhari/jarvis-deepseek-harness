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
import type { DeviceDay, LinkLog } from './links.ts'
import { surfaces } from './surfaces.ts'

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
  .dev { margin: 0 0 14px; }
  .dev-head { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; }
  .dev-name { color: #e8eef7; font-weight: 650; }
  .on { color: #34d399; } .off { color: #fda4af; }
  .strip { position: relative; height: 14px; margin: 6px 0 3px; border-radius: 4px; background: #3a1620; overflow: hidden; }
  .strip span { position: absolute; top: 0; bottom: 0; background: #1f7a55; }
  .strip b { position: absolute; top: 0; bottom: 0; width: 1px; background: #fb7185; }
  .strip i { position: absolute; top: 0; bottom: 0; width: 2px; background: #fbbf24; }
  .ticks { display: flex; justify-content: space-between; color: #6f7f96; font-size: 11px; font-variant-numeric: tabular-nums; }
  .stats { color: #a9b8cc; font-size: 12px; }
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
  <h2>Connections</h2>
  <div id="links"></div>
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
  function span(ms) {
    const m = Math.round(ms / 60000);
    if (m < 1) return Math.round(ms / 1000) + ' s';
    if (m < 90) return m + ' min';
    return Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
  }
  function clock(ms) { return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  // One device: name and state, a strip of its day (green online, red gone, amber marks a
  // drop during a reply), and the numbers.
  function showLinks(data) {
    const box = $('links');
    box.replaceChildren();
    const links = data.links;
    if (!links) { box.append(el('div', 'none', 'The link log is off.')); return; }
    if (links.devices.length === 0) { box.append(el('div', 'none', 'No device has connected in this period.')); return; }
    const width = links.to - links.from;
    for (const d of links.devices) {
      const dev = el('div', 'dev');
      const head = el('div', 'dev-head');
      head.append(el('span', 'dev-name', d.device));
      head.append(el('span', d.online ? 'on' : 'off', d.online ? 'online since ' + when(d.since) : (d.since ? 'offline since ' + when(d.since) : 'offline')));
      dev.append(head);
      const strip = el('div', 'strip');
      strip.title = 'green: connected · red: not connected · pink line: a link ended · amber: dropped during a reply';
      for (const [a, b] of d.segments) {
        const s = el('span');
        s.style.left = (100 * (a - links.from) / width) + '%';
        s.style.width = Math.max(0.2, 100 * (b - a) / width) + '%';
        strip.append(s);
      }
      // A thin line where each link ended, so short drops show even on a long strip.
      d.segments.forEach(([, b], k) => {
        if (d.online && k === d.segments.length - 1) return;
        const m = el('b');
        m.style.left = (100 * (b - links.from) / width) + '%';
        strip.append(m);
      });
      for (const at of d.replyDrops || []) {
        const i = el('i');
        i.style.left = (100 * (at - links.from) / width) + '%';
        i.title = 'dropped during a reply, ' + when(at);
        strip.append(i);
      }
      dev.append(strip);
      const ticks = el('div', 'ticks');
      for (let k = 0; k <= 4; k++) ticks.append(el('span', '', (links.hours > 48 ? when : clock)(links.from + width * k / 4)));
      dev.append(ticks);
      const parts = ['online ' + Math.round(100 * d.onlineMs / width) + '%'];
      parts.push(d.drops + ' drop' + (d.drops === 1 ? '' : 's') + (d.ends.length ? ' (' + d.ends.map(e => e.count + ' ' + e.short).join(', ') + ')' : ''));
      if (d.midReply) parts.push(d.midReply + ' during a reply');
      if (d.longestGapMs > 0) parts.push('longest gap ' + span(d.longestGapMs));
      if (d.switches) parts.push(d.switches + ' network switch' + (d.switches === 1 ? '' : 'es'));
      dev.append(el('div', 'stats', parts.join(' · ')));
      box.append(dev);
    }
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
    showLinks(data);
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
  /** Each device's links in the period; absent when the link log is off. */
  links?: { from: number; to: number; hours: number; devices: PanelDevice[] }
}

export interface PanelDevice {
  device: string
  online: boolean
  since: number
  drops: number
  midReply: number
  onlineMs: number
  longestGapMs: number
  ends: Array<{ end: string; short: string; count: number }>
  segments: Array<[number, number]>
  /** When a drop cut off a reply (from the book), for the strip's marks. */
  replyDrops: number[]
  /** Network switches the device reported (net.switch entries). */
  switches: number
}

/** A few words for each ending, for the panel's counts. */
const END_SHORT: Record<string, string> = {
  reset: 'cut off by the network', silent: 'went silent', replaced: 'went quiet and came back', lost: 'lost',
}

/** The Connections section: the link log's days, plus the reply drops and switches the book has. */
export function panelLinks(links: LinkLog, book: ErrorBook, hours: number, now = links.time()): NonNullable<PanelData['links']> {
  const days: DeviceDay[] = links.days(hours)
  const from = now - hours * 3_600_000
  const replyDrops = book.find({ hours, kind: 'link.dropped.reply', limit: 200 })
  const switches = book.find({ hours, kind: 'net.switch', limit: 200 })
  return {
    from, to: now, hours,
    devices: days.slice(0, 12).map(d => ({
      device: d.device, online: d.online, since: d.since, drops: d.drops, midReply: d.midReply,
      onlineMs: d.onlineMs, longestGapMs: d.longestGapMs,
      ends: d.ends.map(e => ({ end: e.end, short: END_SHORT[e.end] ?? e.end, count: e.count })),
      segments: d.segments,
      replyDrops: replyDrops.filter(e => e.device === d.device).map(e => e.at),
      switches: switches.filter(e => e.device === d.device).length,
    })),
  }
}

/** The panel's data: the summary and the newest entries for the filters. Only cleaned text (no detail). */
export function panelData(book: ErrorBook, params: URLSearchParams, links?: LinkLog): PanelData {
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
    ...(links === undefined ? {} : { links: panelLinks(links, book, hours) }),
  }
}

const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }

/** Serve the panel; address() is undefined until the web server is there. */
export function registerErrorsPanel(ctx: Context, book: () => ErrorBook | undefined, links: () => LinkLog | undefined = () => undefined): { address(): string | undefined } {
  let web: WebServerLike | undefined
  let served = false
  ctx.inject(['webServer'], (webCtx) => {
    web = (webCtx as unknown as { webServer: WebServerLike }).webServer
    const take = (path: string, resource: (request: Request) => Promise<Response>, what: string): boolean => {
      try {
        webCtx.effect(() => {
          const off = web!.register({ kind: 'exact', path, resource })
          return () => { off(); surfaces.unroute(path, 'exact') }
        })
        surfaces.route({ path, kind: 'exact', owner: 'jarvis-dsh-relay', what, served: true })
        return true
      } catch (error) {
        surfaces.route({ path, kind: 'exact', owner: 'jarvis-dsh-relay', what, served: false, why: 'the web server refused it (path already taken)' })
        ctx.logger.warn(`jarvis-relay: errors panel not served at ${path} (${error instanceof Error ? error.message : String(error)})`)
        return false
      }
    }
    const page = take(PANEL_PATH, async () => new Response(PANEL_HTML, { headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8' } }), "the Errors panel, opened in a browser from Dan's link")
    const data = take(`${PANEL_PATH}/panel.json`, async (request) => {
      const current = book()
      if (current === undefined) {
        return new Response(JSON.stringify({ error: 'the error book is off' }), { status: 503, headers: { ...HEADERS, 'content-type': 'application/json' } })
      }
      const url = new URL(request.url, 'http://localhost')
      return new Response(JSON.stringify(panelData(current, url.searchParams, links())), { headers: { ...HEADERS, 'content-type': 'application/json' } })
    }, "the Errors panel's data, read by that page")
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
    description: 'Give the user the Errors panel: a page in the admin screen (tailnet only) showing each device\'s connection over the day (online time, drops and why, gaps), the busiest error classes, which are new, and the newest entries, with filters for source and severity. Read-only.',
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
