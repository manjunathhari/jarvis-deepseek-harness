/**
 * Lookout's own HTTP client. The brain's container can reach the gate, the DSH
 * admin screen and the tailnet, so every request is checked twice: the address
 * text (checkUrl), and every IP the name resolves to, at connect time, through
 * the socket's own DNS lookup (so a name cannot resolve to a public IP for the
 * check and a private one for the connection). Redirects are followed by hand,
 * each hop checked again. No cookies, no credentials, an honest User-Agent,
 * 15 s per attempt, one retry, and a byte cap.
 */

import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { checkUrl, isPrivateIpv4 } from '../browse-policy.ts'

export const USER_AGENT = 'JarvisLookout/0.1 (personal assistant; +https://github.com/manjunathhari/jarvis-deepseek-harness)'

export interface FetchOptions {
  accept?: string
  /** Extra headers (API keys). Never logged. */
  headers?: Record<string, string>
  method?: 'GET' | 'POST'
  body?: string
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal
}

export interface FetchResult {
  status: number
  /** The final address, after redirects. */
  url: string
  headers: IncomingHttpHeaders
  body: Buffer
}

/** How Lookout reaches the web. Swapped for a fake in the tests. */
export type Fetcher = (url: string, options?: FetchOptions) => Promise<FetchResult>

export class LookoutError extends Error {
  readonly code: 'blocked' | 'timeout' | 'network' | 'too-large' | 'http'
  constructor(code: LookoutError['code'], message: string) {
    super(message)
    this.code = code
  }
}

/** True for IPv6 addresses that are not global unicast (loopback, ULA, link-local, mapped private v4...). */
export function isPrivateIpv6(address: string): boolean {
  const a = address.toLowerCase()
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a)
  if (mapped !== null) return isPrivateIpv4(mapped[1] as string)
  // Only 2000::/3 is the public internet; 2001:db8::/32 is documentation.
  if (!/^[23][0-9a-f]{0,3}:/.test(a)) return true
  return a.startsWith('2001:db8:') || a.startsWith('2002:')
}

export function isPrivateAddress(address: string, family: number): boolean {
  return family === 6 ? isPrivateIpv6(address) : isPrivateIpv4(address)
}

/** A DNS lookup that refuses names resolving to any non-public address. */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error !== null) return callback(error, '', 0)
    const list = addresses as unknown as LookupAddress[]
    const bad = list.find(a => isPrivateAddress(a.address, a.family))
    if (bad !== undefined || list.length === 0) {
      const err = Object.assign(new Error(`${hostname} points to a private address`), { code: 'LOOKOUT_PRIVATE' })
      return callback(err, '', 0)
    }
    if ((options as { all?: boolean }).all === true) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list)
    const first = list[0] as LookupAddress
    callback(null, first.address, first.family)
  })
}

function decode(stream: NodeJS.ReadableStream, encoding: string | undefined): NodeJS.ReadableStream {
  switch ((encoding ?? '').trim().toLowerCase()) {
    case 'gzip': case 'x-gzip': return stream.pipe(createGunzip())
    case 'deflate': return stream.pipe(createInflate())
    case 'br': return stream.pipe(createBrotliDecompress())
    default: return stream
  }
}

interface Hop { status: number; headers: IncomingHttpHeaders; body: Buffer }

function once(url: URL, options: FetchOptions, lookup: LookupFunction): Promise<Hop> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const maxBytes = options.maxBytes ?? 4_000_000
  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    const req = send(url, {
      method: options.method ?? 'GET',
      lookup,
      headers: {
        'user-agent': USER_AGENT,
        accept: options.accept ?? 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-GB,en;q=0.9',
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...options.headers,
      },
      signal: options.signal,
      timeout: timeoutMs,
    }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      const body = decode(res, res.headers['content-encoding'] as string | undefined)
      body.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          req.destroy(new LookoutError('too-large', `the page is larger than ${Math.round(maxBytes / 1_000_000)} MB`))
          return
        }
        chunks.push(chunk)
      })
      body.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      body.on('error', reject)
    })
    const timer = setTimeout(() => req.destroy(new LookoutError('timeout', `no answer within ${timeoutMs / 1000} s`)), timeoutMs)
    req.on('close', () => clearTimeout(timer))
    req.on('timeout', () => req.destroy(new LookoutError('timeout', `no answer within ${timeoutMs / 1000} s`)))
    req.on('error', (error: Error & { code?: string }) => {
      if (error instanceof LookoutError) return reject(error)
      if (error.code === 'LOOKOUT_PRIVATE') return reject(new LookoutError('blocked', error.message))
      reject(new LookoutError('network', error.message))
    })
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

/**
 * Build a fetcher. `allowPrivate` exists only for the tests' local servers.
 */
export function createFetcher(opts: { allowPrivate?: boolean } = {}): Fetcher {
  const lookup = opts.allowPrivate === true ? (dnsLookup as unknown as LookupFunction) : guardedLookup
  async function hops(raw: string, options: FetchOptions): Promise<FetchResult> {
    let current = raw
    for (let hop = 0; hop <= 5; hop++) {
      let url: URL
      if (opts.allowPrivate === true) {
        url = new URL(current)
      } else {
        const verdict = checkUrl(current)
        if (!verdict.ok) throw new LookoutError('blocked', `${current} is off limits: ${verdict.reason}`)
        url = new URL(verdict.url)
        if (isIP(url.hostname) === 4 && isPrivateIpv4(url.hostname)) throw new LookoutError('blocked', 'private address')
      }
      const res = await once(url, options, lookup)
      const location = res.headers.location
      if (res.status >= 300 && res.status < 400 && typeof location === 'string' && location !== '') {
        current = new URL(location, url).href
        continue
      }
      return { status: res.status, url: url.href, headers: res.headers, body: res.body }
    }
    throw new LookoutError('network', 'too many redirects')
  }
  return async (url, options = {}) => {
    try {
      return await hops(url, options)
    } catch (error) {
      // Retry once, but not what can never work (blocked, too large) or what the caller cancelled.
      if (!(error instanceof LookoutError) || error.code === 'blocked' || error.code === 'too-large' || options.signal?.aborted === true) throw error
      return await hops(url, options)
    }
  }
}

/** The body as text, honouring the charset when Node knows it. */
export function textOf(result: FetchResult): string {
  const type = String(result.headers['content-type'] ?? '')
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1]?.toLowerCase()
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(result.body)
  } catch {
    return new TextDecoder('utf-8').decode(result.body)
  }
}

/** Fetch JSON; non-2xx is an error carrying the status. */
export async function fetchJson<T>(fetcher: Fetcher, url: string, options: FetchOptions = {}): Promise<T> {
  let res = await fetcher(url, { accept: 'application/json', ...options })
  // Busy or rate limited (shared servers hit this): wait as asked, up to 3 s, and try once more.
  if (res.status === 429 || res.status === 503) {
    const asked = Number(res.headers['retry-after'])
    const waitMs = Number.isFinite(asked) && asked > 0 ? Math.min(3, asked) * 1000 : 1500
    await new Promise(resolve => setTimeout(resolve, waitMs))
    if (options.signal?.aborted !== true) res = await fetcher(url, { accept: 'application/json', ...options })
  }
  if (res.status < 200 || res.status >= 300) throw new LookoutError('http', `${new URL(url).hostname} answered ${res.status}`)
  try {
    return JSON.parse(textOf(res)) as T
  } catch {
    throw new LookoutError('http', `${new URL(url).hostname} did not send JSON`)
  }
}
