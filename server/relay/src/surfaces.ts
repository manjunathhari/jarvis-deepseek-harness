// What the user can see and where: the web routes the relay serves, the apps that connected
// (their build and what they can show), and windows an app refused. Sightglass's "ui" question
// reads it (docs/sightglass.md). Facts only from registrations and from what the apps say about
// themselves; nothing here is inferred by a model.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { redact } from './activity.ts'

export interface RouteRow {
  path: string
  kind: 'exact' | 'prefix'
  /** The plugin that registered it. */
  owner: string
  /** What the route is and who opens it, e.g. "Errors panel page, opened in a browser". */
  what: string
  served: boolean
  /** Why it is not served: refused at registration, or unregistered since. */
  why?: string
}

export interface Hello { platform: string; build: string; commit: string; windowKinds: string[]; notifyKinds: string[]; at: number }

export interface ClientRow {
  device: string
  phone: boolean
  /** When the device last connected. */
  seenAt: number
  /** What the app said on its current (or last) link; unset when it has not said hello on it. */
  hello?: Hello
}

export interface Refusal { device: string; at: number; error: string }

export const MAX_REFUSALS = 10
export const MAX_WINDOW_EVENTS = 60

/**
 * What happened to a window, for Sightglass's "trace": opened (the app said ok), refused (the app
 * said no), closed-app (the app's window.closed: the user closed it, or the app did), closed-dan
 * (Dan's window.close), lost (the device's link dropped while it was open).
 */
export type WindowEventKind = 'opened' | 'refused' | 'closed-app' | 'closed-dan' | 'lost'
export interface WindowEvent { at: number; kind: string; windowId: string; device: string; event: WindowEventKind; detail?: string }
const WINDOW_EVENTS: readonly WindowEventKind[] = ['opened', 'refused', 'closed-app', 'closed-dan', 'lost']
function validWindowEvent(e: unknown): e is WindowEvent {
  const o = e as WindowEvent
  return typeof e === 'object' && e !== null && Number.isFinite(o.at) && typeof o.kind === 'string' && /^[A-Za-z0-9._-]{1,32}$/.test(o.kind)
    && typeof o.windowId === 'string' && o.windowId.length <= 80 && typeof o.device === 'string' && o.device.length <= 64
    && WINDOW_EVENTS.includes(o.event) && (o.detail === undefined || typeof o.detail === 'string')
}
export const MAX_DEVICES = 12
const NAME = /^[A-Za-z0-9._-]{1,40}$/

/** Only well-formed rows from a saved file: anything else is dropped, never trusted. */
function validHello(h: unknown): h is Hello {
  const o = h as Hello
  const list = (x: unknown) => Array.isArray(x) && x.length <= 16 && x.every(k => typeof k === 'string' && NAME.test(k))
  return typeof h === 'object' && h !== null && NAME.test(String(o.platform)) && NAME.test(String(o.build)) && NAME.test(String(o.commit))
    && list(o.windowKinds) && list(o.notifyKinds) && Number.isFinite(o.at)
}
function validClient(c: unknown): c is ClientRow {
  const o = c as ClientRow
  return typeof c === 'object' && c !== null && typeof o.device === 'string' && o.device.length > 0 && o.device.length <= 64
    && typeof o.phone === 'boolean' && Number.isFinite(o.seenAt) && (o.hello === undefined || validHello(o.hello))
}

export class Surfaces {
  private readonly routeRows = new Map<string, RouteRow>()
  private readonly clientRows = new Map<string, ClientRow>()
  /** Devices that already said hello on their current link: one hello per link. */
  private readonly saidHello = new Set<string>()
  private refusalRows: Refusal[] = []
  private windowRows: WindowEvent[] = []
  private file: string | undefined

  /**
   * Keep what the apps said across restarts, so the board knows builds before they reconnect.
   * Called only while the board is on: with SIGHTGLASS=0 nothing is written.
   */
  load(file: string): void {
    this.file = file
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { clients?: unknown; refusals?: unknown; windows?: unknown }
      const clients = Array.isArray(saved.clients) ? saved.clients.filter(validClient) : []
      for (const c of clients.slice(0, MAX_DEVICES)) this.clientRows.set(c.device, { device: c.device, phone: c.phone, seenAt: c.seenAt, ...(c.hello ? { hello: c.hello } : {}) })
      const refusals: unknown[] = Array.isArray(saved.refusals) ? saved.refusals : []
      this.refusalRows = refusals.filter((r): r is Refusal => typeof (r as Refusal)?.device === 'string' && (r as Refusal).device.length <= 64 && typeof (r as Refusal).error === 'string' && Number.isFinite((r as Refusal).at))
        .slice(-MAX_REFUSALS).map(r => ({ device: r.device, at: r.at, error: redact(r.error).slice(0, 200) }))
      const windows: unknown[] = Array.isArray(saved.windows) ? saved.windows : []
      this.windowRows = windows.filter(validWindowEvent).slice(-MAX_WINDOW_EVENTS)
        .map(e => ({ at: e.at, kind: e.kind, windowId: e.windowId, device: e.device, event: e.event, ...(e.detail ? { detail: redact(e.detail).slice(0, 200) } : {}) }))
      this.trim()
    } catch { /* first start, or an unreadable file: start empty */ }
  }

  route(row: RouteRow): void {
    this.routeRows.set(`${row.kind}:${row.path}`, row)
  }

  /** The route's plugin stopped and took it off the web server. */
  unroute(path: string, kind: RouteRow['kind']): void {
    const row = this.routeRows.get(`${kind}:${path}`)
    if (row !== undefined) this.routeRows.set(`${kind}:${path}`, { ...row, served: false, why: 'unregistered since (its plugin stopped)' })
  }

  /**
   * A device connected (every app, old or new). Its earlier hello no longer speaks for this
   * link: the app may be another build now, so until it says hello again its build is not known.
   */
  seen(device: string, phone: boolean, now = Date.now()): void {
    this.saidHello.delete(device)
    this.clientRows.set(device, { device, phone, seenAt: now })
    this.trim()
    this.save()
  }

  /** The app said which build it is and what it shows: once per link; a repeat changes nothing. */
  hello(device: string, phone: boolean, h: Omit<Hello, 'at'>, now = Date.now()): boolean {
    if (this.saidHello.has(device)) return false
    this.saidHello.add(device)
    const row = this.clientRows.get(device)
    this.clientRows.set(device, { device, phone, seenAt: row?.seenAt ?? now, hello: { ...h, at: now } })
    this.trim()
    this.save()
    return true
  }

  /** A window the app would not open (window.ack ok:false), in the app's words, redacted. */
  refused(device: string, error: string, now = Date.now()): void {
    this.refusalRows = [...this.refusalRows, { device, at: now, error: redact(error).slice(0, 200) }].slice(-MAX_REFUSALS)
    this.save()
  }

  /** Something happened to a window (see WindowEvent); kept in order, the newest 60. */
  window(e: Omit<WindowEvent, 'at'>, now = Date.now()): void {
    const row: WindowEvent = { at: now, kind: e.kind.slice(0, 32), windowId: e.windowId.slice(0, 80), device: e.device.slice(0, 64), event: e.event, ...(e.detail ? { detail: redact(e.detail).slice(0, 200) } : {}) }
    this.windowRows = [...this.windowRows, row].slice(-MAX_WINDOW_EVENTS)
    this.save()
  }

  windows(): WindowEvent[] { return [...this.windowRows] }

  routes(): RouteRow[] { return [...this.routeRows.values()].sort((a, b) => a.path.localeCompare(b.path)) }
  clients(): ClientRow[] { return [...this.clientRows.values()].sort((a, b) => b.seenAt - a.seenAt) }
  refusals(): Refusal[] { return [...this.refusalRows] }

  private trim(): void {
    const keep = this.clients().slice(0, MAX_DEVICES).map(c => c.device)
    for (const d of [...this.clientRows.keys()]) if (!keep.includes(d)) this.clientRows.delete(d)
  }

  private save(): void {
    if (this.file === undefined) return
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify({ clients: this.clients(), refusals: this.refusalRows, windows: this.windowRows }, null, 2), { mode: 0o600 })
      renameSync(tmp, this.file)
    } catch { /* the board then knows only this start's devices */ }
  }
}

/** One registry for the whole relay: the pages register here as they register with the web server. */
export const surfaces = new Surfaces()

/** DSH's client module table (clientModules), as far as the board reads it. */
export interface ClientRegistry {
  graph(): { release?: { version: string; commit?: string }; entries: Array<{ id: string; inject?: string[] }> }
  /** The absolute path of an entry's client bundle, or undefined for an unknown id. */
  clientPath(id: string): string | undefined
}

export type PluginFrom = 'dsh' | 'image' | 'profile' | 'unknown'
export interface ClientPlugins {
  release?: { version: string; commit?: string }
  /** How many entries the table holds; at most MAX_CLIENT_ROWS are listed. */
  total: number
  entries: Array<{ id: string; version: string | null; from: PluginFrom; inject: string[] }>
}
export const MAX_CLIENT_ROWS = 300
const PACKAGE_NAME = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i

/** The package.json that owns a bundle: the nearest one up from it whose name is the entry's. */
function ownerVersion(bundle: string, id: string): string | null {
  let dir = dirname(bundle)
  for (let i = 0; i < 8; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown }
      if (pkg.name === id) return typeof pkg.version === 'string' ? pkg.version.slice(0, 40) : null
    } catch { /* no package.json here */ }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

/**
 * The admin screen's client plugins with their versions and where each lives, from DSH's own
 * table: the bundle path it loads (clientPath) says whether it is in the profile (pinned in the
 * image, or installed but not in the profile's bundles) or in the DSH install. Reads package.json files only.
 */
export function clientPlugins(reg: ClientRegistry, where: { profileDir?: string; pinned?: string[] }): ClientPlugins {
  const graph = reg.graph()
  const profileModules = where.profileDir === undefined ? undefined : join(where.profileDir, 'node_modules') + sep
  const entries = graph.entries.slice(0, MAX_CLIENT_ROWS).map(({ id, inject }) => {
    const deps = Array.isArray(inject) ? inject.filter((x): x is string => typeof x === 'string').slice(0, 20) : []
    if (!PACKAGE_NAME.test(id)) return { id: id.slice(0, 80), version: null, from: 'unknown' as const, inject: deps }
    let bundle: string | undefined
    try { bundle = reg.clientPath(id) } catch { bundle = undefined }
    if (bundle === undefined) return { id, version: null, from: 'unknown' as const, inject: deps }
    const version = ownerVersion(bundle, id)
    const inProfile = profileModules !== undefined && bundle.startsWith(profileModules)
    const from: PluginFrom = inProfile ? (where.pinned?.includes(id) ? 'image' : 'profile') : 'dsh'
    return { id, version, from, inject: deps }
  })
  return { ...(graph.release ? { release: { version: graph.release.version, ...(graph.release.commit ? { commit: graph.release.commit } : {}) } } : {}), total: graph.entries.length, entries }
}
