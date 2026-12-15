/**
 * Dan's hands on the PC: agent-desktop (vercel-labs, Apache-2.0, pinned 1.4.1)
 * runs on the user's Windows PC, started and stopped by the PC app, over stdio.
 * Nothing on the PC listens on the network: each step goes to the PC as a
 * `pc.call` frame over the link the app already has, the PC's own guard
 * (app/dan-desk) checks it, and the trimmed answer comes back as `pc.result`.
 * This file is the policy point on the server: which apps, which actions ask
 * first, the session clock, the audit log and the error book. See docs/pc-control.md.
 *
 * - Nothing works until the user turns "Let Dan use this PC" on, on the PC.
 * - `pc_start` asks once for a session: named apps, a purpose, up to 10 minutes.
 * - Inside a session Dan clicks and types by element name. Risky names, dialogs
 *   and password fields ask again, each time.
 * - agent-desktop works headless: it never moves the mouse or takes focus, so
 *   the user can keep working. Refs belong to one snapshot, so every action
 *   takes a fresh snapshot first (and again after a card), and returns a fresh
 *   view after, so Dan needs fewer rounds. The PC's guard enforces this too:
 *   a ref works only as it was sent, and any action uses all of them up.
 * - After a card, the element is found again by its exact name and role in the
 *   same window, or nothing is done (never a near match).
 * - Without a session, pc_look shows names only, never the text in fields.
 * - The audit never holds typed text, not even a hash of it (only its length).
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  actionCardReason, appOfProcess, clickTool, describeOthers, describeWindow, dialogIds, findElement, isDialogSnapshot, isDialogTitle, isFileNameBox, fileNameProblem, isMenuSnapshot, isPassword,
  parseSnapshot, parseWindows, readReply, type Found, type PcApp, type PcReply, type PcSnapshot, type PcWindow,
} from './pc-policy.ts'

/** The PC's side of the link: one agent-desktop call, answered by the PC (or a fake in tests). */
export interface PcLink {
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; text?: string; error?: string }>
}

export type Outcome = 'allowed-once' | 'rejected' | 'cancelled'
/** Show a card on the PC orb and wait for the answer (one per tool call). */
export type Ask = (reason: string, signal?: AbortSignal) => Promise<Outcome>

export interface PcDeps {
  apps: PcApp[]
  audit(line: Record<string, unknown>): void
  report(e: { severity: 'info' | 'warn' | 'error'; kind: string; message: string; detail?: string }): void
  now(): number
  /** Session length in ms (default 10 min). */
  sessionMs?: number
}

export interface PcAnswer { ok: boolean; message: string }

interface Session { apps: PcApp[]; why: string; until: number }

/** The version this policy was written and tested against. */
export const PINNED_VERSION = '1.4.1'
export const MAX_SESSION_MS = 10 * 60_000
const MAX_TEXT = 2_000
/** At most this many of the session's windows are read per step. */
const MAX_WINDOWS = 4

interface View { window: PcWindow; snap: PcSnapshot }

export class PcHands {
  private link: PcLink | undefined
  private version: string | undefined
  private session: Session | undefined

  private readonly deps: PcDeps

  constructor(deps: PcDeps) { this.deps = deps }

  /** The app turned PC control on (or the link came back with it on). */
  attach(link: PcLink, version: string): void {
    const fresh = this.link === undefined
    this.link = link
    if (fresh) this.session = undefined
    if (this.version !== version && version !== PINNED_VERSION) {
      this.deps.report({ severity: 'warn', kind: 'pc-version', message: `agent-desktop on the PC is ${version}, not the pinned ${PINNED_VERSION}` })
    }
    this.version = version
  }

  /** Turned off on the PC, or the PC's link went away. */
  detach(why: string): void {
    if (this.link === undefined) return
    this.link = undefined
    this.version = undefined
    this.endSession(why)
  }

  get attached(): boolean { return this.link !== undefined }
  get pcVersion(): string | undefined { return this.version }
  get sessionApps(): string[] | undefined { return this.active()?.apps.map(a => a.name) }

  /** Esc / force stop, pc_done: no more actions without a new card. */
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
    if (this.link === undefined) {
      return { ok: false, message: 'PC control is off. The user turns it on with "Let Dan use this PC" in the orb\'s right-click menu on the PC.' }
    }
    return undefined
  }

  private async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<PcReply> {
    const link = this.link
    if (link === undefined) return { ok: false, code: 'OFF', message: 'PC control is off' }
    // A stopped reply sends nothing more to the PC.
    if (signal?.aborted === true) return { ok: false, code: 'STOPPED', message: 'the reply was stopped, so nothing more was sent' }
    try {
      const r = await link.call(tool, args, signal)
      // A failure is a failure, whatever text came with it.
      if (!r.ok) {
        const message = (r.error ?? 'the PC refused').slice(0, 300)
        if (/did not answer|offline|not answering/.test(message)) this.deps.report({ severity: 'warn', kind: 'pc-unreachable', message: `${tool}: ${message}` })
        return { ok: false, code: /^refused on the PC/.test(message) ? 'PC_REFUSED' : 'PC', message }
      }
      return readReply(r.text)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.deps.report({ severity: 'warn', kind: 'pc-unreachable', message: `${tool}: ${message.slice(0, 200)}` })
      return { ok: false, code: 'PC', message: `the PC did not answer (${message.slice(0, 200)})` }
    }
  }

  /** The PC's windows of the given apps (all allowed apps when none given). */
  /** Dialogs the PC left out of the last list (only when it blocks them), per process. */
  private dialogsOpen = new Map<string, number>()

  private async windows(apps: readonly PcApp[], signal?: AbortSignal): Promise<{ all?: PcWindow[]; mine?: PcWindow[]; hidden?: number; fail?: PcAnswer }> {
    const r = await this.call('desktop_list_windows', {}, signal)
    if (!r.ok) return { fail: { ok: false, message: `Could not list the PC's windows: ${r.message}` } }
    const all = parseWindows(r.data)
    const hidden = typeof r.data.other === 'number' ? r.data.other : 0
    this.dialogsOpen = new Map()
    const d = r.data.dialogs
    if (d !== null && typeof d === 'object' && !Array.isArray(d)) {
      for (const [process, n] of Object.entries(d as Record<string, unknown>)) {
        if (typeof n === 'number' && n > 0) this.dialogsOpen.set(process.toLowerCase(), Math.floor(n))
      }
    }
    const mine = all.filter(w => appOfProcess(w.process, apps) !== undefined)
    return { all, mine, hidden }
  }

  private async snapshot(window: PcWindow, signal?: AbortSignal): Promise<{ snap?: PcSnapshot; fail?: string }> {
    const r = await this.call('desktop_snapshot', { window_id: window.id, interactive_only: false, compact: true, max_depth: 14 }, signal)
    if (!r.ok) return { fail: `could not read "${window.title}": ${r.message}` }
    return { snap: parseSnapshot(r.data) }
  }

  /** Snapshots of the windows of these apps: dialogs first, then the rest, at most MAX_WINDOWS. */
  private async views(apps: readonly PcApp[], signal?: AbortSignal): Promise<{ views?: View[]; dialogs?: Set<string>; all?: PcWindow[]; hidden?: number; unread?: string[]; fail?: PcAnswer }> {
    const w = await this.windows(apps, signal)
    if (w.fail !== undefined) return { fail: w.fail }
    const dialogs = dialogIds(w.mine!)
    const order = [...w.mine!].filter(x => !x.minimized).sort((a, b) => Number(dialogs.has(b.id)) - Number(dialogs.has(a.id)) || Number(b.focused) - Number(a.focused))
    const views: View[] = []
    const unread: string[] = []
    for (const window of order.slice(0, MAX_WINDOWS)) {
      if (signal?.aborted === true) return { fail: { ok: false, message: 'Stopped. Nothing more was done on the PC.' } }
      const s = await this.snapshot(window, signal)
      if (s.snap === undefined) { unread.push(s.fail ?? `could not read "${window.title}"`); continue }
      // A picker or prompt drawn inside the window counts as a dialog too, whatever its title.
      if (isDialogSnapshot(s.snap)) dialogs.add(window.id)
      // An open menu (Notepad's File menu is a small window of its own) is not a dialog.
      else if (isMenuSnapshot(s.snap) && !isDialogTitle(window.title)) dialogs.delete(window.id)
      views.push({ window, snap: s.snap })
    }
    return { views, dialogs, all: w.all!, hidden: w.hidden!, unread }
  }

  private describe(views: View[], dialogs: Set<string>, all: PcWindow[], hidden: number, apps: readonly PcApp[], showValues = true): string {
    const parts = views.map(v => describeWindow(v.window, v.snap, appOfProcess(v.window.process, apps)?.name ?? v.window.process, dialogs.has(v.window.id), showValues))
    const shown = new Set(views.map(v => v.window.id))
    // Titles only for the apps this view is about (the session's, or the one asked for).
    parts.push(describeOthers(all.filter(w => !shown.has(w.id)), apps, hidden))
    // Only the apps this view is about: a dialog in another app is not this task's.
    let open = 0
    for (const [process, n] of this.dialogsOpen) if (appOfProcess(process, apps) !== undefined) open += n
    if (open > 0) {
      parts.push(`${open === 1 ? 'A dialog is' : `${open} dialogs are`} open (Save As, Open or a prompt). Dan cannot see or use dialogs; ask the user to answer ${open === 1 ? 'it' : 'them'}.`)
    }
    return parts.join('\n\n')
  }

  /** Free: what is open, and inside the allowed apps' windows. */
  async look(app: string | undefined, signal?: AbortSignal): Promise<PcAnswer> {
    const off = this.off()
    if (off !== undefined) return off
    const s = this.active()
    const pool = s?.apps ?? this.deps.apps
    const apps = app === undefined || app.trim() === '' ? pool : pool.filter(a => a.name.toLowerCase() === app.trim().toLowerCase())
    if (apps.length === 0) return { ok: false, message: `${app} is not ${s === undefined ? 'an app Dan may use' : 'in this session'}. Allowed: ${pool.map(a => a.name).join(', ')}.` }
    const v = await this.views(apps, signal)
    this.deps.audit({ tool: 'pc_look', apps: apps.map(a => a.name), session: s !== undefined, windows: v.views?.length ?? 0, outcome: v.fail === undefined ? 'ok' : 'failed' })
    if (v.fail !== undefined) return v.fail
    const left = s === undefined ? 'No session: use pc_start before clicking or typing.' : `Session: ${s.apps.map(a => a.name).join(', ')}, ${Math.max(0, Math.round((s.until - this.deps.now()) / 60_000))} min left.`
    return { ok: true, message: `${left}\n${this.describe(v.views!, v.dialogs!, v.all!, v.hidden!, apps, s !== undefined)}` }
  }

  /** One card for a session: these apps, this purpose, up to 10 minutes. */
  async start(apps: string[], why: string, minutes: number | undefined, ask: Ask, signal?: AbortSignal): Promise<PcAnswer> {
    const off = this.off()
    if (off !== undefined) return off
    const wanted = [...new Set(apps.map(a => a.trim()).filter(Boolean))]
    const known = wanted.map(a => this.deps.apps.find(x => x.name.toLowerCase() === a.toLowerCase()))
    const unknown = wanted.filter((_, i) => known[i] === undefined)
    const allowed = this.deps.apps.map(a => a.name).join(', ')
    if (wanted.length === 0) return { ok: false, message: `Name the apps to use. Allowed: ${allowed}.` }
    if (unknown.length > 0) return { ok: false, message: `${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not on the list. Allowed: ${allowed}.` }
    const max = this.deps.sessionMs ?? MAX_SESSION_MS
    const ms = Math.min(max, Math.max(60_000, Math.round((minutes ?? max / 60_000) * 60_000)))
    const purpose = why.trim().slice(0, 160) || 'a task you asked for'
    const list = known as PcApp[]
    const names = list.map(a => a.name)
    const mins = Math.round(ms / 60_000)
    const outcome = await ask(`Dan wants to use ${names.join(', ')} on this PC for ${mins} minute${mins === 1 ? '' : 's'}: ${purpose}.`, signal)
    this.deps.audit({ tool: 'session', apps: names, why: purpose, minutes: mins, outcome })
    if (outcome !== 'allowed-once') return { ok: false, message: `Not approved (${outcome}). Nothing was done.` }
    // Stopped, switched off or unplugged while the card was up: no session is opened.
    if (signal?.aborted === true) return { ok: false, message: 'Stopped. No session was opened.' }
    const gone = this.off()
    if (gone !== undefined) return gone
    this.session = { apps: list, why: purpose, until: this.deps.now() + ms }
    return { ok: true, message: `Session open: ${names.join(', ')} for ${mins} min. Use pc_open, then pc_click / pc_type / pc_scroll. Call pc_done when finished.` }
  }

  /** Just before acting: the same session is still open, the PC still attached, the reply not stopped. */
  private stillOn(s: Session, signal?: AbortSignal): PcAnswer | undefined {
    if (signal?.aborted === true) return { ok: false, message: 'Stopped. Nothing was done.' }
    if (this.link === undefined) return { ok: false, message: 'PC control went off. Nothing was done.' }
    if (this.active() !== s) return { ok: false, message: 'The session ended. Nothing was done.' }
    return undefined
  }

  private needSession(): Session | PcAnswer {
    const off = this.off()
    if (off !== undefined) return off
    const s = this.active()
    if (s === undefined) return { ok: false, message: 'No session is open (or it ran out). Ask with pc_start first.' }
    return s
  }

  /** Start an app from the session's list (an open one is used as it is; nothing is brought forward). */
  async open(app: string, signal?: AbortSignal): Promise<PcAnswer> {
    const s = this.needSession()
    if (!('apps' in s)) return s
    const target = s.apps.find(a => a.name.toLowerCase() === app.trim().toLowerCase())
    if (target === undefined) return { ok: false, message: `${app} is not in this session (${s.apps.map(a => a.name).join(', ')}).` }
    const t0 = this.deps.now()
    const before = await this.windows([target], signal)
    if (before.fail !== undefined) return before.fail
    let how = 'already open'
    if (before.mine!.length === 0) {
      const gone = this.stillOn(s, signal)
      if (gone !== undefined) return gone
      const r = await this.call('desktop_launch', { app: target.launch }, signal)
      how = 'launch'
      if (!r.ok) {
        this.deps.audit({ tool: 'pc_open', app: target.name, how, outcome: 'failed', ms: this.deps.now() - t0 })
        return { ok: false, message: `Could not open ${target.name}: ${r.message}` }
      }
      const process = typeof r.data.app === 'string' ? r.data.app : ''
      if (process !== '' && appOfProcess(process, [target]) === undefined) {
        this.deps.audit({ tool: 'pc_open', app: target.name, how, process, outcome: 'other-process' })
        return { ok: false, message: `${target.name} started as ${process}, which is not on its list, so Dan will not use it.` }
      }
    }
    this.deps.audit({ tool: 'pc_open', app: target.name, how, outcome: 'ok', ms: this.deps.now() - t0 })
    const v = await this.views([target], signal)
    if (v.fail !== undefined) return { ok: true, message: `${how === 'launch' ? 'Opened' : 'Already open:'} ${target.name}.` }
    return { ok: true, message: `${how === 'launch' ? 'Opened' : 'Already open:'} ${target.name}. It stays where it is; Dan works on it in the background.\n${this.describe(v.views!, v.dialogs!, v.all!, v.hidden!, [target])}` }
  }

  /** Resolve a name on fresh snapshots of the session's windows. */
  private async target(s: Session, name: string, role: string | undefined, signal?: AbortSignal, kind?: 'click' | 'type'): Promise<{ found?: Found; dialogs?: Set<string>; fail?: PcAnswer }> {
    const v = await this.views(s.apps, signal)
    if (v.fail !== undefined) return { fail: v.fail }
    if (v.views!.length === 0) {
      const why = v.unread!.length > 0 ? `Not done: ${v.unread!.join('; ')}.` : `None of ${s.apps.map(a => a.name).join(', ')} is open. Use pc_open first.`
      return { fail: { ok: false, message: why } }
    }
    const r = findElement(v.views!, name, role, kind, v.dialogs)
    if (!r.ok) return { fail: { ok: false, message: `Not done: ${r.reason}.` } }
    return { found: r.found, dialogs: v.dialogs! }
  }

  /**
   * After a card the screen may have moved: find the very element the card named again, by its
   * exact name and role, in the same window, and only if exactly one matches. Never a near match.
   */
  private async again(s: Session, f: Found, signal?: AbortSignal): Promise<Found | undefined> {
    const v = await this.views(s.apps, signal)
    const view = v.views?.find(x => x.window.id === f.window.id)
    if (view === undefined) return undefined
    const same = view.snap.elements.filter(e => e.ref !== undefined && e.name === f.el.name && e.role === f.el.role && !e.states.includes('disabled'))
    return same.length === 1 ? { el: same[0]!, window: view.window, snap: view.snap } : undefined
  }

  private async cardFor(why: string | undefined, what: string, ask: Ask, signal?: AbortSignal): Promise<PcAnswer | undefined> {
    if (why === undefined) return undefined
    const outcome = await ask(`Dan wants to ${what} on this PC (${why}).`, signal)
    return outcome === 'allowed-once' ? undefined : { ok: false, message: `Not approved (${outcome}). Nothing was done.` }
  }

  private async after(intro: string, s: Session, signal?: AbortSignal): Promise<PcAnswer> {
    const v = await this.views(s.apps, signal)
    if (v.fail !== undefined) return { ok: true, message: intro }
    return { ok: true, message: `${intro}\n${this.describe(v.views!, v.dialogs!, v.all!, v.hidden!, s.apps)}` }
  }

  async click(name: string, role: string | undefined, ask: Ask, signal?: AbortSignal): Promise<PcAnswer> {
    const s = this.needSession()
    if (!('apps' in s)) return s
    const t0 = this.deps.now()
    const { found, dialogs, fail } = await this.target(s, name, role, signal)
    if (fail !== undefined) return fail
    const f = found!
    const app = appOfProcess(f.window.process, s.apps)?.name
    const what = `click ${f.el.role} "${f.el.name}" in ${f.window.title}`
    const why = actionCardReason('click', f, dialogs!)
    const refused = await this.cardFor(why, what, ask, signal)
    const base = { tool: 'pc_click', app, window: f.window.title, element: f.el.name, role: f.el.role, approval: why === undefined ? 'session' : 'card' }
    if (refused !== undefined) { this.deps.audit({ ...base, outcome: 'refused' }); return refused }
    const g = why === undefined ? f : await this.again(s, f, signal)
    if (g === undefined) {
      this.deps.audit({ ...base, outcome: 'moved' })
      return { ok: false, message: `${f.el.role} "${f.el.name}" is no longer the one thing by that name in ${f.window.title}. Nothing was clicked.` }
    }
    const gone = this.stillOn(s, signal)
    if (gone !== undefined) { this.deps.audit({ ...base, outcome: 'stopped' }); return gone }
    const tool = clickTool(g.el)
    const r = await this.call(tool, { ref_id: g.el.ref! }, signal)
    this.deps.audit({ ...base, how: tool, outcome: r.ok ? 'ok' : `failed:${r.ok ? '' : r.code}`, ms: this.deps.now() - t0 })
    if (!r.ok) return { ok: false, message: `Could not click "${name}": ${r.message}` }
    return await this.after(`Clicked ${g.el.role} "${g.el.name}"${r.data.verified === true ? '' : ' (the app did not confirm it; check the view below)'}.`, s, signal)
  }

  async type(field: string, text: string, replace: boolean, ask: Ask, signal?: AbortSignal): Promise<PcAnswer> {
    const s = this.needSession()
    if (!('apps' in s)) return s
    if (text.length > MAX_TEXT) return { ok: false, message: `That is ${text.length} characters; type at most ${MAX_TEXT} at a time.` }
    const t0 = this.deps.now()
    const { found, dialogs, fail } = await this.target(s, field, undefined, signal, 'type')
    if (fail !== undefined) return fail
    const f = found!
    const hidden = isPassword(f.el)
    // A Save As or Open box's file name: a bare name only, set whole; the PC puts the Dan folder in front.
    const fileName = isFileNameBox(f.el)
    if (fileName) {
      const problem = fileNameProblem(text)
      if (problem !== undefined) return { ok: false, message: `Not set: ${problem}. Give just the file name, like "notes.txt"; the PC saves and opens files only in the Dan folder.` }
      replace = true
    }
    const why = actionCardReason('type', f, dialogs!)
    // The card never shows the text: it can be private, and the orb can be seen by others.
    const what = fileName
      ? `set the file name in ${f.window.title} (${text.length} character${text.length === 1 ? '' : 's'}; it goes in the Dan folder)`
      : `type ${text.length} ${hidden ? 'hidden ' : ''}character${text.length === 1 ? '' : 's'} into ${f.el.role} "${f.el.name}" in ${f.window.title}`
    const refused = await this.cardFor(why, what, ask, signal)
    const base = { tool: 'pc_type', app: appOfProcess(f.window.process, s.apps)?.name, window: f.window.title, element: f.el.name, textLen: text.length, replace, approval: why === undefined ? 'session' : 'card' }
    if (refused !== undefined) { this.deps.audit({ ...base, outcome: 'refused' }); return refused }
    const g = why === undefined ? f : await this.again(s, f, signal)
    if (g === undefined) {
      this.deps.audit({ ...base, outcome: 'moved' })
      return { ok: false, message: `"${f.el.name}" is no longer the one field by that name in ${f.window.title}. Nothing was typed.` }
    }
    const gone = this.stillOn(s, signal)
    if (gone !== undefined) { this.deps.audit({ ...base, outcome: 'stopped' }); return gone }
    const canInsert = g.el.actions.some(a => a.toLowerCase() === 'typetext')
    const r = replace || !canInsert
      ? await this.call('desktop_set_value', { ref_id: g.el.ref!, value: text }, signal)
      : await this.call('desktop_type', { ref_id: g.el.ref!, text }, signal)
    this.deps.audit({ ...base, how: replace || !canInsert ? 'set_value' : 'type', outcome: r.ok ? 'ok' : `failed:${r.ok ? '' : r.code}`, ms: this.deps.now() - t0 })
    if (!r.ok) return { ok: false, message: `Could not type into "${field}": ${hidden ? 'the PC refused.' : r.message}` }
    if (fileName) return await this.after('Set the file name; the PC put the Dan folder in front of it, so the file saves or opens there.', s, signal)
    return await this.after(`${replace || !canInsert ? 'Set' : 'Typed'} ${hidden ? 'the hidden text' : `${text.length} characters`} in "${g.el.name}".`, s, signal)
  }

  async scroll(name: string, direction: 'up' | 'down' | 'left' | 'right', amount: number, signal?: AbortSignal): Promise<PcAnswer> {
    const s = this.needSession()
    if (!('apps' in s)) return s
    const { found, fail } = await this.target(s, name, undefined, signal)
    if (fail !== undefined) return fail
    const f = found!
    const gone = this.stillOn(s, signal)
    if (gone !== undefined) return gone
    const r = await this.call('desktop_scroll', { ref_id: f.el.ref!, direction, amount: Math.min(20, Math.max(1, Math.round(amount))) }, signal)
    this.deps.audit({ tool: 'pc_scroll', window: f.window.title, element: f.el.name, direction, outcome: r.ok ? 'ok' : `failed:${r.ok ? '' : r.code}` })
    if (!r.ok) return { ok: false, message: `Could not scroll "${name}": ${r.message}` }
    return await this.after(`Scrolled "${f.el.name}" ${direction}.`, s, signal)
  }

  /** Close the session. */
  done(): PcAnswer {
    const had = this.session !== undefined
    this.endSession('pc_done')
    return { ok: true, message: had ? 'Session closed. Dan needs a new yes to use the PC again.' : 'No session was open.' }
  }
}

/** Audit lines as JSON, one per action, never the typed text (only its length). */
export function auditFile(path: string, now: () => number = Date.now): (line: Record<string, unknown>) => void {
  let ready = false
  return (line) => {
    try {
      if (!ready) { mkdirSync(dirname(path), { recursive: true }); ready = true }
      appendFileSync(path, `${JSON.stringify({ at: new Date(now()).toISOString(), ...line })}\n`)
    } catch { /* the audit must never stop an action's answer; the error book has the failures */ }
  }
}
