/**
 * lookout_capture and the JavaScript fallback for lookout_read, both through the
 * headless browser in the `browser` container (Playwright MCP). Lookout opens
 * its own browser session, separate from Dan's browse_* page, and closes it
 * after each use so Chromium's memory is given back.
 *
 * Tiles: instead of one giant full-page image ("too large to send"), the page
 * is scrolled one screen at a time and each screen is captured: "page 1 of 6".
 * Zoom is CSS zoom on the page, so 0.5 fits twice as much on each screen.
 */

import { checkUrl, pageFacts } from '../browse-policy.ts'
import { McpClient, McpError, type McpResult } from '../mcp.ts'

export type CaptureMode = 'viewport' | 'tiles' | 'element'

export interface Shot {
  index: number
  /** base64 JPEG */
  data: string
  mimeType: string
  bytes: number
  /** Where on the page this screen starts, in page pixels (tiles). */
  scrollY?: number
}

export interface CaptureResult {
  url: string
  title: string
  mode: CaptureMode
  zoom: number
  pageHeight: number
  viewportHeight: number
  totalTiles: number
  /** Headings, paragraphs, links and pictures wholly on the first screen: more when zoomed out. */
  visibleItems: number
  shots: Shot[]
  skipped: string[]
}

/** Images above this (base64 characters) are not sent: about 1 MB of JPEG. */
export const MAX_SHOT_BASE64 = 1_400_000
export const MAX_TILES = 8

function textOf(result: McpResult): string {
  return result.content.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
}

/** The JSON value in a Playwright MCP "### Result" section. */
export function resultValue(text: string): unknown {
  const m = /### Result\n([\s\S]*?)(?:\n### |$)/.exec(text)
  const body = (m?.[1] ?? '').trim().replace(/^```(?:json)?\n?|```$/g, '').trim()
  if (body === '') return undefined
  try {
    return JSON.parse(body)
  } catch {
    return body
  }
}

function errorLine(text: string): string {
  const m = /### Error\n(?:Error: )?([^\n]*)/.exec(text)
  return (m?.[1] ?? text.split('\n')[0] ?? 'unknown error').slice(0, 300)
}

export class BrowserEyes {
  private readonly url: string
  private queue: Promise<unknown> = Promise.resolve()

  constructor(browserUrl: string) {
    this.url = browserUrl
  }

  /** One browser job at a time, each in a fresh session that is closed afterwards. */
  private run<T>(job: (call: (name: string, args: Record<string, unknown>) => Promise<{ ok: boolean; text: string; result?: McpResult }>) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const next = this.queue.catch(() => undefined).then(async () => {
      const mcp = new McpClient(this.url, 60_000)
      const call = async (name: string, args: Record<string, unknown>) => {
        try {
          const result = await mcp.call(name, args, signal)
          return { ok: result.isError !== true, text: textOf(result), result }
        } catch (error) {
          if (error instanceof McpError) return { ok: false, text: error.message }
          throw error
        }
      }
      try {
        return await job(call)
      } finally {
        // Ending the session frees its page; Dan's own browse_* session is untouched.
        await mcp.close()
      }
    })
    this.queue = next
    return next
  }

  private async open(call: (n: string, a: Record<string, unknown>) => Promise<{ ok: boolean; text: string }>, url: string): Promise<{ url: string; title: string }> {
    const nav = await call('browser_navigate', { url })
    if (!nav.ok) throw new Error(`could not open ${url}: ${errorLine(nav.text)}`)
    const facts = pageFacts(nav.text)
    if (facts.url !== '' && !facts.url.startsWith('about:') && !checkUrl(facts.url).ok) {
      await call('browser_navigate', { url: 'about:blank' })
      throw new Error(`the page redirected to ${facts.url}, which is off limits`)
    }
    return { url: facts.url || url, title: facts.title }
  }

  /** The page's HTML after its scripts ran (for lookout_read on JavaScript pages). */
  renderedHtml(url: string, signal?: AbortSignal): Promise<string | undefined> {
    return this.run(async call => {
      await this.open(call, url)
      // Give late scripts a moment, then take the DOM.
      await call('browser_wait_for', { time: 1.5 })
      const html = await call('browser_evaluate', { function: '() => document.documentElement.outerHTML' })
      if (!html.ok) return undefined
      const value = resultValue(html.text)
      return typeof value === 'string' ? value : undefined
    }, signal)
  }

  capture(url: string, mode: CaptureMode, zoom: number, selector: string | undefined, signal?: AbortSignal): Promise<CaptureResult> {
    return this.run(async call => {
      const page = await this.open(call, url)
      const z = Math.max(0.5, Math.min(2, Math.round(zoom * 100) / 100))
      // Zoom, let the page lay itself out again (two frames), then measure: how far the
      // page scrolls, and how many headings, paragraphs, links and pictures fit on one screen.
      const setup = await call('browser_evaluate', {
        function: `() => { document.documentElement.style.zoom = '${z}'; return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => {`
          + ' const s = document.scrollingElement || document.documentElement;'
          + ' const visible = [...document.querySelectorAll("h1,h2,h3,h4,p,li,a,img,figure")].filter(e => { const b = e.getBoundingClientRect();'
          + ' return b.width > 0 && b.height > 0 && b.top >= 0 && b.bottom <= window.innerHeight && b.left < window.innerWidth }).length;'
          + ' done({ height: Math.max(s.scrollHeight, document.body ? document.body.scrollHeight : 0), viewport: window.innerHeight, visible }) }))) }',
      })
      const size = (setup.ok ? resultValue(setup.text) : undefined) as { height?: number; viewport?: number; visible?: number } | undefined
      const viewport = Math.max(200, Math.round(size?.viewport ?? 800))
      const height = Math.max(viewport, Math.round(size?.height ?? viewport))
      const out: CaptureResult = {
        url: page.url, title: page.title, mode, zoom: z, pageHeight: height, viewportHeight: viewport, totalTiles: 1, shots: [], skipped: [],
        visibleItems: Math.max(0, Math.round(size?.visible ?? 0)),
      }
      const shoot = async (index: number, extra: Record<string, unknown> = {}, scrollY?: number) => {
        const shot = await call('browser_take_screenshot', { type: 'jpeg', ...extra })
        const image = shot.result?.content.find(c => c.type === 'image' && typeof c.data === 'string')
        if (!shot.ok || image?.data === undefined) {
          out.skipped.push(`image ${index}: ${errorLine(shot.text)}`)
          return
        }
        if (image.data.length > MAX_SHOT_BASE64) {
          out.skipped.push(`image ${index}: too large even as one screen (${Math.round(image.data.length * 0.75 / 1000)} KB)`)
          return
        }
        out.shots.push({
          index, data: image.data, mimeType: image.mimeType ?? 'image/jpeg', bytes: Math.round(image.data.length * 0.75),
          ...(scrollY !== undefined ? { scrollY } : {}),
        })
      }
      if (mode === 'element') {
        if (selector === undefined || selector.trim() === '') throw new Error('mode "element" needs a selector, e.g. "article" or "#main-chart"')
        await shoot(1, { target: selector.trim().slice(0, 300), element: `element ${selector.trim().slice(0, 80)}` })
      } else if (mode === 'tiles') {
        out.totalTiles = Math.max(1, Math.ceil(height / viewport))
        const count = Math.min(MAX_TILES, out.totalTiles)
        let last = -1
        for (let i = 0; i < count; i++) {
          const y = i * viewport
          const moved = await call('browser_evaluate', { function: `() => { window.scrollTo(0, ${y}); return window.scrollY }` })
          const at = Number(resultValue(moved.text))
          // The page ended sooner than measured (it can shrink once zoomed): stop at the real end.
          if (i > 0 && Number.isFinite(at) && at <= last + 5) {
            out.totalTiles = i
            break
          }
          last = Number.isFinite(at) ? at : y
          await call('browser_wait_for', { time: 0.4 })
          await shoot(i + 1, {}, Number.isFinite(at) ? at : y)
        }
        if (out.totalTiles > count) out.skipped.push(`only the first ${count} of ${out.totalTiles} screens were captured; zoom out (0.5) to fit more`)
      } else {
        await shoot(1)
      }
      return out
    }, signal)
  }
}
