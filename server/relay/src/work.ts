/**
 * Dan's Work window (docs/work-window.md): the user's work as one brain, built from the work
 * map (work-map.ts) and the files under the map's dan: folders on the PC, with side panels
 * that only SHOW what lives elsewhere (to-dos, Alfred plans waiting, routines, the map's log).
 *
 * - brain.json: rebuilt every night (02:40 local, after the map check) and on work_refresh.
 *   The relay asks the PC to list each dan: folder on the map (read-only, depth 3), then the
 *   jarvis-workmap program turns map + listing into nodes and links. Saved with builtAt.
 * - Show, don't store: every panel is read fresh when the window opens or refreshes, and
 *   carries its own time, so the window can mark what is old.
 * - The window is on the PC (phase 1). Dan drives it with work_open / work_view /
 *   work_refresh / work_close; the user can do the same with the mouse. Nothing in the window
 *   changes the user's files; only the user ticks a to-do done.
 * Kept free of DSH imports (except defineTool, inside registerWorkTools) so the tests run it directly.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Scheduler, localDate } from './scheduler.ts'
import { MAP_FILE, runWorkmap, type CheckRecord, type WorkMapHost } from './work-map.ts'

export const BRAIN_FILE = 'brain.json'
export const BRAIN_TIME = '02:40'
/** dan: folders the walk lists, and how many at once. */
export const MAX_WALK_FOLDERS = 40
export const WALK_PARALLEL = 4
export const WALK_DEPTH = 3
/** The whole Work frame must stay under the gate's 2 MB for frames from the server. */
export const MAX_WORK_BYTES = 1_600_000
export const NEXT_DAYS = 14
export const MAX_ACTIVITY = 30

export const VIEWS = ['rings', 'circle', 'areas', 'links', 'timeline', 'orbit'] as const
export const KINDS = ['area', 'file', 'skill', 'routine', 'app'] as const

export interface BrainNode { id: string; kind: string; label: string; area: string; layer: string; path: string; note: string; changed: number; links: number }
export interface Brain { nodes: BrainNode[]; links: Array<{ s: number; t: number }>; areas: Array<{ slug: string; title: string; count: number }>; dropped: number }
export interface SavedBrain { builtAt: number; pc: boolean; walked: number; brain: Brain }

export interface Walked { path: string; kind: string; modified?: number }
export interface RoutineRow { id: string; name: string; when: string; next?: number; last?: number; outcome?: string; note?: string }
export interface TodoRow { id: number; text: string; due?: string; time?: string; tag?: string; done?: string }
export interface WaitRow { what: string; who: string; since?: number }
export interface ActivityRow { at: number; op: string; message: string }
/**
 * One of Alfred's jobs as the Jobs panel shows it (from the same worker board as his Jobs
 * dashboard). Steps and their states are two flat lists: the gate allows the Work data only
 * five levels deep.
 */
export interface JobRow {
  id: string; what: string; state: string
  section: 'waiting' | 'running' | 'recent'
  /** What the user is asked for, when the job waits on them. */
  ask?: string
  steps: string[]
  /** Per step: d (done), r (running now), p (pending). */
  stepState: string[]
  action?: string
  tests?: { passed: number; failed: number; last?: string; lastPass?: boolean }
  /** Alfred's helpers, one line: "2 (survey, reviewer)". */
  helpers?: string
  /** Where a stopped job stopped; log is its last lines, one string (depth limit). */
  failure?: { step: string; error: string; log: string }
  spent?: number; budget?: number
  pr?: number
  at: number
}
/** Jobs shown: everything waiting or running, then the newest finished ones. */
export const MAX_JOBS = 8
export const RECENT_JOBS = 3

/** What the window's controls are set to. Dan's work_view and the user's clicks change it. */
export interface ViewState {
  view: typeof VIEWS[number]; area?: string; kind?: string; search?: string; focus?: string
  names: boolean; motion: boolean
}

export const DEFAULT_VIEW: ViewState = { view: 'rings', names: false, motion: true }

export interface WorkHost {
  isDan(agent: unknown): boolean
  map: WorkMapHost
  dir: string
  /** The PC lists one folder of Dan's (read-only). undefined: the PC is offline or refused. */
  walk(path: string): Promise<Walked[] | undefined>
  routines(): RoutineRow[]
  todos(): Promise<TodoRow[]>
  waiting(): WaitRow[]
  /** Alfred's jobs for the Jobs panel (none when Alfred is off). */
  jobs?(): JobRow[]
  /** The device the current request came from. */
  askerDevice(): 'pc' | 'phone' | undefined
  windows: {
    openWindows(): Array<{ windowId: string; kind: string }>
    command(frame: Record<string, unknown>, timeoutMs?: number): Promise<{ ok: boolean; error?: string }>
    /** A work.cmd to the device that has the window; false if it is not connected. */
    send(frame: Record<string, unknown>): boolean
  }
  log(message: string): void
  now?: () => number
}

// ── pure helpers (unit tested) ──

/** Turns brain.json into a frame part that fits the gate's limit: file nodes go last-first. */
export function fitBrain(brain: Brain, max = MAX_WORK_BYTES): { brain: Brain; cut: number } {
  let b = brain
  let cut = 0
  while (JSON.stringify(b).length > max) {
    const files = b.nodes.map((n, i) => n.kind === 'file' ? i : -1).filter(i => i >= 0)
    if (files.length === 0) break
    const drop = new Set(files.slice(Math.max(0, files.length - Math.max(50, Math.ceil(files.length / 5)))))
    const nodes = b.nodes.filter((_, i) => !drop.has(i))
    const remap = new Map<number, number>()
    let j = 0
    b.nodes.forEach((_, i) => { if (!drop.has(i)) remap.set(i, j++) })
    const links = b.links.flatMap(l => remap.has(l.s) && remap.has(l.t) ? [{ s: remap.get(l.s)!, t: remap.get(l.t)! }] : [])
    cut += drop.size
    b = { ...b, nodes, links, dropped: b.dropped + drop.size }
  }
  return { brain: b, cut }
}

/** To-dos due in the next `days` days (and any overdue), soonest first; done ones left out. */
export function upcoming(items: TodoRow[], today: string, days = NEXT_DAYS): Array<TodoRow & { overdue: boolean }> {
  const end = addDays(today, days)
  return items
    .filter(i => i.done === undefined && i.due !== undefined && i.due <= end)
    .map(i => ({ ...i, overdue: i.due! < today }))
    .sort((a, b) => `${a.due} ${a.time ?? '24:00'}`.localeCompare(`${b.due} ${b.time ?? '24:00'}`))
    .slice(0, 40)
}

export function addDays(date: string, days: number): string {
  const t = Date.parse(`${date}T12:00:00Z`) + days * 86_400_000
  return new Date(t).toISOString().slice(0, 10)
}

/** The map's log (log.jsonl), newest first, last 7 days. */
export function activityOf(log: string, now: number, max = MAX_ACTIVITY): ActivityRow[] {
  const since = now - 7 * 86_400_000
  const rows: ActivityRow[] = []
  for (const line of log.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line) as { at?: string; op?: string; message?: string }
      const at = Date.parse(e.at ?? '')
      if (!Number.isFinite(at) || at < since) continue
      rows.push({ at, op: String(e.op ?? '').slice(0, 20), message: String(e.message ?? '').replace(/\s+/g, ' ').slice(0, 160) })
    } catch { /* a torn line */ }
  }
  return rows.sort((a, b) => b.at - a.at).slice(0, max)
}

/** Map check problems as waiting rows (the user fixes them, or asks Dan to). */
export function checkWaiting(r: CheckRecord | undefined): WaitRow[] {
  if (!r || r.report.errors + r.report.warnings === 0) return []
  const n = r.report.errors + r.report.warnings
  return [{ what: `Work map: ${n} problem${n === 1 ? '' : 's'} to look at`, who: 'you', since: r.at }]
}

export function viewText(v: ViewState): string {
  const parts = [`${v.view} view`]
  if (v.area) parts.push(`area ${v.area}`)
  if (v.kind) parts.push(`only ${v.kind}s`)
  if (v.search) parts.push(`search "${v.search}"`)
  if (v.focus) parts.push(`focus on ${v.focus}`)
  if (v.names) parts.push('names on')
  if (!v.motion) parts.push('motion off')
  return parts.join(', ')
}

export function brainText(s: SavedBrain | undefined, now: number): string {
  if (!s) return 'The brain has not been built yet.'
  const files = s.brain.nodes.filter(n => n.kind === 'file' && n.id.startsWith('f:')).length
  const hours = Math.round((now - s.builtAt) / 3_600_000)
  const age = hours < 1 ? 'less than an hour ago' : `${hours} hour${hours === 1 ? '' : 's'} ago`
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
  return `${s.brain.nodes.length} dots (${plural(s.brain.areas.length, 'area')}, ${plural(files, 'file')} from the PC${s.brain.dropped ? `, ${s.brain.dropped} more left out` : ''}), built ${age}${s.pc ? '' : ' without the PC (it was offline)'}.`
}

/** Finds a node by name for "focus on": exact label first, then the label that contains it. */
export function findNode(brain: Brain, name: string): BrainNode | undefined {
  const q = name.trim().toLowerCase()
  if (!q) return undefined
  return brain.nodes.find(n => n.label.toLowerCase() === q || n.id.toLowerCase() === q)
    ?? brain.nodes.find(n => n.label.toLowerCase().includes(q))
}

// ── the brain store ──

export class BrainStore {
  readonly file: string
  private seq = 0
  constructor(dir: string) { this.file = join(dir, BRAIN_FILE) }
  async read(): Promise<SavedBrain | undefined> {
    try { return JSON.parse(await readFile(this.file, 'utf8')) as SavedBrain } catch { return undefined }
  }
  async write(s: SavedBrain): Promise<void> {
    await mkdir(join(this.file, '..'), { recursive: true })
    const tmp = `${this.file}.${process.pid}.${++this.seq}.tmp`
    await writeFile(tmp, JSON.stringify(s))
    await rename(tmp, this.file)
  }
}

/** Lists the map's dan: folders on the PC (a few at a time) and builds the brain. */
export async function buildBrain(host: WorkHost, store: BrainStore): Promise<SavedBrain> {
  const files = await host.map.store.read()
  const paths = files[MAP_FILE] ? (await runWorkmap(host.map.bin, { cmd: 'paths', files })).paths as string[] : []
  const walk: Record<string, Walked[]> = {}
  let pc = false
  const list = paths.slice(0, MAX_WALK_FOLDERS)
  let next = 0
  const worker = async () => {
    while (next < list.length) {
      const p = list[next++]!
      const got = await host.walk(p)
      if (got) { walk[p] = got; pc = true }
    }
  }
  if (host.map.pc.connected()) {
    pc = true
    await Promise.all(Array.from({ length: Math.min(WALK_PARALLEL, list.length) }, worker))
  }
  const routines = host.routines().map(r => ({ id: r.id, name: r.name, note: r.when, ...(r.last ? { last: Math.floor(r.last / 1000) } : {}) }))
  const brain = (await runWorkmap(host.map.bin, { cmd: 'brain', files, walk, routines }, 10_000)).brain as Brain
  const saved: SavedBrain = { builtAt: (host.now ?? Date.now)(), pc, walked: Object.keys(walk).length, brain }
  await store.write(saved)
  return saved
}

/** Everything the window shows, read fresh now; each panel carries its own time. */
export async function snapshot(host: WorkHost, store: BrainStore, view: ViewState): Promise<Record<string, unknown>> {
  const now = (host.now ?? Date.now)()
  const zone = host.map.zone()
  const today = localDate(zone, now)
  const saved = await store.read()
  const fitted = saved ? fitBrain(saved.brain) : undefined
  const check = await host.map.store.lastCheck()
  let log = ''
  try { log = await readFile(join(host.map.store.dir, 'log.jsonl'), 'utf8') } catch { /* no changes yet */ }
  let todos: TodoRow[] = []
  let todoError: string | undefined
  try { todos = await host.todos() } catch (e) { todoError = e instanceof Error ? e.message : String(e) }
  const routines = host.routines()
  return {
    view,
    zone, today,
    brain: fitted?.brain ?? { nodes: [], links: [], areas: [], dropped: 0 },
    status: {
      builtAt: saved?.builtAt ?? 0, pc: saved?.pc ?? false, walked: saved?.walked ?? 0,
      checkedAt: check?.at ?? 0, errors: check?.report.errors ?? 0, warnings: check?.report.warnings ?? 0,
      areas: check?.report.areas ?? saved?.brain.areas.length ?? 0, entries: check?.report.entries ?? 0,
    },
    next: { items: upcoming(todos, today), asOf: now, ...(todoError ? { error: todoError.slice(0, 160) } : {}) },
    waiting: { items: [...host.waiting(), ...checkWaiting(check)].slice(0, 20), asOf: now },
    routines: { items: routines.slice(0, 20), asOf: now },
    activity: { items: activityOf(log, now), asOf: now },
    jobs: jobsPart(host, now),
  }
}

/** The Jobs panel's part of the data: waiting first, then running, then the newest finished. */
export function jobsPart(host: Pick<WorkHost, 'jobs'>, now: number): { items: JobRow[]; asOf: number; off?: boolean } {
  if (!host.jobs) return { items: [], asOf: now, off: true }
  const all = host.jobs()
  const order = { waiting: 0, running: 1, recent: 2 }
  const live = all.filter(j => j.section !== 'recent').sort((a, b) => order[a.section] - order[b.section] || b.at - a.at)
  const recent = all.filter(j => j.section === 'recent').sort((a, b) => b.at - a.at).slice(0, RECENT_JOBS)
  return { items: [...live, ...recent].slice(0, MAX_JOBS), asOf: now }
}

// ── the window and Dan's tools ──

export interface WorkWindow { id?: string; view: ViewState }

export function registerWorkTools(ctx: Context, host: WorkHost): { refresh(): Promise<SavedBrain>; scheduler: Scheduler; jobsChanged(): void } {
  const store = new BrainStore(host.dir)
  const win: WorkWindow = { view: { ...DEFAULT_VIEW } }
  const isOpen = () => win.id !== undefined && host.windows.openWindows().some(w => w.windowId === win.id && w.kind === 'work')

  async function open(): Promise<{ ok: boolean; message: string }> {
    if (host.askerDevice() === 'phone') return { ok: false, message: 'The Work window is on the PC for now; the phone gets it later. Tell the user it opens on the PC.' }
    if (!(await store.read())) await buildBrain(host, store).catch(e => host.log(`work brain: ${e instanceof Error ? e.message : String(e)}`))
    const work = await snapshot(host, store, win.view)
    if (isOpen()) {
      const r = await host.windows.command({ v: 1, type: 'window.update', windowId: win.id, work }, 8_000)
      if (r.ok) return { ok: true, message: `The Work window is up to date. ${brainText(await store.read(), Date.now())}` }
    }
    const windowId = `w-${randomUUID().slice(0, 8)}`
    const r = await host.windows.command({ v: 1, type: 'window.open', windowId, kind: 'work', title: 'Work', content: 'Work', work }, 10_000)
    if (!r.ok) return { ok: false, message: `The Work window did not open: ${r.error ?? 'no answer from the PC'}.` }
    win.id = windowId
    return { ok: true, message: `The Work window is open. ${brainText(await store.read(), Date.now())}` }
  }

  async function refresh(): Promise<SavedBrain> {
    const saved = await buildBrain(host, store)
    if (isOpen()) await host.windows.command({ v: 1, type: 'window.update', windowId: win.id, work: await snapshot(host, store, win.view) }, 8_000)
    return saved
  }

  // Alfred's jobs move on their own: while the window is open, send just the Jobs part
  // (small) at most every 3 s, so the panel follows his checklist live.
  let jobsTimer: ReturnType<typeof setTimeout> | undefined
  function jobsChanged(): void {
    if (jobsTimer !== undefined || !isOpen()) return
    jobsTimer = setTimeout(() => {
      jobsTimer = undefined
      if (!isOpen()) return
      const jobs = jobsPart(host, (host.now ?? Date.now)())
      host.windows.command({ v: 1, type: 'window.update', windowId: win.id, work: { jobs } }, 5_000)
        .catch(e => host.log(`work jobs: ${e instanceof Error ? e.message : String(e)}`))
    }, 3_000)
    jobsTimer.unref?.()
  }

  const scheduler = new Scheduler(join(host.dir, 'brain-schedule.json'), Date.now, m => host.log(m))
  scheduler.add({
    id: 'work-brain',
    spec: () => ({ kind: 'daily', time: BRAIN_TIME, timeZone: host.map.zone() }),
    run: async () => {
      if (!(await host.map.store.read())[MAP_FILE]) return
      const s = await refresh()
      host.log(`work brain: ${s.brain.nodes.length} nodes, ${s.walked} folders listed${s.pc ? '' : ' (PC offline)'}`)
    },
  })
  if (process.env.JARVIS_WORK_MAP_SCHEDULE !== 'off') scheduler.start(60_000)

  const RESULT = {
    type: 'object', additionalProperties: false,
    properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
  } as const
  const render = (_a: unknown, v: { message: string }) => [{ type: 'text' as const, text: v.message }]
  const guard = (agent: unknown) => host.isDan(agent) ? undefined : { ok: false, message: 'Only Dan can use this.' }
  const fail = (e: unknown) => ({ ok: false, message: e instanceof Error ? e.message : String(e) })

  ctx.tools.register(defineTool({
    name: 'work_open',
    description: 'Open the Work window on the PC: the user\'s work as one brain (every area, project and file on the work map as a dot, '
      + 'in rings around the map), with today, the next 14 days of to-dos, what is waiting, routines and the map\'s recent changes. '
      + 'If it is already open, it is brought up to date.',
    parameters: {},
    output: { schema: RESULT, render },
    async execute(_args, exec) {
      const no = guard(exec.agent); if (no) return no
      try { return await open() } catch (e) { return fail(e) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'work_view',
    description: 'Change what the Work window shows (it must be open). view: how the brain is drawn: rings (layers as bands round MAP.md), '
      + 'circle (every dot on one ring, links across), areas (a cluster per area), links (clusters pulled by their links), '
      + 'timeline (by last change), orbit (a turning globe). area: show one area (its name or short name; "all" for every area). '
      + `kind: only one kind of dot (${KINDS.join(', ')}; "all" for every kind). search: light up dots whose name has these words ("" clears). `
      + 'focus: centre on one thing and show its card (its name; "" clears). names: labels on every dot. motion: slow drift on or off. fit: zoom to fit.',
    parameters: {
      view: { type: 'string', description: `One of ${VIEWS.join(', ')}.` }, area: { type: 'string' }, kind: { type: 'string' }, search: { type: 'string' }, focus: { type: 'string' },
      names: { type: 'boolean' }, motion: { type: 'boolean' }, fit: { type: 'boolean' },
    },
    output: { schema: RESULT, render },
    async execute(args, exec) {
      const no = guard(exec.agent); if (no) return no
      if (!isOpen()) return { ok: false, message: 'The Work window is not open. Open it with work_open first.' }
      try {
        const saved = await store.read()
        const v = { ...win.view }
        let focusLabel = saved?.brain.nodes.find(n => n.id === v.focus)?.label
        if (typeof args.view === 'string') {
          const name = args.view.trim().toLowerCase().replace(/^3d ?/, '').replace(/ view$/, '')
          if (!(VIEWS as readonly string[]).includes(name)) return { ok: false, message: `view is one of ${VIEWS.join(', ')}.` }
          v.view = name as ViewState['view']
        }
        if (typeof args.area === 'string') {
          const a = args.area.trim().toLowerCase()
          if (a === '' || a === 'all') delete v.area
          else {
            const hit = saved?.brain.areas.find(x => x.slug === a || x.title.toLowerCase() === a) ?? saved?.brain.areas.find(x => x.title.toLowerCase().includes(a))
            if (!hit) return { ok: false, message: `There is no area "${args.area}". Areas: ${saved?.brain.areas.map(x => x.title).join(', ') || 'none yet'}.` }
            v.area = hit.slug
          }
        }
        if (typeof args.kind === 'string') {
          const k = args.kind.trim().toLowerCase().replace(/s$/, '')
          if (k === '' || k === 'all') delete v.kind
          else if ((KINDS as readonly string[]).includes(k)) v.kind = k
          else return { ok: false, message: `kind is one of ${KINDS.join(', ')}, or all.` }
        }
        if (typeof args.search === 'string') { const s = args.search.trim().slice(0, 60); if (s) v.search = s; else delete v.search }
        if (typeof args.focus === 'string') {
          const f = args.focus.trim()
          if (!f) delete v.focus
          else {
            const node = saved ? findNode(saved.brain, f) : undefined
            if (!node) return { ok: false, message: `Nothing called "${f}" is in the brain.` }
            v.focus = node.id
            focusLabel = node.label
          }
        }
        if (typeof args.names === 'boolean') v.names = args.names
        if (typeof args.motion === 'boolean') v.motion = args.motion
        const ok = host.windows.send({ v: 1, type: 'work.cmd', windowId: win.id, action: 'view', view: v, ...(args.fit ? { fit: true } : {}) })
        if (!ok) return { ok: false, message: 'The PC is not connected.' }
        win.view = v
        return { ok: true, message: `The Work window shows: ${viewText({ ...v, ...(v.focus && focusLabel ? { focus: focusLabel } : {}) })}.` }
      } catch (e) { return fail(e) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'work_refresh',
    description: 'Rebuild the Work window\'s brain now: list the map\'s folders on the PC again (read-only) and redraw. It also happens every night.',
    parameters: {},
    output: { schema: RESULT, render },
    async execute(_args, exec) {
      const no = guard(exec.agent); if (no) return no
      try { const s = await refresh(); return { ok: true, message: `Rebuilt: ${brainText(s, Date.now())}` } } catch (e) { return fail(e) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'work_close',
    description: 'Close the Work window.',
    parameters: {},
    output: { schema: RESULT, render },
    async execute(_args, exec) {
      const no = guard(exec.agent); if (no) return no
      if (!isOpen()) return { ok: true, message: 'The Work window is not open.' }
      const r = await host.windows.command({ v: 1, type: 'window.close', windowId: win.id }, 5_000)
      win.id = undefined
      return r.ok ? { ok: true, message: 'Closed the Work window.' } : { ok: false, message: r.error ?? 'The PC did not answer.' }
    },
  }))

  return { refresh, scheduler, jobsChanged }
}

export const WORK_RULES = 'Work window: work_open shows the user\'s work as a brain on the PC (every area, project and file on the work map as a dot), '
  + 'with to-dos for the next 14 days, what is waiting, routines, Alfred\'s jobs (live steps, tests, where one stopped) and the map\'s changes. Use work_view to switch the view (rings, circle, areas, links, timeline, orbit), show one area, one kind, search, '
  + 'focus on a thing, names or motion, and work_refresh after big map changes. The window only shows; only the user ticks a to-do done.'
