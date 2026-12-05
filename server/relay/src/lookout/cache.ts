/**
 * A small in-memory cache with a fresh time and a stale time. Fresh entries are
 * served without asking the network; stale ones (up to a day old) only when the
 * network fails, marked as cached with their age, so Dan can say "as of an hour ago".
 */

export interface Cached<T> {
  value: T
  /** When the value was fetched (ISO time). */
  fetchedAt: string
  /** True when this came from the cache rather than the network just now. */
  cached: boolean
  /** Seconds since it was fetched. */
  ageSeconds: number
  /** Set when the network failed and an older copy was returned instead. */
  staleBecause?: string
}

interface Entry { value: unknown; at: number }

export class TtlCache {
  private readonly entries = new Map<string, Entry>()
  private readonly maxEntries: number
  private readonly staleMs: number
  private readonly now: () => number

  constructor(opts: { maxEntries?: number; staleMs?: number; now?: () => number } = {}) {
    this.maxEntries = opts.maxEntries ?? 400
    this.staleMs = opts.staleMs ?? 24 * 3600_000
    this.now = opts.now ?? Date.now
  }

  /**
   * Serve `key` from the cache if younger than `ttlMs`, else run `load`. When
   * `load` fails and an older copy (within the stale window) exists, return it.
   */
  async get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<Cached<T>> {
    const hit = this.entries.get(key)
    const now = this.now()
    if (hit !== undefined && now - hit.at < ttlMs) return this.wrap(hit as { value: T; at: number }, true)
    try {
      const value = await load()
      this.set(key, value, now)
      return this.wrap({ value, at: now }, false)
    } catch (error) {
      if (hit !== undefined && now - hit.at < this.staleMs) {
        return { ...this.wrap(hit as { value: T; at: number }, true), staleBecause: error instanceof Error ? error.message : String(error) }
      }
      throw error
    }
  }

  private set(key: string, value: unknown, at: number): void {
    this.entries.delete(key)
    this.entries.set(key, { value, at })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  private wrap<T>(entry: { value: T; at: number }, cached: boolean): Cached<T> {
    return {
      value: entry.value,
      fetchedAt: new Date(entry.at).toISOString(),
      cached,
      ageSeconds: Math.max(0, Math.round((this.now() - entry.at) / 1000)),
    }
  }
}

export const TTL = {
  search: 10 * 60_000,
  read: 60 * 60_000,
  weather: 15 * 60_000,
  news: 5 * 60_000,
  robots: 6 * 3600_000,
} as const
