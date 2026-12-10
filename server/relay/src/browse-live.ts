/**
 * The live view of Dan's browser: a page served by DSH's web server (the admin screen,
 * reachable only on the tailnet) that shows a fresh picture of the browser about once a
 * second, with the page's title and address. Taken from the live-browser plugin Dan wrote
 * for himself on 8 Dec, now part of the relay so it survives a restart.
 *
 * Pictures are taken only while a page is open and Dan moved in the last 30 minutes, so an
 * open viewer tab never keeps the browser awake (it closes itself when idle) or busy.
 * One picture at a time, shared by every viewer, and queued behind Dan's own moves.
 */

import type { Context } from '@deepseek-ai/cordis'
import { surfaces } from './surfaces.ts'

export const LIVE_PATHS = ['/jarvis-browser/watch', '/jarvis-browser/live'] as const
/** A picture younger than this is reused for every viewer. */
export const FRESH_MS = 800
/** No pictures after this long without a move by Dan. */
export const IDLE_MS = 30 * 60_000

export interface Frame { body: Buffer; type: string; url: string; title: string }

export interface LiveDeps {
  /** A page is open in the browser. */
  hasPage(): boolean
  /** Milliseconds since Dan's last browser move. */
  idleMs(): number
  /** Take one picture; undefined when the browser gave none. */
  shot(signal?: AbortSignal): Promise<Frame | undefined>
}

/** Why there is no picture right now, or the picture. */
export type LiveAnswer = { frame: Frame } | { none: 'no page' | 'idle' | 'failed' }

/** One picture in flight at a time, reused while fresh. No DSH imports, so it is unit tested. */
export class ShotCache {
  private last: { at: number; frame: Frame } | undefined
  private pending: Promise<LiveAnswer> | undefined

  private readonly deps: LiveDeps
  private readonly now: () => number

  constructor(deps: LiveDeps, now: () => number = Date.now) {
    this.deps = deps
    this.now = now
  }

  /** One viewer leaving does not spoil the picture the others wait for, so no viewer's signal is used. */
  async get(): Promise<LiveAnswer> {
    if (!this.deps.hasPage()) return { none: 'no page' }
    if (this.deps.idleMs() > IDLE_MS) return { none: 'idle' }
    if (this.last !== undefined && this.now() - this.last.at < FRESH_MS) return { frame: this.last.frame }
    this.pending ??= (async (): Promise<LiveAnswer> => {
      try {
        const frame = await this.deps.shot(AbortSignal.timeout(15_000))
        if (frame === undefined) return { none: 'failed' }
        this.last = { at: this.now(), frame }
        return { frame }
      } catch {
        return { none: 'failed' }
      } finally {
        this.pending = undefined
      }
    })()
    return await this.pending
  }
}

export function liveHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src blob: data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<meta name="referrer" content="no-referrer">
<title>Dan's browser</title>
<style>
  :root { color-scheme: dark; }
  html, body { margin: 0; height: 100%; background: #0b0f16; color: #c9d4e3; font: 13px/1.4 ui-sans-serif, system-ui, "Segoe UI", sans-serif; }
  body { display: flex; flex-direction: column; }
  header { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-bottom: 1px solid #1d2635; background: #0f1520; min-height: 34px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #3ddc84; box-shadow: 0 0 10px #3ddc84; flex: none; }
  .dot.off { background: #f0a020; box-shadow: none; }
  #where { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
  #where b { color: #e8eef7; font-weight: 600; }
  #at { color: #6f7f96; font-variant-numeric: tabular-nums; flex: none; }
  main { position: relative; flex: 1; display: flex; align-items: center; justify-content: center; overflow: hidden; }
  #shot { max-width: 100%; max-height: 100%; object-fit: contain; box-shadow: 0 10px 40px #0008; }
  #empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #6f7f96; text-align: center; padding: 24px; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<header><span class="dot" id="dot"></span><span id="where">connecting…</span><time id="at"></time></header>
<main>
  <img id="shot" alt="Dan's browser" hidden>
  <div id="empty">Nothing open yet. Ask Dan to open a page.</div>
</main>
<script>
  const shotUrl = location.pathname.replace(/\\/+$/, '') + '/shot.jpg';
  const img = document.getElementById('shot');
  const where = document.getElementById('where');
  const at = document.getElementById('at');
  const empty = document.getElementById('empty');
  const dot = document.getElementById('dot');
  let previous = '';
  async function tick() {
    let wait = 1000;
    try {
      const response = await fetch(shotUrl + '?t=' + Date.now(), { cache: 'no-store' });
      if (response.ok) {
        const next = URL.createObjectURL(await response.blob());
        img.src = next;
        if (previous) URL.revokeObjectURL(previous);
        previous = next;
        img.hidden = false;
        empty.hidden = true;
        dot.classList.remove('off');
        const url = decodeURIComponent(response.headers.get('x-page-url') || '');
        const title = decodeURIComponent(response.headers.get('x-page-title') || '');
        where.textContent = '';
        const strong = document.createElement('b');
        strong.textContent = title || 'The browser';
        where.append(strong, document.createTextNode(url ? '  ·  ' + url : ''));
        at.textContent = new Date().toLocaleTimeString();
      } else {
        const why = (await response.json().catch(() => ({}))).why;
        dot.classList.add('off');
        where.textContent = why === 'idle' ? 'Paused: Dan has not moved for 30 minutes' : why === 'failed' ? 'The browser gave no picture' : 'No page open';
        if (why !== 'failed') { img.hidden = true; empty.hidden = false; }
        wait = 2500;
      }
    } catch {
      dot.classList.add('off');
      where.textContent = 'reconnecting…';
      wait = 3000;
    }
    setTimeout(tick, wait);
  }
  tick();
</script>
</body>
</html>`
}

interface WebServerLike {
  register(route: { kind: 'exact'; path: string; resource: (request: Request) => Promise<Response> }): () => void
  getOrigin?(): string
}

/** Where the user opens the live view: the admin screen's tailnet name, else DSH_WEB_URL, else the server's own origin. */
export function liveAddress(path: string, env: { adminHost?: string; webUrl?: string }, origin?: () => string): string {
  if (env.adminHost) return `https://${env.adminHost}${path}`
  if (env.webUrl) return `${env.webUrl.replace(/\/+$/, '')}${path}`
  try {
    const o = origin?.()
    if (o) return `${o.replace(/\/+$/, '')}${path}`
  } catch { /* not listening yet */ }
  return path
}

/** Serve the live view on DSH's web server, once it is there. address() is undefined until then. */
export function registerBrowseLive(ctx: Context, deps: LiveDeps): { address(): string | undefined } {
  const cache = new ShotCache(deps)
  const html = liveHtml()
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
  const picture = async (request: Request): Promise<Response> => {
    void request
    const answer = await cache.get()
    if ('none' in answer) {
      return new Response(JSON.stringify({ why: answer.none }), { status: 503, headers: { ...headers, 'content-type': 'application/json' } })
    }
    return new Response(new Uint8Array(answer.frame.body), {
      headers: {
        ...headers,
        'content-type': answer.frame.type,
        'x-page-url': encodeURIComponent(answer.frame.url),
        'x-page-title': encodeURIComponent(answer.frame.title),
      },
    })
  }
  let served: string | undefined
  let web: WebServerLike | undefined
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
        ctx.logger.warn(`jarvis-relay: ${path} is already served (${error instanceof Error ? error.message : String(error)})`)
        return false
      }
    }
    // Each route on its own; the address names a path only when both its page and its picture are ours.
    for (const path of LIVE_PATHS) {
      const page = take(path, async () => new Response(html, { headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } }), "Dan's browser live view, opened in a browser from Dan's link")
      const shot = take(`${path}/shot.jpg`, picture, 'the live view\'s picture, read by that page')
      if (page && shot) served ??= path
    }
    if (served !== undefined) ctx.logger.info(`jarvis-relay: browser live view at ${served}`)
    webCtx.effect(() => () => { served = undefined; web = undefined })
  })
  return {
    address: () => (served === undefined ? undefined
      : liveAddress(served, { adminHost: process.env.JARVIS_ADMIN_HOST, webUrl: process.env.DSH_WEB_URL }, () => web?.getOrigin?.() ?? '')),
  }
}
