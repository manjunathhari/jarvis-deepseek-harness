/**
 * lookout_search: a real search API instead of scraping a search page, so there
 * is no "prove you're human". Backends in order of preference, each used only
 * when configured: Brave Search API, Tavily, then a self-hosted SearXNG. If one
 * fails the next is tried. Results are merged without duplicate addresses.
 */

import { fetchJson, LookoutError, type Fetcher } from './net.ts'

export type Freshness = 'day' | 'week' | 'month'

export interface SearchHit {
  title: string
  url: string
  snippet: string
  published_date?: string
  source: string
}

export interface SearchConfig {
  braveKey?: string
  tavilyKey?: string
  searxngUrl?: string
}

export interface SearchOutcome {
  backend: string
  results: SearchHit[]
  /** Backends that failed before this one answered, with why. */
  skipped: string[]
}

/** The same page, however it was linked: no fragment, no tracking parameters, no www, no trailing slash. */
export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw)
    u.hash = ''
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|mc_|ref$|ref_src$|at_medium$|at_campaign$)/i.test(key)) u.searchParams.delete(key)
    }
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    const path = u.pathname.replace(/\/+$/, '')
    const query = u.searchParams.toString()
    return `${host}${path}${query === '' ? '' : `?${query}`}`
  } catch {
    return raw.trim().toLowerCase()
  }
}

export function dedupe<T extends { url: string }>(items: T[]): T[] {
  const seen = new Set<string>()
  return items.filter(item => {
    const key = normalizeUrl(item.url)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function hostName(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

const clean = (s: unknown, max = 400): string =>
  String(s ?? '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim().slice(0, max)

interface Backend {
  name: string
  run(query: string, count: number, freshness: Freshness | undefined, signal?: AbortSignal): Promise<SearchHit[]>
}

function brave(fetcher: Fetcher, key: string): Backend {
  return {
    name: 'brave',
    async run(query, count, freshness, signal) {
      const params = new URLSearchParams({ q: query, count: String(Math.min(20, count)), safesearch: 'moderate', text_decorations: 'false' })
      if (freshness !== undefined) params.set('freshness', { day: 'pd', week: 'pw', month: 'pm' }[freshness])
      const data = await fetchJson<{ web?: { results?: Array<Record<string, unknown>> } }>(
        fetcher, `https://api.search.brave.com/res/v1/web/search?${params}`,
        { headers: { 'x-subscription-token': key }, signal },
      )
      return (data.web?.results ?? []).map(r => ({
        title: clean(r.title, 200),
        url: String(r.url ?? ''),
        snippet: clean(r.description),
        ...(r.page_age !== undefined ? { published_date: String(r.page_age) } : r.age !== undefined ? { published_date: String(r.age) } : {}),
        source: clean((r.profile as { name?: string } | undefined)?.name, 80) || hostName(String(r.url ?? '')),
      }))
    },
  }
}

function tavily(fetcher: Fetcher, key: string): Backend {
  return {
    name: 'tavily',
    async run(query, count, freshness, signal) {
      const data = await fetchJson<{ results?: Array<Record<string, unknown>> }>(fetcher, 'https://api.tavily.com/search', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({
          query, max_results: Math.min(20, count), search_depth: 'basic',
          topic: freshness === undefined ? 'general' : 'news',
          ...(freshness !== undefined ? { time_range: freshness } : {}),
        }),
        signal,
      })
      return (data.results ?? []).map(r => ({
        title: clean(r.title, 200),
        url: String(r.url ?? ''),
        snippet: clean(r.content),
        ...(r.published_date !== undefined ? { published_date: String(r.published_date) } : {}),
        source: hostName(String(r.url ?? '')),
      }))
    },
  }
}

function searxng(fetcher: Fetcher, base: string): Backend {
  return {
    name: 'searxng',
    async run(query, count, freshness, signal) {
      const params = new URLSearchParams({ q: query, format: 'json', safesearch: '1', language: 'en' })
      if (freshness !== undefined) params.set('time_range', freshness)
      const data = await fetchJson<{ results?: Array<Record<string, unknown>> }>(
        fetcher, `${base.replace(/\/+$/, '')}/search?${params}`, { signal },
      )
      return (data.results ?? []).slice(0, count * 2).map(r => ({
        title: clean(r.title, 200),
        url: String(r.url ?? ''),
        snippet: clean(r.content),
        ...(typeof r.publishedDate === 'string' && r.publishedDate !== '' ? { published_date: r.publishedDate } : {}),
        source: hostName(String(r.url ?? '')),
      }))
    },
  }
}

/**
 * `fetcher` reaches the public APIs (Brave, Tavily); `internalFetcher` reaches
 * the SearXNG container, which lives on the private Docker network.
 */
export function createSearch(config: SearchConfig, fetcher: Fetcher, internalFetcher: Fetcher) {
  const backends: Backend[] = []
  if (config.braveKey) backends.push(brave(fetcher, config.braveKey))
  if (config.tavilyKey) backends.push(tavily(fetcher, config.tavilyKey))
  if (config.searxngUrl) backends.push(searxng(internalFetcher, config.searxngUrl))

  return {
    backends: backends.map(b => b.name),
    async search(query: string, count: number, freshness: Freshness | undefined, signal?: AbortSignal): Promise<SearchOutcome> {
      if (backends.length === 0) {
        throw new LookoutError('network', 'no search backend is configured (set LOOKOUT_SEARXNG_URL, LOOKOUT_BRAVE_KEY or LOOKOUT_TAVILY_KEY on the server)')
      }
      const skipped: string[] = []
      for (const backend of backends) {
        try {
          const results = dedupe(
            (await backend.run(query, count, freshness, signal)).filter(r => /^https?:\/\//i.test(r.url) && r.title !== ''),
          ).slice(0, count)
          if (results.length === 0) {
            skipped.push(`${backend.name}: no results`)
            continue
          }
          return { backend: backend.name, results, skipped }
        } catch (error) {
          if (signal?.aborted === true) throw error
          skipped.push(`${backend.name}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (skipped.every(s => s.endsWith('no results'))) return { backend: backends.at(-1)?.name ?? 'none', results: [], skipped }
      throw new LookoutError('network', `every search backend failed (${skipped.join('; ')})`)
    },
  }
}
