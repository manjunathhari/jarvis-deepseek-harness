/** Who may connect to the relay: a device token, plus an optional Tailscale identity check. */

import { createHash, timingSafeEqual } from 'node:crypto'
import { request } from 'node:http'

export interface DeviceToken {
  name: string
  digest: Buffer
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/**
 * Parse `name:token,name2:token2`. Tokens shorter than 24 characters are
 * refused so a weak token cannot be configured by accident.
 */
export function parseDeviceTokens(spec: string | undefined): DeviceToken[] {
  if (spec === undefined || spec.trim() === '') return []
  return spec.split(',').map((entry) => {
    const at = entry.indexOf(':')
    if (at <= 0) throw new Error('JARVIS_DEVICE_TOKENS entries must look like name:token')
    const name = entry.slice(0, at).trim()
    const token = entry.slice(at + 1).trim()
    if (token.length < 24) throw new Error(`device token for "${name}" is too short (24+ characters)`)
    return { name, digest: digest(token) }
  })
}

/** The device name for a bearer header, or undefined when no token matches. */
export function matchDevice(tokens: readonly DeviceToken[], authorization: string | undefined): string | undefined {
  if (authorization === undefined || !authorization.startsWith('Bearer ')) return undefined
  const offered = digest(authorization.slice('Bearer '.length).trim())
  let found: string | undefined
  // Compare against every token so timing does not reveal which one matched.
  for (const token of tokens) {
    if (timingSafeEqual(token.digest, offered)) found ??= token.name
  }
  return found
}

/**
 * Ask the local Tailscale daemon which tailnet user owns a remote address.
 * Resolves to the login name, or undefined when the address is not a tailnet peer.
 */
export function tailscaleWhois(socketPath: string, address: string, port: number): Promise<string | undefined> {
  const host = address.includes(':') ? `[${address}]` : address
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath,
      path: `/localapi/v0/whois?addr=${encodeURIComponent(`${host}:${port}`)}`,
      headers: { Host: 'local-tailscaled.sock' },
      timeout: 2_000,
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { body += chunk })
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(undefined)
        try {
          const parsed = JSON.parse(body) as { UserProfile?: { LoginName?: unknown } }
          const login = parsed.UserProfile?.LoginName
          resolve(typeof login === 'string' ? login : undefined)
        } catch {
          resolve(undefined)
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error('tailscale whois timed out')))
    req.on('error', reject)
    req.end()
  })
}
