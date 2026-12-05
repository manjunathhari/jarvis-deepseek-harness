/**
 * lookout_read: fetch a page and keep only the article (Mozilla Readability over
 * a light DOM), without menus, cookie banners, adverts or "related stories".
 * Pages that need JavaScript fall back to the headless browser. robots.txt is
 * respected and the User-Agent says who is asking.
 */

import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import { TtlCache, TTL } from './cache.ts'
import { LookoutError, textOf, USER_AGENT, type Fetcher } from './net.ts'

export interface Article {
  title: string
  byline: string
  published: string
  text: string
  word_count: number
  url: string
  links: Array<{ text: string; url: string }>
  /** "direct" or "browser" (JavaScript page). */
  via: 'direct' | 'browser'
  truncated: boolean
}

/** Renders a page in the headless browser and returns its HTML, or undefined if unavailable. */
export type HtmlRenderer = (url: string, signal?: AbortSignal) => Promise<string | undefined>

// ── robots.txt ───────────────────────────────────────────────────────────────

interface RobotsGroup { agents: string[]; rules: Array<{ allow: boolean; path: string }> }

export function parseRobots(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = []
  let current: RobotsGroup | undefined
  let lastWasAgent = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim()
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line)
    if (m === null) continue
    const field = (m[1] as string).toLowerCase()
    const value = (m[2] as string).trim()
    if (field === 'user-agent') {
      if (!lastWasAgent || current === undefined) {
        current = { agents: [], rules: [] }
        groups.push(current)
      }
      current.agents.push(value.toLowerCase())
      lastWasAgent = true
    } else if ((field === 'allow' || field === 'disallow') && current !== undefined) {
      if (value !== '') current.rules.push({ allow: field === 'allow', path: value })
      lastWasAgent = false
    } else {
      lastWasAgent = false
    }
  }
  return groups
}

function ruleMatches(rulePath: string, path: string): boolean {
  const anchored = rulePath.endsWith('$')
  const body = anchored ? rulePath.slice(0, -1) : rulePath
  const re = new RegExp(`^${body.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}${anchored ? '$' : ''}`)
  return re.test(path)
}

/** Longest matching rule wins; Allow wins a tie. Our own group, else "*". */
export function robotsAllows(groups: RobotsGroup[], agent: string, path: string): boolean {
  const name = agent.toLowerCase()
  const mine = groups.filter(g => g.agents.some(a => a !== '*' && name.includes(a)))
  const chosen = mine.length > 0 ? mine : groups.filter(g => g.agents.includes('*'))
  let best: { allow: boolean; length: number } | undefined
  for (const rule of chosen.flatMap(g => g.rules)) {
    if (!ruleMatches(rule.path, path)) continue
    const length = rule.path.length
    if (best === undefined || length > best.length || (length === best.length && rule.allow)) best = { allow: rule.allow, length }
  }
  return best?.allow ?? true
}

// ── extraction ───────────────────────────────────────────────────────────────

const JUNK = 'nav, header, footer, aside, form, script, style, noscript, iframe, svg, button, [role="navigation"], [role="banner"], [role="contentinfo"], '
  + '[aria-hidden="true"], [hidden], [id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [class*="advert" i], '
  + '[id*="advert" i], [class*="related" i], [class*="newsletter" i], [class*="promo" i], [data-component="links-block"], [data-component="tag-list"]'

function meta(document: Document, ...names: string[]): string {
  for (const n of names) {
    const el = document.querySelector(`meta[property="${n}"], meta[name="${n}"], meta[itemprop="${n}"]`)
    const content = el?.getAttribute('content')?.trim()
    if (content) return content
  }
  return ''
}

function jsonLdDate(document: Document): string {
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    const m = /"datePublished"\s*:\s*"([^"]+)"/.exec(script.textContent ?? '')
    if (m !== null) return m[1] as string
  }
  return ''
}

/** Turn article HTML into plain paragraphs. */
function plainText(html: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`)
  const blocks: string[] = []
  const walk = (node: Element): void => {
    for (const child of node.children) {
      const tag = child.tagName.toLowerCase()
      if (/^(p|h[1-6]|li|blockquote|pre|figcaption|td|th|dt|dd)$/.test(tag)) {
        const text = (child.textContent ?? '').replace(/\s+/g, ' ').trim()
        if (text !== '') blocks.push(/^h[1-6]$/.test(tag) ? `## ${text}` : tag === 'li' ? `- ${text}` : text)
      } else {
        walk(child)
      }
    }
  }
  walk(document.body)
  if (blocks.length === 0) return (document.body.textContent ?? '').replace(/\s+/g, ' ').trim()
  return blocks.join('\n\n')
}

export function extractArticle(html: string, url: string, maxChars: number): Omit<Article, 'via'> {
  const { document } = parseHTML(html)
  const published = meta(document, 'article:published_time', 'datePublished', 'date', 'pubdate', 'og:article:published_time', 'dc.date') || jsonLdDate(document)
    || document.querySelector('time[datetime]')?.getAttribute('datetime') || ''
  const metaAuthor = meta(document, 'author', 'article:author', 'byl')

  // Links come from the article area before Readability rewrites the document.
  let parsed: ReturnType<Readability['parse']> = null
  try {
    // Readability changes the DOM, so it gets its own copy.
    const { document: copy } = parseHTML(html)
    parsed = new Readability(copy as unknown as Document, { charThreshold: 300, keepClasses: false }).parse()
  } catch {
    parsed = null
  }

  let title = (parsed?.title ?? '') || meta(document, 'og:title') || (document.querySelector('title')?.textContent ?? '')
  let text: string
  let linkSource: Document
  if (parsed?.content) {
    text = plainText(parsed.content)
    linkSource = parseHTML(`<!doctype html><html><body>${parsed.content}</body></html>`).document as unknown as Document
  } else {
    // Fallback: strip the obvious junk and read what is left of <main> or <body>.
    for (const el of document.querySelectorAll(JUNK)) el.remove()
    const root = document.querySelector('main, article, [role="main"]') ?? document.body
    text = plainText(root?.innerHTML ?? '')
    linkSource = document as unknown as Document
  }
  const links: Article['links'] = []
  const seen = new Set<string>()
  for (const a of linkSource.querySelectorAll('a[href]')) {
    const label = (a.textContent ?? '').replace(/\s+/g, ' ').trim()
    let href: string
    try {
      href = new URL(a.getAttribute('href') ?? '', url).href
    } catch {
      continue
    }
    if (!/^https?:/i.test(href) || label === '' || seen.has(href)) continue
    seen.add(href)
    links.push({ text: label.slice(0, 120), url: href })
    if (links.length >= 40) break
  }
  title = title.replace(/\s+/g, ' ').trim()
  const words = text.split(/\s+/).filter(Boolean).length
  const truncated = text.length > maxChars
  if (truncated) {
    const cut = text.lastIndexOf('\n', maxChars)
    text = `${text.slice(0, cut > maxChars / 2 ? cut : maxChars)}\n[…cut at ${maxChars} characters]`
  }
  return {
    title: title.slice(0, 300),
    byline: ((parsed?.byline ?? '') || metaAuthor).replace(/\s+/g, ' ').trim().slice(0, 200),
    published: (parsed?.publishedTime ?? '') || published,
    text,
    word_count: words,
    url,
    links,
    truncated,
  }
}

/** Too little text to be the real page: probably needs JavaScript. */
export function looksEmpty(article: Pick<Article, 'word_count'>, html: string): boolean {
  if (article.word_count >= 120) return false
  return article.word_count < 40 || /enable javascript|requires javascript|<div id="(root|app|__next)">\s*<\/div>/i.test(html)
}

export function createReader(fetcher: Fetcher, renderHtml: HtmlRenderer | undefined, cache = new TtlCache()) {
  async function robotsOk(url: URL, signal?: AbortSignal): Promise<boolean> {
    const key = `robots:${url.origin}`
    try {
      const robots = await cache.get(key, TTL.robots, async () => {
        const res = await fetcher(`${url.origin}/robots.txt`, { accept: 'text/plain', timeoutMs: 8_000, maxBytes: 500_000, signal })
        // No robots.txt (or an error page) means no rules.
        if (res.status >= 400 || !/text\/plain/i.test(String(res.headers['content-type'] ?? 'text/plain'))) return [] as RobotsGroup[]
        return parseRobots(textOf(res))
      })
      return robotsAllows(robots.value, USER_AGENT.split('/')[0] as string, `${url.pathname}${url.search}`)
    } catch (error) {
      if (error instanceof LookoutError && error.code === 'blocked') throw error
      return true // robots.txt unreachable: treat as no rules, like crawlers do.
    }
  }

  return async function read(rawUrl: string, maxChars: number, signal?: AbortSignal): Promise<Article> {
    const url = new URL(rawUrl)
    if (!(await robotsOk(url, signal))) {
      throw new LookoutError('blocked', `${url.hostname}'s robots.txt asks automated readers not to read ${url.pathname}`)
    }
    let html = ''
    let finalUrl = url.href
    let direct: Omit<Article, 'via'> | undefined
    let directError: Error | undefined
    try {
      const res = await fetcher(url.href, { signal })
      finalUrl = res.url
      const type = String(res.headers['content-type'] ?? '')
      if (res.status >= 400) throw new LookoutError('http', `${url.hostname} answered ${res.status}`)
      if (type !== '' && !/html|xml|text\/plain/i.test(type)) throw new LookoutError('http', `that address is not a web page (${type.split(';')[0]})`)
      html = textOf(res)
      direct = /text\/plain/i.test(type)
        ? { title: url.pathname.split('/').pop() ?? '', byline: '', published: '', text: html.slice(0, maxChars), word_count: html.split(/\s+/).length, url: finalUrl, links: [], truncated: html.length > maxChars }
        : extractArticle(html, finalUrl, maxChars)
      if (!looksEmpty(direct, html)) return { ...direct, via: 'direct' }
    } catch (error) {
      if (error instanceof LookoutError && error.code === 'blocked') throw error
      directError = error instanceof Error ? error : new Error(String(error))
    }
    // Needs JavaScript, or the site refused a plain fetch (403 to bots): try the real browser.
    if (renderHtml !== undefined) {
      const rendered = await renderHtml(finalUrl, signal).catch(() => undefined)
      if (rendered !== undefined && rendered !== '') {
        const viaBrowser = extractArticle(rendered, finalUrl, maxChars)
        if (direct === undefined || viaBrowser.word_count > direct.word_count) return { ...viaBrowser, via: 'browser' }
      }
    }
    if (direct !== undefined) return { ...direct, via: 'direct' }
    throw directError ?? new LookoutError('network', 'could not read the page')
  }
}
