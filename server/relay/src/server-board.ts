/**
 * The Server board (docs/server-board.md): one html artifact that puts the four read-only
 * server tools side by side — uptime and load (device_info), memory (memory_info), disk
 * with the five biggest folders under /data (disk_info) and network (network_info) — under
 * one line Dan can say out loud. Mock agreed with Manj on 13 December 2026.
 *
 * Same shape as Alfred's Jobs dashboard: one artifact, refreshed in place while it is open
 * (no version per refresh), opened only by Dan's server_board tool. Which blocks show is
 * Manj's choice, kept on the server (board.json) and changed through the same tool.
 *
 * Everything but registerServerBoard is pure (no DSH imports), so the tests run it directly.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readLoad, readUptime, type LoadReading, type UptimeReading } from './device-info.ts'
import { readMeminfo, type MemoryReading } from './memory-info.ts'
import { biggestFolders, readDiskInfo, type DiskInfoReadings, type MountReading } from './disk-info.ts'
import { readNetworkInfo, type NetworkReadings } from './network-info.ts'

export const BOARD_TITLE = 'Server'
export const BLOCKS = ['health', 'memory', 'disk', 'network'] as const
export type BlockId = typeof BLOCKS[number]
const BLOCK_NAMES: Record<BlockId, string> = { health: 'Uptime and load', memory: 'Memory', disk: 'Disk', network: 'Network' }
const BLOCK_TOOLS: Record<BlockId, string> = { health: 'device_info', memory: 'memory_info', disk: 'disk_info', network: 'network_info' }

export interface ServerReadings {
  uptime: UptimeReading
  load: LoadReading
  memory: MemoryReading
  /** Undefined until the first folder walk has finished. */
  disk?: DiskInfoReadings
  /** When the disk walk was taken (ms), for the "folders as of" note. */
  diskAt?: number
  network?: NetworkReadings
}

// ── what counts as worth a word ──────────────────────────────────────────────
/** Load per core: under 0.7 light, under 1 fairly busy, else busy. */
export function loadWord(l: LoadReading): 'light' | 'fairly busy' | 'busy' | undefined {
  if (l.five === null || l.cores === null || l.cores <= 0) return undefined
  const per = l.five / l.cores
  return per < 0.7 ? 'light' : per < 1 ? 'fairly busy' : 'busy'
}

export function memoryPct(m: MemoryReading): number | undefined {
  if (m.total === null || m.available === null || m.total <= 0) return undefined
  return Math.round(((m.total - m.available) / m.total) * 100)
}

const pctOf = (m: MountReading): number | undefined =>
  m.total === null || m.free === null || m.total <= 0 ? undefined : Math.round(((m.total - m.free) / m.total) * 100)

/** The mount that matters: /data when there is one, else the largest. */
export function mainMount(d: DiskInfoReadings | undefined): MountReading | undefined {
  if (d === undefined || d.mounts.length === 0) return undefined
  return d.mounts.find(m => m.mount === d.root) ?? d.mounts.find(m => m.mount === '/') ?? d.mounts[0]
}

const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`
/** GB to one decimal, or MB under 1 GB so small folders do not read 0.0 GB. */
const size = (bytes: number): string => bytes >= 1024 ** 3 ? gb(bytes) : `${Math.round(bytes / 1024 ** 2)} MB`
const roundGb = (bytes: number): string => `${Math.round(bytes / 1024 ** 3)} GB`

function uptimeWords(seconds: number): string {
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  if (days >= 1) return `${days} ${days === 1 ? 'day' : 'days'}`
  if (hours >= 1) return `${hours} ${hours === 1 ? 'hour' : 'hours'}`
  return `${Math.max(1, Math.floor(seconds / 60))} min`
}

/**
 * Dan's one line about the server, said on top of the board and returned by the tool:
 * "All well, sir. Up 3 days, load is light, 60% of memory in use, 41 GB of disk free. Online."
 * Anything worth attention comes first ("Memory is tight, sir: 93% in use."). Only the
 * blocks shown are spoken of. A reading that is not there is left out, never guessed.
 */
export function spokenLine(r: ServerReadings, shown: readonly BlockId[] = BLOCKS): string {
  const on = (b: BlockId) => shown.includes(b)
  const worries: string[] = []
  const facts: string[] = []
  if (on('health')) {
    if (r.uptime.seconds !== null) facts.push(`up ${uptimeWords(r.uptime.seconds)}`)
    const w = loadWord(r.load)
    if (w === 'busy') worries.push(`the server is busy (load ${r.load.five!.toFixed(2)} on ${r.load.cores} cores)`)
    else if (w !== undefined) facts.push(`load is ${w}`)
  }
  if (on('memory')) {
    const p = memoryPct(r.memory)
    if (p !== undefined && p >= 90) worries.push(`memory is tight (${p}% in use)`)
    else if (p !== undefined) facts.push(`${p}% of memory in use`)
  }
  if (on('disk')) {
    const m = mainMount(r.disk)
    const p = m === undefined ? undefined : pctOf(m)
    if (m !== undefined && p !== undefined && p >= 90) worries.push(`disk is nearly full (${roundGb(m.free!)} free on ${m.mount})`)
    else if (m !== undefined && p !== undefined) facts.push(`${roundGb(m.free!)} of disk free`)
  }
  let online = ''
  if (on('network') && r.network !== undefined) {
    const n = r.network.internet
    if (n.reachable === false) worries.push(`the internet is not reachable (${n.reason ?? 'unknown'})`)
    else if (n.reachable === true) online = ' Online.'
  }
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
  const tail = facts.length > 0 ? ` ${cap(facts.join(', '))}.` : ''
  if (worries.length > 0) return `${cap(worries.join(', and '))}, sir.${tail}${online}`
  if (facts.length === 0 && online === '') return 'Nothing to report yet, sir; the readings are not in.'
  return `All well, sir.${tail}${online}`
}

// ── the page ──────────────────────────────────────────────────────────────────
const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

const CSS = `:root{color-scheme:dark;--bg:#050b1f;--card:#11204d;--ink:#e8ecf7;--mute:#97a3c7;--line:#203266;--acc:#e0115f;--ok:#4fd39a;--warn:#f2b84b;--bar:#2a3d78}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:radial-gradient(1200px 600px at 70% -10%,#1a2a66 0,transparent 60%),var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:14px}
.top{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:8px}
h1{font-size:20px;margin:0;flex:1}
.dim{font-size:12px;color:var(--mute)}
.say{margin:0 0 12px;padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:#0b1638;color:var(--mute)}
.say b{color:var(--ink);font-weight:600}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;display:flex;flex-direction:column;gap:8px}
h2{font-size:16px;margin:0}
.src{font-size:12px;color:var(--mute)}
.big{font-size:30px;font-weight:700;line-height:1.1}
.big small{font-size:14px;font-weight:400;color:var(--mute)}
.row{display:grid;grid-template-columns:7em minmax(0,1fr) 4.5em;gap:8px;align-items:center;font-size:14px}
.row span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row span:last-child{text-align:right;color:var(--mute)}
.track{height:10px;background:var(--bar);border-radius:6px;overflow:hidden}
.fill{height:100%;border-radius:6px;background:var(--ok)}
.fill.w{background:var(--warn)}.fill.a{background:var(--acc)}
.kv{display:grid;grid-template-columns:6.5em minmax(0,1fr);gap:4px 8px;font-size:14px;margin:0}
.kv dt{color:var(--mute)}.kv dd{margin:0;overflow-wrap:anywhere}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--ok);margin-right:8px;vertical-align:middle}
.dot.off{background:var(--acc)}.dot.unk{background:var(--mute)}
.na{color:var(--mute);font-size:14px}
.foot{margin-top:12px;font-size:12px;color:var(--mute)}`

const bar = (p: number): string => {
  const c = Math.max(0, Math.min(100, p))
  return `<div class="track"><div class="fill ${c >= 85 ? 'a' : c >= 70 ? 'w' : ''}" style="width:${c}%"></div></div>`
}
const row = (label: string, p: number, right: string): string => `<div class="row"><span title="${esc(label)}">${esc(label)}</span>${bar(p)}<span>${esc(right)}</span></div>`
const na = (what: string): string => `<div class="na">${esc(what)} not available</div>`

function healthBlock(r: ServerReadings): string {
  const parts: string[] = []
  const s = r.uptime.seconds
  if (s === null) parts.push(na('Uptime'))
  else {
    const days = Math.floor(s / 86400)
    const hours = Math.floor((s % 86400) / 3600)
    const mins = Math.floor((s % 3600) / 60)
    parts.push(`<div class="big">${days > 0 ? `${days} d ${hours} h` : hours > 0 ? `${hours} h ${mins} min` : `${mins} min`} <small>up</small></div>`)
  }
  const { one, five, fifteen, cores } = r.load
  if (one === null || five === null || fifteen === null) parts.push(na('Load'))
  else {
    const per = (v: number) => cores && cores > 0 ? Math.round((v / cores) * 100) : 0
    parts.push(row('Load 1 min', per(one), one.toFixed(2)), row('Load 5 min', per(five), five.toFixed(2)), row('Load 15 min', per(fifteen), fifteen.toFixed(2)))
    if (cores) parts.push(`<div class="src">${cores} cores; ${cores}.0 is every core busy</div>`)
  }
  return parts.join('')
}

function memoryBlock(r: ServerReadings): string {
  const m = r.memory
  const p = memoryPct(m)
  if (p === undefined) return na('Memory')
  const used = m.total! - m.available!
  const parts = [`<div class="big">${p}% <small>used</small></div>`, row('RAM', p, gb(used))]
  if (m.swapTotal !== null && m.swapTotal > 0 && m.swapFree !== null) {
    const su = Math.max(0, m.swapTotal - m.swapFree)
    parts.push(row('Swap', Math.round((su / m.swapTotal) * 100), gb(su)))
    parts.push(`<div class="src">${gb(m.available!)} free of ${gb(m.total!)} · swap ${gb(su)} of ${gb(m.swapTotal)}</div>`)
  } else {
    parts.push(`<div class="src">${gb(m.available!)} free of ${gb(m.total!)} · ${m.swapTotal === 0 ? 'no swap' : 'swap not known'}</div>`)
  }
  return parts.join('')
}

function diskBlock(r: ServerReadings, now: number): string {
  const d = r.disk
  if (d === undefined) return '<div class="na">Measuring the disk…</div>'
  const parts: string[] = []
  const main = mainMount(d)
  if (main?.free != null) parts.push(`<div class="big">${roundGb(main.free)} <small>free on ${esc(main.mount)}</small></div>`)
  if (d.mounts.length === 0) parts.push(na('Disk'))
  for (const m of d.mounts.slice(0, 4)) {
    const p = pctOf(m)
    parts.push(p === undefined ? `<div class="row"><span>${esc(m.mount)}</span><span></span><span>?</span></div>` : row(m.mount, p, `${p}%`))
  }
  if (d.rootMissing) parts.push(`<div class="src">${esc(d.root)} is missing or unreadable</div>`)
  else {
    const top = biggestFolders(d.folders, 5)
    parts.push(top.length === 0
      ? `<div class="src">No folders under ${esc(d.root)}</div>`
      : `<div class="src">Biggest under ${esc(d.root)}: ${top.map(f => `${esc(f.name)} ${size(f.bytes)}`).join(' · ')}${d.partial ? ` (at least; ${esc(d.partialReason ?? 'stopped early')})` : ''}</div>`)
  }
  if (r.diskAt !== undefined) {
    const mins = Math.round((now - r.diskAt) / 60_000)
    parts.push(`<div class="src">Folder sizes measured ${mins < 1 ? 'just now' : `${mins} min ago`}</div>`)
  }
  return parts.join('')
}

function networkBlock(r: ServerReadings): string {
  const n = r.network
  if (n === undefined) return '<div class="na">Checking the network…</div>'
  const i = n.internet
  const state = i.reachable === true ? ['', 'Online'] : i.reachable === false ? ['off', 'Offline'] : ['unk', 'Not sure']
  const internet = i.reachable === true ? 'reachable (DNS check)' : i.reachable === false ? `not reachable (${i.reason ?? 'unknown'})` : 'unknown'
  return `<div class="big"><span class="dot ${state[0]}"></span>${state[1]}</div>`
    + `<dl class="kv"><dt>Hostname</dt><dd>${esc(n.hostname ?? 'not available')}</dd>`
    + `<dt>Addresses</dt><dd>${n.addresses.length === 0 ? 'not available' : n.addresses.slice(0, 3).map(esc).join('<br>')}</dd>`
    + `<dt>Internet</dt><dd>${esc(internet)}</dd></dl>`
}

function clock(ms: number, timeZone: string): string {
  try { return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone }) } catch { return new Date(ms).toISOString().slice(11, 19) }
}

export interface RenderOptions { now: number; timeZone: string; shown: readonly BlockId[]; refreshSeconds: number }

/** The whole page. No scripts, no outside fonts or images: it lives in the artifact frame. */
export function renderServerBoard(r: ServerReadings, o: RenderOptions): string {
  const body: Record<BlockId, () => string> = {
    health: () => healthBlock(r), memory: () => memoryBlock(r), disk: () => diskBlock(r, o.now), network: () => networkBlock(r),
  }
  const shown = BLOCKS.filter(b => o.shown.includes(b))
  const hidden = BLOCKS.filter(b => !o.shown.includes(b))
  const cards = shown.map(b => `<section class="card"><h2>${BLOCK_NAMES[b]}</h2>${body[b]()}<div class="src">from ${BLOCK_TOOLS[b]}</div></section>`).join('')
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${BOARD_TITLE}</title><style>${CSS}</style></head><body>`
    + `<div class="top"><h1>${BOARD_TITLE}</h1><span class="dim">updated ${esc(clock(o.now, o.timeZone))} · every ${o.refreshSeconds} s while open</span></div>`
    + `<p class="say">Dan: <b>"${esc(spokenLine(r, shown))}"</b></p>`
    + (shown.length === 0 ? '<p class="na">Every block is hidden. Ask Dan to show one.</p>' : `<div class="grid">${cards}</div>`)
    + `<div class="foot">${hidden.length > 0 ? `Hidden: ${hidden.map(b => BLOCK_NAMES[b]).join(', ')}. ` : ''}Ask Dan to hide or show a block.</div>`
    + '</body></html>'
}

// ── the live readings, with the slow ones cached ─────────────────────────────
export interface ReaderOptions {
  diskRoot?: string
  /** How long a folder walk is good for (default 5 min): it reads up to 20,000 entries. */
  diskEveryMs?: number
  /** How long a network check is good for (default 60 s): it is a DNS lookup. */
  networkEveryMs?: number
  now?: () => number
  /** Overrides for tests. */
  fast?: () => Pick<ServerReadings, 'uptime' | 'load' | 'memory'>
  disk?: () => Promise<DiskInfoReadings>
  network?: () => Promise<NetworkReadings>
}

/**
 * Readings for the board. Uptime, load and memory are read fresh each time (they are a few
 * small /proc reads). The disk walk and the DNS check are cached and refreshed in the
 * background, one at a time, so a refresh never waits on them after the first one.
 */
export function serverReader(o: ReaderOptions = {}): { read(wait?: boolean): Promise<ServerReadings> } {
  const now = o.now ?? Date.now
  const fast = o.fast ?? (() => ({ uptime: readUptime(), load: readLoad(), memory: readMeminfo() }))
  const diskRead = o.disk ?? (() => readDiskInfo(o.diskRoot ?? '/data'))
  const netRead = o.network ?? (() => readNetworkInfo(1500))
  const diskEvery = o.diskEveryMs ?? 5 * 60_000
  const netEvery = o.networkEveryMs ?? 60_000
  let disk: { at: number; value: DiskInfoReadings } | undefined
  let net: { at: number; value: NetworkReadings } | undefined
  let diskBusy: Promise<void> | undefined
  let netBusy: Promise<void> | undefined
  const refreshDisk = () => diskBusy ??= diskRead().then(v => { disk = { at: now(), value: v } }, () => {}).finally(() => { diskBusy = undefined })
  const refreshNet = () => netBusy ??= netRead().then(v => { net = { at: now(), value: v } }, () => {}).finally(() => { netBusy = undefined })
  return {
    async read(wait = false): Promise<ServerReadings> {
      const t = now()
      const waits: Promise<void>[] = []
      if (disk === undefined || t - disk.at >= diskEvery) { const p = refreshDisk(); if (wait || disk === undefined) waits.push(p) }
      if (net === undefined || t - net.at >= netEvery) { const p = refreshNet(); if (wait || net === undefined) waits.push(p) }
      // The first read waits (with a ceiling) so the board opens with every block filled.
      if (waits.length > 0) {
        let ceiling: NodeJS.Timeout | undefined
        await Promise.race([Promise.all(waits), new Promise<void>(res => { ceiling = setTimeout(res, 2_500) })])
        clearTimeout(ceiling)
      }
      const f = fast()
      return { ...f, ...(disk ? { disk: disk.value, diskAt: disk.at } : {}), ...(net ? { network: net.value } : {}) }
    },
  }
}

// ── which blocks show, kept on the server ────────────────────────────────────
export function cleanBlocks(v: unknown): BlockId[] {
  if (!Array.isArray(v)) return [...BLOCKS]
  return BLOCKS.filter(b => v.includes(b))
}

/** Apply hide/show lists to what is shown now; unknown names are reported back, not guessed. */
export function choose(current: readonly BlockId[], hide: unknown, show: unknown): { shown: BlockId[]; unknown: string[] } {
  const list = (v: unknown) => (Array.isArray(v) ? v.map(x => String(x).trim().toLowerCase()).filter(x => x !== '') : [])
  const alias = (x: string): string => ({ uptime: 'health', load: 'health', ram: 'memory', net: 'network', internet: 'network', storage: 'disk' } as Record<string, string>)[x] ?? x
  const h = list(hide).map(alias)
  const s = list(show).map(alias)
  const unknown = [...h, ...s].filter(x => !(BLOCKS as readonly string[]).includes(x))
  const set = new Set<BlockId>(current)
  for (const x of h) set.delete(x as BlockId)
  for (const x of s) if ((BLOCKS as readonly string[]).includes(x)) set.add(x as BlockId)
  return { shown: BLOCKS.filter(b => set.has(b)), unknown }
}

export const SERVER_BOARD_RULES = `Server board: when the user asks to see the server, its health, or "the server board", call server_board; it opens (or refreshes) one board with uptime and load, memory, disk and network, and returns one line. Say that line as it is; add nothing unless the user asks. To drop or bring back a block (health, memory, disk, network), call server_board with hide or show. For a single figure asked in passing, the four *_info tools are still the quicker answer.`

export interface ServerBoardHost {
  dir: string
  isDan(agent: unknown): boolean
  artifacts: {
    get(id: string): unknown
    create(type: 'html', title: string, content: string, language?: string, source?: string, parentId?: string, conversationId?: string, requestId?: string): { artifactId: string }
    replace(id: string, content: string, title?: string): unknown
  }
  /** Show the artifact; with onlyIfOpen, refresh it only if its window is open. */
  show(id: string, onlyIfOpen: boolean): Promise<{ ok: boolean; error?: string }>
  isOpen(id: string): boolean
  timeZone(): string
  reader?: { read(wait?: boolean): Promise<ServerReadings> }
  refreshMs?: number
  now?: () => number
}

/** The server_board tool and the refresh while the board is open. Returns stop() for tests. */
export function registerServerBoard(ctx: Pick<Context, 'tools'> & { logger?: { warn(m: string): void } }, host: ServerBoardHost): { refresh(): Promise<void>; stop(): void } {
  mkdirSync(host.dir, { recursive: true })
  const file = join(host.dir, 'board.json')
  const saved = (() => { try { return JSON.parse(readFileSync(file, 'utf8')) as { artifactId?: string; shown?: unknown } } catch { return {} } })()
  let boardId: string | undefined = typeof saved.artifactId === 'string' && saved.artifactId !== '' ? saved.artifactId : undefined
  let shown: BlockId[] = cleanBlocks(saved.shown)
  const save = () => { try { writeFileSync(file, JSON.stringify({ artifactId: boardId, shown })) } catch { /* kept in memory */ } }
  const reader = host.reader ?? serverReader()
  const refreshMs = host.refreshMs ?? 15_000
  const now = host.now ?? Date.now

  async function render(open: boolean): Promise<{ ok: boolean; line: string; error?: string }> {
    const r = await reader.read(open)
    const html = renderServerBoard(r, { now: now(), timeZone: host.timeZone(), shown, refreshSeconds: Math.round(refreshMs / 1000) })
    const line = spokenLine(r, shown)
    if (boardId === undefined || !host.artifacts.get(boardId)) {
      if (!open) return { ok: false, line, error: 'no board yet' }
      // One board for the server: it belongs to no single request or conversation.
      boardId = host.artifacts.create('html', BOARD_TITLE, html, undefined, undefined, undefined, undefined, '').artifactId
      save()
    } else {
      host.artifacts.replace(boardId, html, BOARD_TITLE)
    }
    const shownResult = await host.show(boardId, !open)
    return { ...shownResult, line }
  }

  let busy = false
  const timer = setInterval(() => {
    if (busy || boardId === undefined || !host.isOpen(boardId)) return
    busy = true
    render(false).catch(e => ctx.logger?.warn(`jarvis-relay: server board: ${e instanceof Error ? e.message : String(e)}`)).finally(() => { busy = false })
  }, refreshMs)
  timer.unref?.()

  ctx.tools.register(defineTool({
    name: 'server_board',
    description: 'Open (or refresh) the Server board in the artifact panel: uptime and load, memory, disk with the five biggest folders under /data, and network, '
      + 'under one line to say. It keeps itself up to date while open. hide/show choose which blocks it carries (health, memory, disk, network); the choice is kept. Read-only.',
    parameters: {
      hide: { type: 'array', items: { type: 'string' }, description: 'Blocks to drop from the board: health, memory, disk, network.' },
      show: { type: 'array', items: { type: 'string' }, description: 'Blocks to bring back: health, memory, disk, network.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } } },
      render: (_a: unknown, v: { message: string }) => [{ type: 'text' as const, text: v.message }],
    },
    async execute(args: { hide?: unknown; show?: unknown }, exec: { agent?: unknown }) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const pick = choose(shown, args.hide, args.show)
      if (pick.unknown.length > 0) return { ok: false, message: `No block called ${pick.unknown.join(', ')}. The blocks are health, memory, disk and network.` }
      const changed = pick.shown.join() !== shown.join()
      shown = pick.shown
      if (changed) save()
      const r = await render(true)
      const blocks = shown.length === 0 ? 'no blocks (all hidden)' : shown.map(b => BLOCK_NAMES[b]).join(', ')
      return r.ok
        ? { ok: true, message: `The Server board is open, showing ${blocks}. Say: "${r.line}"` }
        : { ok: false, message: `Could not show the board (${r.error ?? 'no device is connected'}). The readings: "${r.line}"` }
    },
  }))

  return { refresh: async () => { if (boardId !== undefined && host.isOpen(boardId)) await render(false) }, stop: () => clearInterval(timer) }
}
