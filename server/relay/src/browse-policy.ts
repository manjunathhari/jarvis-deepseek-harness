/**
 * Rules for Dan's web browser: which addresses he may open, and which clicks
 * and typing need the user's yes on the orb first. Pure functions, no DSH
 * imports, so they are unit tested directly (test/browse-policy.test.mjs).
 *
 * The browser container has its own firewall that refuses private networks
 * (see server/browser/entrypoint.sh); these checks are the first line, and
 * they give Dan a plain reason instead of a network error.
 */

export type UrlVerdict = { ok: true; url: string } | { ok: false; reason: string }

/** Hostnames that name the server, the Docker network or the tailnet, never the public web. */
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home', '.home.arpa', '.intranet', '.corp', '.ts.net']

function ipv4Parts(host: string): number[] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (m === null) return undefined
  const parts = m.slice(1).map(Number)
  return parts.every(n => n <= 255) ? parts : undefined
}

/** True for loopback, private, link-local, CGNAT (Tailscale), multicast and reserved IPv4. */
export function isPrivateIpv4(host: string): boolean {
  const p = ipv4Parts(host)
  if (p === undefined) return false
  const [a, b] = p as [number, number, number, number]
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0)
    || (a === 198 && (b === 18 || b === 19))
}

/** Check an address before the browser goes there. Adds https:// when the scheme is missing. */
export function checkUrl(raw: string): UrlVerdict {
  const text = raw.trim()
  if (text === '') return { ok: false, reason: 'no address given' }
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return { ok: false, reason: 'that is not a web address' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: `only http and https pages can be opened, not ${url.protocol.replace(':', '')}` }
  }
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'addresses with a user name or password in them are not allowed' }
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (host.startsWith('[')) return { ok: false, reason: 'IPv6 addresses are not allowed; use the site\'s name' }
  if (/^\d+$/.test(host) || /^0x/i.test(host)) return { ok: false, reason: 'numeric addresses are not allowed' }
  if (ipv4Parts(host) !== undefined) {
    if (isPrivateIpv4(host)) return { ok: false, reason: 'private and local network addresses are off limits' }
    return { ok: true, url: url.href }
  }
  if (!host.includes('.')) return { ok: false, reason: 'local names (without a dot) are off limits' }
  if (host === 'localhost' || PRIVATE_SUFFIXES.some(s => host.endsWith(s))) {
    return { ok: false, reason: 'local and tailnet addresses are off limits' }
  }
  return { ok: true, url: url.href }
}

/** One element from Playwright's page snapshot. */
export interface SnapshotElement { ref: string; role: string; name: string }

/**
 * Find an element by its ref (e.g. "e12") in a Playwright MCP snapshot, whose
 * lines look like `- button "Add to cart" [ref=e12]` or `- link "Docs" [ref=e3] [cursor=pointer]:`.
 */
export function findElement(snapshot: string, ref: string): SnapshotElement | undefined {
  if (!/^[a-z0-9_-]{1,32}$/i.test(ref)) return undefined
  for (const line of snapshot.split('\n')) {
    if (!line.includes(`[ref=${ref}]`)) continue
    const m = /^\s*-\s+([a-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?/i.exec(line)
    if (m === null) return undefined
    return { ref, role: (m[1] ?? '').toLowerCase(), name: (m[2] ?? '').replace(/\\"/g, '"') }
  }
  return undefined
}

/** Words on a button or link that mean money, accounts, messages or changes. */
const RISKY = new RegExp([
  'buy', 'purchase', 'pay', 'payment', 'checkout', 'check out', 'order', 'place order', 'subscribe', 'donate', 'tip',
  'sign in', 'signin', 'log in', 'login', 'sign up', 'signup', 'register', 'create account', 'join',
  'submit', 'send', 'post', 'publish', 'reply', 'comment', 'share', 'tweet',
  'delete', 'remove', 'cancel subscription', 'unsubscribe', 'confirm', 'continue to payment', 'proceed',
  'book', 'reserve', 'rent', 'bid', 'transfer', 'withdraw', 'deposit', 'add to cart', 'add to basket', 'add to bag',
  'accept', 'agree', 'allow', 'authorize', 'authorise', 'connect', 'install', 'download', 'upload', 'save',
].map(w => w.replace(/ /g, '\\s*')).join('|'), 'i')
const RISKY_WORDS = new RegExp(`(^|[^a-z])(${RISKY.source})([^a-z]|$)`, 'i')

/** Fields whose content is secret or personal: what is typed there is never shown in full. */
const SECRET_FIELD = /pass(word|code|phrase)?|\bpin\b|otp|one[-\s]?time|verification|security code|\bcvv\b|\bcvc\b|card|iban|account number|ssn|social security/i
const SEARCH_FIELD = /search|query|find|look ?up|\bq\b/i

export type Gate = { needsApproval: false } | { needsApproval: true; reason: string }

function label(el: SnapshotElement | undefined, described: string): string {
  if (el === undefined) return `"${described.slice(0, 80)}" (not on the last page read)`
  return `${el.role} "${(el.name || described).slice(0, 80)}"`
}

/** Does clicking this element need the user's yes? Unknown elements do. */
export function clickGate(el: SnapshotElement | undefined, described: string, pageUrl: string): Gate {
  const where = hostOf(pageUrl)
  if (el === undefined) return { needsApproval: true, reason: `Dan wants to click ${label(el, described)} on ${where}.` }
  const words = `${el.name} ${described}`
  if (RISKY_WORDS.test(words)) return { needsApproval: true, reason: `Dan wants to click ${label(el, described)} on ${where}.` }
  if (el.role === 'button' && el.name.trim() === '' && described.trim() === '') {
    return { needsApproval: true, reason: `Dan wants to click an unlabelled button on ${where}.` }
  }
  return { needsApproval: false }
}

/** Is this field a secret one (password, card, code)? */
export function isSecretField(el: SnapshotElement | undefined, described: string): boolean {
  return SECRET_FIELD.test(`${el?.name ?? ''} ${described}`)
}

/** Typing is free only into a search box; anything else (names, emails, messages, passwords) needs a yes. */
export function typeGate(el: SnapshotElement | undefined, described: string, text: string, submit: boolean, pageUrl: string): Gate {
  const where = hostOf(pageUrl)
  const secret = isSecretField(el, described)
  const isSearch = el !== undefined && !secret
    && (el.role === 'searchbox' || ((el.role === 'textbox' || el.role === 'combobox') && SEARCH_FIELD.test(`${el.name} ${described}`)))
  if (isSearch) return { needsApproval: false }
  const shown = secret ? `${'•'.repeat(Math.min(text.length, 8))} (hidden)` : `"${text.slice(0, 120)}${text.length > 120 ? '…' : ''}"`
  return {
    needsApproval: true,
    reason: `Dan wants to type ${shown} into ${label(el, described)} on ${where}${submit ? ' and press Enter' : ''}.`,
  }
}

export function hostOf(pageUrl: string): string {
  try {
    return new URL(pageUrl).hostname || 'the page'
  } catch {
    return 'the page'
  }
}

/** Keys Dan may press. Enter only matters after typing, which already needed a yes outside search boxes. */
export const ALLOWED_KEYS = ['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp', 'Home', 'End', 'Space'] as const

/** Shorten a page snapshot for the model, keeping whole lines. */
export function trimSnapshot(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false }
  const cut = text.lastIndexOf('\n', max)
  return { text: text.slice(0, cut > max / 2 ? cut : max), truncated: true }
}

/** Read "- Page URL:" and "- Page Title:" from a Playwright MCP answer. */
export function pageFacts(text: string): { url: string; title: string } {
  return {
    url: /^- Page URL: (.*)$/m.exec(text)?.[1]?.trim() ?? '',
    title: /^- Page Title: (.*)$/m.exec(text)?.[1]?.trim() ?? '',
  }
}

/** The YAML part of a snapshot answer, without wrapper-only lines that carry no words. */
export function snapshotBody(text: string): string {
  const m = /```yaml\n([\s\S]*?)```/.exec(text)
  const body = m?.[1] ?? ''
  return body.split('\n').filter(l => !/^\s*- (generic|group|none|presentation)( \[ref=[^\]]+\])*:?$/.test(l)).join('\n').trimEnd()
}

/** One field for browse_fill. */
export interface FillField { ref: string; element: string; kind: 'textbox' | 'checkbox' | 'radio' | 'combobox' | 'slider'; value: string }

/**
 * Filling a form: one yes for the whole form when any field would need one on its own.
 * Text goes through typeGate (search boxes free), ticks and choices through clickGate
 * ("I agree", "Subscribe" ask), so a form never gets round the rules a field at a time would meet.
 */
export function fillGate(snapshot: string, fields: FillField[], pageUrl: string): Gate {
  const reasons: string[] = []
  for (const f of fields) {
    const el = findElement(snapshot, f.ref)
    const gate = f.kind === 'textbox'
      ? typeGate(el, f.element, f.value, false, pageUrl)
      : clickGate(el, `${f.element} ${f.value}`, pageUrl)
    if (gate.needsApproval) {
      reasons.push(f.kind === 'textbox'
        ? `${label(el, f.element)}: ${isSecretField(el, f.element) ? '(hidden)' : `"${f.value.slice(0, 60)}${f.value.length > 60 ? '…' : ''}"`}`
        : `${label(el, f.element)}: ${f.value.slice(0, 40)}`)
    }
  }
  if (reasons.length === 0) return { needsApproval: false }
  return { needsApproval: true, reason: `Dan wants to fill ${fields.length} field${fields.length === 1 ? '' : 's'} on ${hostOf(pageUrl)}: ${reasons.slice(0, 8).join('; ')}${reasons.length > 8 ? '; …' : ''}.` }
}

/**
 * The page script behind browse_scroll. Only numbers reach the page, clamped, so the
 * model never supplies code (there is no general "run a script" tool on purpose).
 */
export function scrollScript(to: 'top' | 'bottom' | undefined, dx: number | undefined, dy: number | undefined): string {
  const report = 'return { x: Math.round(window.scrollX), y: Math.round(window.scrollY), height: document.documentElement.scrollHeight }'
  if (to === 'top') return `() => { window.scrollTo(0, 0); ${report} }`
  if (to === 'bottom') return `() => { window.scrollTo(0, document.documentElement.scrollHeight); ${report} }`
  const clamp = (n: number | undefined, d: number) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(-20_000, Math.min(20_000, Math.round(n))) : d)
  return `() => { window.scrollBy(${clamp(dx, 0)}, ${clamp(dy, 600)}); ${report} }`
}
