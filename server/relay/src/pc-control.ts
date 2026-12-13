/**
 * Dan's hands on the PC: Windows-MCP (CursorTouch, MIT, pinned 0.9.1) runs on
 * the user's Windows PC, started and stopped by the PC app, and listens only
 * on the PC's Tailscale address for this server (auth key + IP allowlist).
 * The app hands the address and a fresh key over the existing link
 * (`pc.control` frame); this file connects to it as an MCP client and is the
 * policy point: which apps, which actions ask first, the session clock, the
 * audit log and the error book. See docs/pc-control.md.
 *
 * - Nothing works until the user turns "Let Dan use this PC" on, on the PC.
 * - `pc_start` asks once for a session: named apps, a purpose, up to 10 minutes.
 * - Inside a session Dan clicks, types and presses keys by element name. Risky
 *   names, dialogs, password fields and some keys ask again, each time.
 * - Every action takes a fresh Snapshot first, so names resolve against what is
 *   on screen now, and returns a fresh view after, so Dan needs fewer rounds.
 * - The user moving the mouse (Windows-MCP's takeover) ends the session.
 */

import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  actionCardReason, appOf, checkKey, describeScreen, findElement, parseSnapshot, userTookOver, type PcElement, type PcSnapshot,
} from './pc-policy.ts'
import type { McpResult } from './mcp.ts'

/** The PC's Windows-MCP, as the app announced it. */
export interface PcLink { url: string; key: string; version: string }

/** An MCP connection (McpClient in the relay; a fake in tests). */
export interface PcMcp {
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpResult>
  close(): Promise<void>
}

export type Outcome = 'allowed-once' | 'rejected' | 'cancelled'
/** Show a card on the PC orb and wait for the answer (one per tool call). */
export type Ask = (reason: string, signal?: AbortSignal) => Promise<Outcome>

export interface PcDeps {
  apps: string[]
  connect(link: PcLink): PcMcp
  audit(line: Record<string, unknown>): void
  report(e: { severity: 'info' | 'warn' | 'error'; kind: string; message: string; detail?: string }): void
  now(): number
  /** Session length in ms (default 10 min). */
  sessionMs?: number
}

export interface PcAnswer { ok: boolean; message: string }

interface Session { apps: string[]; why: string; until: number }

/** The version this policy was written and tested against. */
export const PINNED_VERSION = '0.9.1'
export const MAX_SESSION_MS = 10 * 60_000
const MAX_TEXT = 2_000

function textOf(result: McpResult): string {
  return result.content.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16)

export class PcHands {
  private link: PcLink | undefined
  private mcp: PcMcp | undefined
  private session: Session | undefined
  private lastSnap: PcSnapshot | undefined

  private readonly deps: PcDeps

  constructor(deps: PcDeps) { this.deps = deps }

  /** The app turned PC control on (or handed a new key after a restart). */
  attach(link: PcLink): void {
    if (this.link?.url === link.url && this.link.key === link.key) return
    void this.mcp?.close()
    this.link = link
    this.mcp = this.deps.connect(link)
    this.session = undefined
    if (link.version !== PINNED_VERSION) {
      this.deps.report({ severity: 'warn', kind: 'pc-version', message: `Windows-MCP on the PC is ${link.version}, not the pinned ${PINNED_VERSION}` })
    }
  }

  /** Turned off on the PC, or the PC's link went away. */
  detach(why: string): void {
    if (this.link === undefined) return
    void this.mcp?.close()
    this.link = undefined
    this.mcp = undefined
    this.endSession(why)
  }

  get attached(): boolean { return this.link !== undefined }
  get version(): string | undefined { return this.link?.version }
  get sessionApps(): string[] | undefined { return this.active()?.apps }

  /** Esc / force stop, pc_done, a takeover: no more actions without a new card. */
  endSession(why: string): void {
    if (this.session === undefined) return
    this.session = undefined
    this.deps.audit({ tool: 'session', outcome: 'ended', why })
  }

  private active(): Session | undefined {
    if (this.session !== undefined && this.deps.now() > this.session.until) {
      this.session = undefined
      this.deps.audit({ tool: 'session', outcome: 'expired' })
    }
    return this.session
  }

  private off(): PcAnswer | undefined {
    if (this.mcp === undefined) {
      return { ok: false, message: 'PC control is off. The user turns it on with "Let Dan use this PC" in the orb\'s right-click menu on the PC.' }
    }
    return undefined
  }

  private async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; text: string; took: boolean }> {
    try {
      const result = await this.mcp!.call(tool, args, signal)
      const text = textOf(result)
      const took = userTookOver(text)
      const bad = result.isError === true || /^Error\b/.test(text.trim())
      return { ok: !bad && !took, text, took }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.deps.report({ severity: 'warn', kind: 'pc-unreachable', message: `Windows-MCP did not answer: ${message.slice(0, 200)}` })
      return { ok: false, text: `The PC did not answer (${message.slice(0, 200)}).`, took: false }
    }
  }

  private took(tool: string): PcAnswer {
    this.endSession('user took the desktop')
    this.deps.report({ severity: 'info', kind: 'pc-user-took-over', message: `The user took the desktop back during ${tool}` })
    return { ok: false, message: 'The user took the desktop back (moved the mouse or pressed the takeover keys), so I stopped. Do not try again unless they ask.' }
  }

  private async snapshot(signal?: AbortSignal): Promise<{ snap?: PcSnapshot; fail?: PcAnswer }> {
    const r = await this.call('Snapshot', { use_vision: false, use_annotation: false, use_ui_tree: true }, signal)
    if (r.took) return { fail: this.took('Snapshot') }
    if (!r.ok) return { fail: { ok: false, message: `Could not read the screen: ${r.text.slice(0, 300)}` } }
    this.lastSnap = parseSnapshot(r.text)
    return { snap: this.lastSnap }
  }

  private view(intro: string, snap: PcSnapshot | undefined): PcAnswer {
    const apps = this.active()?.apps ?? this.deps.apps
    return { ok: true, message: snap === undefined ? intro : `${intro}\n${describeScreen(snap, apps)}` }
  }

  /** Free: what is on screen, limited to the apps Dan may use. */
  async look(signal?: AbortSignal): Promise<PcAnswer> {
    const off = this.off()
    if (off !== undefined) return off
    const { snap, fail } = await this.snapshot(signal)
    if (fail !== undefined) return fail
    const s = this.active()
    const left = s === undefined ? 'No session: use pc_start before clicking or typing.' : `Session: ${s.apps.join(', ')}, ${Math.max(0, Math.round((s.until - this.deps.now()) / 60_000))} min left.`
    return this.view(left, snap)
  }

  /** One card for a session: these apps, this purpose, up to 10 minutes. */
  async start(apps: string[], why: string, minutes: number | undefined, ask: Ask, signal?: AbortSignal): Promise<PcAnswer> {
    const off = this.off()
    if (off !== undefined) return off
    const wanted = [...new Set(apps.map(a => a.trim()).filter(Boolean))]
    const known = wanted.map(a => this.deps.apps.find(x => x.toLowerCase() === a.toLowerCase()))
    const unknown = wanted.filter((_, i) => known[i] === undefined)
    if (wanted.length === 0) return { ok: false, message: `Name the apps to use. Allowed: ${this.deps.apps.join(', ')}.` }
    if (unknown.length > 0) return { ok: false, message: `${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not on the list. Allowed: ${this.deps.apps.join(', ')}.` }
    const max = this.deps.sessionMs ?? MAX_SESSION_MS
    const ms = Math.min(max, Math.max(60_000, Math.round((minutes ?? max / 60_000) * 60_000)))
    const purpose = why.trim().slice(0, 160) || 'a task you asked for'
    const list = known as string[]
    const mins = Math.round(ms / 60_000)
    const outcome = await ask(`Dan wants to use ${list.join(', ')} on this PC for ${mins} minute${mins === 1 ? '' : 's'}: ${purpose}.`, signal)
    this.deps.audit({ tool: 'session', apps: list, why: purpose, minutes: mins, outcome })
    if (outcome !== 'allowed-once') return { ok: false, message: `Not approved (${outcome}). Nothing was done.` }
    this.session = { apps: list, why: purpose, until: this.deps.now() + ms }
    return { ok: true, message: `Session open: ${list.join(', ')} for ${mins} min. Use pc_open, then pc_click / pc_type / pc_keys. Call pc_done when finished.` }
  }

  private needSession(): Session | PcAnswer {
    const off = this.off()
    if (off !== undefined) return off
    const s = this.active()
    if (s === undefined) return { ok: false, message: 'No session is open (or it ran out). Ask with pc_start first.' }
    return s
  }

  /** Open an app from the session's list, or bring its window to the front. */
  async open(app: string, signal?: AbortSignal): Promise<PcAnswer> {
    const s = this.needSession()
    if (!('apps' in s)) return s
    const name = s.apps.find(a => a.toLowerCase() === app.trim().toLowerCase())
    if (name === undefined) return { ok: false, message: `${app} is not in this session (${s.apps.join(', ')}).` }
    const t0 = this.deps.now()
    const { snap: before, fail } = await this.snapshot(signal)
    if (fail !== undefined) return fail
    const window = before!.windows.find(w => appOf(w, [name]) !== undefined)
    const r = window === undefined
      ? await this.call('App', { mode: 'launch', name }, signal)
      : await this.call('App', { mode: 'switch', name: window }, signal)
    this.deps.audit({ tool: 'pc_open', app: name, how: window === undefined ? 'launch' : 'switch', outcome: r.ok ? 'ok' : 'failed', ms: this.deps.now() - t0 })
    if (r.took) return this.took('pc_open')
    if (!r.ok) return { ok: false, message: `Could not open ${name}: ${r.text.slice(0, 300)}` }
    if (window === undefined) await this.call('WaitFor', { condition: 'window', window_name: name, timeout: 6 }, signal)
    const { snap } = await this.snapshot(signal)
    return this.view(`${window === undefined ? 'Opened' : 'Switched to'} ${name}.`, snap)
  }

  /** Resolve a name on a fresh snapshot, inside the session's apps, with the focused window allowed. */
  private async target(s: Session, name: string, control: string | undefined, signal?: AbortSignal): Promise<{ el?: PcElement; fail?: PcAnswer }> {
    const { snap, fail } = await this.snapshot(signal)
    if (fail !== undefined) return { fail }
    if (snap!.focused === undefined || appOf(snap!.focused, s.apps) === undefined) {
      return { fail: { ok: false, message: `The window in front is an app Dan may not use, not ${s.apps.join(' or ')}. Use pc_open to bring the app forward.` } }
    }
    const found = findElement(snap!, name, s.apps, control)
    if (!found.ok) return { fail: { ok: false, message: `Not done: ${found.reason}.` } }
    if (appOf(found.element.top, s.apps) !== appOf(snap!.focused, s.apps)) {
      return { fail: { ok: false, message: `"${name}" is in ${found.element.top}, which is not the window in front. Use pc_open first.` } }
    }
    return { el: found.element }
  }

  private async cardFor(why: string | undefined, what: string, ask: Ask, signal?: AbortSignal): Promise<PcAnswer | undefined> {
    if (why === undefined) return undefined
    const outcome = await ask(`Dan wants to ${what} on this PC (${why}).`, signal)
    return outcome === 'allowed-once' ? undefined : { ok: false, message: `Not approved (${outcome}). Nothing was done.` }
  }

  async click(name: string, control: string | undefined, double: boolean, ask: Ask, signal?: AbortSignal): Promise<PcAnswer> {
    const s = this.needSession()
    if (!('apps' in s)) return s
    const t0 = this.deps.now()
    const { el, fail } = await this.target(s, name, control, signal)
    if (fail !== undefined) return fail
    const what = `click ${el!.ctrl} "${el!.name}" in ${el!.window}`
    const why = actionCardReason('click', el!)
    const refused = await this.cardFor(why, what, ask, signal)
    const base = { tool: 'pc_click', app: appOf(el!.top, s.apps), window: el!.window, element: el!.name, ctrl: el!.ctrl, approval: why === undefined ? 'session' : 'card' }
    if (refused !== undefined) { this.deps.audit({ ...base, outcome: 'refused' }); return refused }
    // The card took time: the screen may have moved, so resolve again before clicking.
    const label = why === undefined ? el!.label : (await this.target(s, name, control, signal)).el?.label
    if (label === undefined) return { ok: false, message: `"${name}" is no longer on screen. Nothing was clicked.` }
    const r = await this.call('Click', { label, clicks: double ? 2 : 1 }, signal)
    this.deps.audit({ ...base, outcome: r.ok ? 'ok' : r.took ? 'took-over' : 'failed', ms: this.deps.now() - t0 })
    if (r.took) return this.took('pc_click')
    if (!r.ok) return { ok: false, message: `Could not click "${name}": ${r.text.slice(0, 300)}` }
    const { snap } = await this.snapshot(signal)
    return this.view(`${double ? 'Double-clicked' : 'Clicked'} ${el!.ctrl} "${el!.name}".`, snap)
  }

  async type(field: string, text: string, clear: boolean, ask: Ask, signal?: AbortSignal): Promise<PcAnswer> {
    const s = this.needSession()
    if (!('apps' in s)) return s
    if (text.length > MAX_TEXT) return { ok: false, message: `That is ${text.length} characters; type at most ${MAX_TEXT} at a time.` }
    const t0 = this.deps.now()
    const { el, fail } = await this.target(s, field, undefined, signal)
    if (fail !== undefined) return fail
    const why = actionCardReason('type', el!)
    const what = el!.password ? `type ${text.length} hidden characters into "${el!.name}"` : `type "${text.slice(0, 80)}${text.length > 80 ? '…' : ''}" into "${el!.name}" in ${el!.window}`
    const refused = await this.cardFor(why, what, ask, signal)
    const base = { tool: 'pc_type', app: appOf(el!.top, s.apps), window: el!.window, element: el!.name, textLen: text.length, textSha: sha(text), approval: why === undefined ? 'session' : 'card' }
    if (refused !== undefined) { this.deps.audit({ ...base, outcome: 'refused' }); return refused }
    const label = why === undefined ? el!.label : (await this.target(s, field, undefined, signal)).el?.label
    if (label === undefined) return { ok: false, message: `"${field}" is no longer on screen. Nothing was typed.` }
    const r = await this.call('Type', { label, text, clear, caret_position: 'end', press_enter: false }, signal)
    this.deps.audit({ ...base, outcome: r.ok ? 'ok' : r.took ? 'took-over' : 'failed', ms: this.deps.now() - t0 })
    if (r.took) return this.took('pc_type')
    // Windows-MCP echoes the text; Dan's answer does not repeat a password.
    if (!r.ok) return { ok: false, message: `Could not type into "${field}": ${el!.password ? 'Windows-MCP refused.' : r.text.slice(0, 300)}` }
    const { snap } = await this.snapshot(signal)
    return this.view(`Typed ${el!.password ? 'the hidden text' : `${text.length} characters`} into "${el!.name}".`, snap)
  }

  async keys(raw: string, ask: Ask, signal?: AbortSignal): Promise<PcAnswer> {
    const s = this.needSession()
    if (!('apps' in s)) return s
    const k = checkKey(raw)
    if (!k.ok) return { ok: false, message: `Not pressed: ${k.reason}.` }
    const t0 = this.deps.now()
    const { snap, fail } = await this.snapshot(signal)
    if (fail !== undefined) return fail
    if (snap!.focused === undefined || appOf(snap!.focused, s.apps) === undefined) {
      return { ok: false, message: `The window in front is not ${s.apps.join(' or ')}, so no key was pressed. Use pc_open first.` }
    }
    const dialog = snap!.elements.find(e => e.focused)?.window
    const why = k.card ? `${raw} can save, print, open or close` : dialog !== undefined && actionCardReason('click', { window: dialog, name: '' } as PcElement) !== undefined ? `it is in the "${dialog}" dialog` : undefined
    const refused = await this.cardFor(why, `press ${raw} in ${snap!.focused}`, ask, signal)
    const base = { tool: 'pc_keys', app: appOf(snap!.focused, s.apps), window: snap!.focused, key: k.key, approval: why === undefined ? 'session' : 'card' }
    if (refused !== undefined) { this.deps.audit({ ...base, outcome: 'refused' }); return refused }
    const r = await this.call('Shortcut', { shortcut: k.key }, signal)
    this.deps.audit({ ...base, outcome: r.ok ? 'ok' : r.took ? 'took-over' : 'failed', ms: this.deps.now() - t0 })
    if (r.took) return this.took('pc_keys')
    if (!r.ok) return { ok: false, message: `Could not press ${raw}: ${r.text.slice(0, 300)}` }
    const after = await this.snapshot(signal)
    return this.view(`Pressed ${raw}.`, after.snap)
  }

  async scroll(direction: 'up' | 'down' | 'left' | 'right', amount: number, signal?: AbortSignal): Promise<PcAnswer> {
    const s = this.needSession()
    if (!('apps' in s)) return s
    const { snap, fail } = await this.snapshot(signal)
    if (fail !== undefined) return fail
    if (snap!.focused === undefined || appOf(snap!.focused, s.apps) === undefined) return { ok: false, message: 'The window in front is not in this session. Use pc_open first.' }
    const r = await this.call('Scroll', {
      type: direction === 'left' || direction === 'right' ? 'horizontal' : 'vertical', direction, wheel_times: Math.min(20, Math.max(1, Math.round(amount))),
    }, signal)
    this.deps.audit({ tool: 'pc_scroll', window: snap!.focused, direction, outcome: r.ok ? 'ok' : r.took ? 'took-over' : 'failed' })
    if (r.took) return this.took('pc_scroll')
    if (!r.ok) return { ok: false, message: `Could not scroll: ${r.text.slice(0, 300)}` }
    const after = await this.snapshot(signal)
    return this.view(`Scrolled ${direction}.`, after.snap)
  }

  /** Hand the desktop back and close the session. */
  async done(signal?: AbortSignal): Promise<PcAnswer> {
    const had = this.session !== undefined
    this.endSession('pc_done')
    if (this.mcp !== undefined) await this.call('ControlStatus', { release: true }, signal)
    return { ok: true, message: had ? 'Session closed; the desktop is the user\'s again.' : 'No session was open.' }
  }
}

/** Audit lines as JSON, one per action, never the typed text (its length and a short hash). */
export function auditFile(path: string, now: () => number = Date.now): (line: Record<string, unknown>) => void {
  let ready = false
  return (line) => {
    try {
      if (!ready) { mkdirSync(dirname(path), { recursive: true }); ready = true }
      appendFileSync(path, `${JSON.stringify({ at: new Date(now()).toISOString(), ...line })}\n`)
    } catch { /* the audit must never stop an action's answer; the error book has the failures */ }
  }
}
