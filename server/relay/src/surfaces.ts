// What the user can see and where: the web routes the relay serves, the apps that connected
// (their build and what they can show), and windows an app refused. Sightglass's "ui" question
// reads it (docs/sightglass.md). Facts only from registrations and from what the apps say about
// themselves; nothing here is inferred by a model.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface RouteRow {
  path: string
  kind: 'exact' | 'prefix'
  /** The plugin that registered it. */
  owner: string
  /** What the route is and who opens it, e.g. "Errors panel page, opened in a browser". */
  what: string
  served: boolean
  /** Why it is not served (the web server refused the registration). */
  why?: string
}

export interface ClientRow {
  device: string
  phone: boolean
  /** When the device last connected. */
  seenAt: number
  /** Unset until the app says who it is: an app older than client.hello never does. */
  hello?: { platform: string; build: string; commit: string; windowKinds: string[]; notifyKinds: string[]; at: number }
}

export interface Refusal { device: string; at: number; error: string }

const MAX_REFUSALS = 10
const MAX_DEVICES = 12

export class Surfaces {
  private readonly routeRows = new Map<string, RouteRow>()
  private readonly clientRows = new Map<string, ClientRow>()
  private refusalRows: Refusal[] = []
  private file: string | undefined

  /** Keep what the apps said across restarts, so the board knows builds before they reconnect. */
  load(file: string): void {
    this.file = file
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { clients?: ClientRow[]; refusals?: Refusal[] }
      for (const c of saved.clients ?? []) if (typeof c?.device === 'string') this.clientRows.set(c.device, c)
      this.refusalRows = (saved.refusals ?? []).filter(r => typeof r?.device === 'string' && typeof r.error === 'string').slice(-MAX_REFUSALS)
    } catch { /* first start, or an unreadable file: start empty */ }
  }

  route(row: RouteRow): void {
    this.routeRows.set(`${row.kind}:${row.path}`, row)
  }

  /** A device connected (every app, old or new). */
  seen(device: string, phone: boolean, now = Date.now()): void {
    const row = this.clientRows.get(device)
    this.clientRows.set(device, { ...(row ?? {}), device, phone, seenAt: now })
    this.trim()
    this.save()
  }

  /** The app said which build it is and what it shows. */
  hello(device: string, phone: boolean, h: Omit<NonNullable<ClientRow['hello']>, 'at'>, now = Date.now()): void {
    const row = this.clientRows.get(device)
    this.clientRows.set(device, { device, phone, seenAt: row?.seenAt ?? now, hello: { ...h, at: now } })
    this.trim()
    this.save()
  }

  /** A window the app would not open (window.ack ok:false). Only the app's own words are kept. */
  refused(device: string, error: string, now = Date.now()): void {
    this.refusalRows = [...this.refusalRows, { device, at: now, error: error.slice(0, 200) }].slice(-MAX_REFUSALS)
    this.save()
  }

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
      writeFileSync(tmp, JSON.stringify({ clients: this.clients(), refusals: this.refusalRows }, null, 2), { mode: 0o600 })
      renameSync(tmp, this.file)
    } catch { /* the board then knows only this start's devices */ }
  }
}

/** One registry for the whole relay: the pages register here as they register with the web server. */
export const surfaces = new Surfaces()

/** The client module table's view (DSH's clientModules.graph()), as far as the board reads it. */
export interface ClientGraph { release?: { version: string; commit?: string }; entries: Array<{ id: string }> }

const PACKAGE_NAME = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i

function versionAt(file: string): string | null {
  try {
    const v = (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version
    return typeof v === 'string' ? v.slice(0, 40) : null
  } catch {
    return null
  }
}

/**
 * The admin screen's client plugins with their versions and where each came from: the DSH
 * install, the image (pinned in the profile) or the profile at runtime. Reads package.json files only.
 */
export function clientPlugins(graph: ClientGraph, where: { profileDir?: string; dshDir?: string; pinned?: string[] }): NonNullable<import('./sightglass-questions.ts').UiFacts['clientPlugins']> {
  const entries = graph.entries.slice(0, 300).map(({ id }) => {
    if (!PACKAGE_NAME.test(id)) return { id: id.slice(0, 80), version: null, from: 'dsh' as const }
    const inProfile = where.profileDir === undefined ? null : versionAt(join(where.profileDir, 'node_modules', id, 'package.json'))
    if (inProfile !== null) return { id, version: inProfile, from: where.pinned?.includes(id) ? 'image' as const : 'runtime' as const }
    const inDsh = where.dshDir === undefined ? null
      : versionAt(join(where.dshDir, 'node_modules', id, 'package.json')) ?? versionAt(join(where.dshDir, '..', '..', id, 'package.json'))
    return { id, version: inDsh, from: 'dsh' as const }
  })
  return { ...(graph.release ? { release: { version: graph.release.version, ...(graph.release.commit ? { commit: graph.release.commit } : {}) } } : {}), entries }
}
