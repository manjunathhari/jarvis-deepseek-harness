/**
 * lookout_news: headlines from RSS/Atom feeds, merged across sources, with the
 * same story from several feeds kept once (the earliest source).
 *
 * Default feeds: BBC, The Guardian, NPR and Al Jazeera. Reuters and AP no
 * longer publish public RSS feeds, so they are not defaults; any feed can be
 * set with LOOKOUT_NEWS_FEEDS.
 */

import { DOMParser } from 'linkedom'
import { textOf, type Fetcher } from './net.ts'

export interface NewsItem {
  headline: string
  summary: string
  url: string
  source: string
  published: string
}

export const DEFAULT_FEEDS = [
  'https://feeds.bbci.co.uk/news/world/rss.xml',
  'https://www.theguardian.com/world/rss',
  'https://feeds.npr.org/1004/rss.xml',
  'https://www.aljazeera.com/xml/rss/all.xml',
]

/** BBC regional and topic feeds, used when the user names a region or section. */
const BBC = 'https://feeds.bbci.co.uk/news'
export const REGION_FEEDS: Record<string, string> = {
  uk: `${BBC}/uk/rss.xml`, world: `${BBC}/world/rss.xml`, asia: `${BBC}/world/asia/rss.xml`,
  india: `${BBC}/world/asia/india/rss.xml`, china: `${BBC}/world/asia/china/rss.xml`, europe: `${BBC}/world/europe/rss.xml`,
  us: `${BBC}/world/us_and_canada/rss.xml`, usa: `${BBC}/world/us_and_canada/rss.xml`, america: `${BBC}/world/us_and_canada/rss.xml`,
  canada: `${BBC}/world/us_and_canada/rss.xml`, africa: `${BBC}/world/africa/rss.xml`, 'middle east': `${BBC}/world/middle_east/rss.xml`,
  'latin america': `${BBC}/world/latin_america/rss.xml`, australia: `${BBC}/world/australia/rss.xml`,
}
export const TOPIC_FEEDS: Record<string, string> = {
  business: `${BBC}/business/rss.xml`, technology: `${BBC}/technology/rss.xml`, tech: `${BBC}/technology/rss.xml`,
  science: `${BBC}/science_and_environment/rss.xml`, environment: `${BBC}/science_and_environment/rss.xml`,
  health: `${BBC}/health/rss.xml`, politics: `${BBC}/politics/rss.xml`, entertainment: `${BBC}/entertainment_and_arts/rss.xml`,
  arts: `${BBC}/entertainment_and_arts/rss.xml`, education: `${BBC}/education/rss.xml`,
}

const strip = (s: string): string =>
  s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim()

function sourceName(feedUrl: string, channelTitle: string): string {
  const host = (() => {
    try { return new URL(feedUrl).hostname } catch { return '' }
  })()
  if (/bbc/.test(host)) return 'BBC'
  if (/guardian/.test(host)) return 'The Guardian'
  if (/npr/.test(host)) return 'NPR'
  if (/aljazeera/.test(host)) return 'Al Jazeera'
  if (/reuters/.test(host)) return 'Reuters'
  if (/apnews/.test(host)) return 'AP'
  return channelTitle.split(/[-|:]/)[0]?.trim() || host.replace(/^www\.|^feeds\./, '')
}

function toIso(date: string): string {
  const t = Date.parse(date)
  return Number.isNaN(t) ? '' : new Date(t).toISOString()
}

/** Parse RSS 2.0 or Atom. */
export function parseFeed(xml: string, feedUrl: string): NewsItem[] {
  const doc = new DOMParser().parseFromString(xml, 'text/xml')
  const channelTitle = strip(doc.querySelector('channel > title, feed > title')?.textContent ?? '')
  const source = sourceName(feedUrl, channelTitle)
  const items: NewsItem[] = []
  for (const item of doc.querySelectorAll('item, entry')) {
    const get = (sel: string) => item.querySelector(sel)?.textContent ?? ''
    const linkEl = item.querySelector('link')
    const url = (linkEl?.getAttribute('href') ?? '') || strip(linkEl?.textContent ?? '') || strip(get('guid'))
    const headline = strip(get('title'))
    if (headline === '' || !/^https?:\/\//.test(url)) continue
    items.push({
      headline: headline.slice(0, 300),
      summary: strip(get('description') || get('summary') || get('content')).slice(0, 400),
      url,
      source,
      published: toIso(get('pubDate') || get('published') || get('updated') || get('dc\\:date')),
    })
  }
  return items
}

const STOP = new Set('a an the of in on at to for and or but is are was were be by with as from after over into says said its it this that new up out'.split(' '))
function tokens(headline: string): Set<string> {
  return new Set(headline.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w)))
}
function similar(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false
  let shared = 0
  for (const w of a) if (b.has(w)) shared++
  return shared / Math.min(a.size, b.size) >= 0.6 && shared >= 3
}

/** Keep one copy of each story, from the source that had it first. */
export function mergeStories(lists: NewsItem[][]): NewsItem[] {
  const all = lists.flat().sort((x, y) => (x.published || '9').localeCompare(y.published || '9'))
  const kept: Array<{ item: NewsItem; words: Set<string> }> = []
  const urls = new Set<string>()
  for (const item of all) {
    const words = tokens(item.headline)
    if (urls.has(item.url) || kept.some(k => similar(k.words, words))) continue
    urls.add(item.url)
    kept.push({ item, words })
  }
  // Newest first for reading out.
  return kept.map(k => k.item).sort((x, y) => (y.published || '').localeCompare(x.published || ''))
}

/** Pick feeds for a topic/region request. */
export function chooseFeeds(configured: string[], topic: string | undefined, region: string | undefined): { feeds: string[]; filter: string | undefined } {
  const t = topic?.trim().toLowerCase() ?? ''
  const r = region?.trim().toLowerCase() ?? ''
  const feeds: string[] = []
  if (r !== '' && REGION_FEEDS[r] !== undefined) feeds.push(REGION_FEEDS[r] as string)
  if (t !== '' && TOPIC_FEEDS[t] !== undefined) feeds.push(TOPIC_FEEDS[t] as string)
  if (feeds.length > 0) return { feeds, filter: undefined }
  const filter = [t, r].filter(Boolean).join(' ') || undefined
  return { feeds: configured, filter }
}

export function matchesFilter(item: NewsItem, filter: string): boolean {
  const words = filter.toLowerCase().split(/\s+/).filter(w => w.length > 1)
  const hay = `${item.headline} ${item.summary}`.toLowerCase()
  return words.every(w => hay.includes(w))
}

export async function getNews(
  fetcher: Fetcher, feedUrls: string[], filter: string | undefined, count: number, signal?: AbortSignal,
): Promise<{ items: NewsItem[]; failed: string[] }> {
  const failed: string[] = []
  const lists = await Promise.all(feedUrls.map(async url => {
    try {
      const res = await fetcher(url, { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml', signal, maxBytes: 3_000_000 })
      if (res.status >= 400) throw new Error(`answered ${res.status}`)
      return parseFeed(textOf(res), url)
    } catch (error) {
      failed.push(`${url}: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }))
  if (lists.every(l => l.length === 0) && failed.length > 0) throw new Error(`no feed could be read (${failed.join('; ')})`)
  let items = mergeStories(lists)
  if (filter !== undefined) items = items.filter(i => matchesFilter(i, filter))
  return { items: items.slice(0, count), failed }
}
