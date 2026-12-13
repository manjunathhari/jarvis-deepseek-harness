/**
 * network_info: one read-only tool that answers "what is this server and can it reach the
 * internet" — the machine's hostname, its non-internal IP addresses (IPv4 first, at most
 * three, never MACs) and whether the internet is reachable (one cheap DNS lookup with a
 * ≤1500 ms timeout), as one short plain-English line.
 *
 * Kept free of DSH imports (except defineTool/Context, inside
 * registerNetworkInfoTool) so the tests run the pure parts directly.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { lookup } from 'node:dns/promises'
import { hostname, networkInterfaces } from 'node:os'

export interface InternetReading { reachable: boolean | null; reason?: string }
export interface NetworkReadings {
  hostname: string | null
  addresses: string[]
  internet: InternetReading
}

/** The machine's hostname, or null when it cannot be read. Never throws. */
export function readHostname(): string | null {
  try {
    const h = hostname()
    return h === '' ? null : h
  } catch {
    return null
  }
}

const v4 = (family: string): boolean => family === 'IPv4' || family === '4'

/** The interface name's first whitespace word, capped so very long names stay short. */
function shortIface(name: string): string {
  const first = name.trim().split(/\s+/)[0] ?? ''
  return first.length > 16 ? first.slice(0, 16) : first
}

/**
 * The machine's non-internal IPv4/IPv6 addresses, deduped and sorted IPv4 before IPv6
 * (a stable sort keeps the OS order within each family). Each is `"<shortIface> <address>"`;
 * MAC addresses are never included. Never throws.
 */
export function readAddresses(): string[] {
  try {
    const seen = new Set<string>()
    const found: { name: string; address: string; family: string }[] = []
    for (const [name, entries] of Object.entries(networkInterfaces())) {
      for (const e of entries ?? []) {
        if (e.internal) continue
        if (e.address === undefined || seen.has(e.address)) continue
        seen.add(e.address)
        found.push({ name, address: e.address, family: e.family ?? '' })
      }
    }
    found.sort((a, b) => Number(v4(b.family)) - Number(v4(a.family)))
    return found.map(({ name, address }) => `${shortIface(name)} ${address}`)
  } catch {
    return []
  }
}

/**
 * One cheap DNS lookup raced against an unref'd timer, so the check never hangs the relay
 * and never throws. `reachable: true` on success; `false` with a reason for the failures a
 * lookup reports (`no DNS`, `timeout`, `refused`); `null` for anything unexpected.
 */
export async function checkInternet(timeoutMs = 1500): Promise<InternetReading> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('DNS lookup timed out'), { code: 'ETIMEDOUT' })), timeoutMs)
    timer.unref()
  })
  try {
    await Promise.race([lookup('example.com'), timeout])
    return { reachable: true }
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : ''
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { reachable: false, reason: 'no DNS' }
    if (code === 'ETIMEDOUT') return { reachable: false, reason: 'timeout' }
    if (code === 'ECONNREFUSED') return { reachable: false, reason: 'refused' }
    return { reachable: null }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** All three live readings at once. Never throws: each reader reports its own null. */
export async function readNetworkInfo(timeoutMs = 1500): Promise<NetworkReadings> {
  return {
    hostname: readHostname(),
    addresses: readAddresses(),
    internet: await checkInternet(timeoutMs),
  }
}

/**
 * One short line, e.g. `Hostname my-host · Addresses eth0 10.0.0.2, wlan0 10.0.0.3 · Internet reachable`.
 * Addresses are capped at three; each clause degrades to a plain "not available"/"unknown" line.
 */
export function describeNetwork(r: NetworkReadings): string {
  const parts: string[] = []
  parts.push(r.hostname === null ? 'Hostname not available' : `Hostname ${r.hostname}`)
  const addrs = r.addresses.slice(0, 3)
  parts.push(addrs.length === 0 ? 'Addresses not available' : `Addresses ${addrs.join(', ')}`)
  const { reachable, reason } = r.internet
  if (reachable === true) parts.push('Internet reachable')
  else if (reachable === false) parts.push(`Internet not reachable (${reason ?? 'unknown'})`)
  else parts.push('Reachability unknown')
  return parts.join(' · ')
}

export const NETWORK_INFO_RULES = `Network info: when Dan asks for the server's hostname, IP address(es) or whether the internet is reachable, call network_info instead of running shell commands like netstat or ping, and read its one line back plainly; add no more than one sentence of your own.`

export interface NetworkInfoHost {
  /** Override for tests: the readings to report; default reads the live system. */
  read?(): NetworkReadings | Promise<NetworkReadings>
  /** The DNS lookup timeout in milliseconds (default 1500). */
  timeoutMs?: number
}

export function registerNetworkInfoTool(ctx: Context, host: NetworkInfoHost = {}): void {
  ctx.tools.register(defineTool({
    name: 'network_info',
    description: 'Report the server\'s own network facts: its hostname, its non-internal IP addresses (IPv4 first, at most three, never MACs) and whether the internet is reachable, as one short line. Read-only, no approval needed.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
      },
      render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
    },
    async execute() {
      const readings = await (host.read?.() ?? readNetworkInfo(host.timeoutMs ?? 1500))
      return { ok: true, message: describeNetwork(readings) }
    },
  }))
}
