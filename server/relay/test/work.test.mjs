// Unit tests for the Work window (work.ts): the brain built from the map and the PC's
// listings, the panels (to-dos, waiting, routines, activity), the size cap and Dan's tools.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { WorkMapStore, runEdit } from '../src/work-map.ts'
import { jobRow } from '../src/alfred-board.ts'
import {
  BrainStore, activityOf, addDays, brainText, buildBrain, checkWaiting, findNode, fitBrain, jobsPart, registerWorkTools, snapshot, upcoming, viewText, DEFAULT_VIEW,
} from '../src/work.ts'

process.env.JARVIS_WORK_MAP_SCHEDULE = 'off'
const here = dirname(fileURLToPath(import.meta.url))
const crate = join(here, '..', '..', 'workmap')
function program() {
  if (process.env.JARVIS_WORKMAP_BIN) return process.env.JARVIS_WORKMAP_BIN
  for (const p of ['release', 'debug']) {
    const bin = join(crate, 'target', p, 'jarvis-workmap')
    if (existsSync(bin)) return bin
  }
  execFileSync('cargo', ['build', '--quiet', '--locked', '--manifest-path', join(crate, 'Cargo.toml')], { stdio: 'inherit' })
  return join(crate, 'target', 'debug', 'jarvis-workmap')
}
const BIN = program()
const root = mkdtempSync(join(tmpdir(), 'work-'))
test.after(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const NOW = Date.UTC(2026, 11, 8, 7, 30)

/** A Work host with a fake PC (folders and their files) and fake windows. */
function host({ online = true, folders = {}, todos = [], asker = 'pc', jobs } = {}) {
  const dir = join(root, `case-${++n}`)
  const sent = []
  const open = new Map()
  const listed = []
  const map = {
    isDan: a => a === 'dan', store: new WorkMapStore(dir), bin: BIN, zone: () => 'Asia/Kolkata', log: () => {}, now: () => NOW,
    pc: { connected: () => online, info: async () => ({ ok: true }), top: async () => [] },
  }
  return {
    sent, listed, open,
    isDan: a => a === 'dan', map, dir, now: () => NOW, log: () => {},
    async walk(p) { listed.push(p); return online && folders[p] ? folders[p] : undefined },
    routines: () => [{ id: 'morning-review', name: 'Morning review', when: 'daily 07:30', next: NOW + 3_600_000, last: NOW - 86_400_000, outcome: 'ran' }],
    todos: async () => todos,
    waiting: () => [{ what: 'Alfred\'s plan for j9 needs your OK on the orb', who: 'you' }],
    askerDevice: () => asker,
    ...(jobs ? { jobs: () => jobs } : {}),
    windows: {
      openWindows: () => [...open].map(([windowId, kind]) => ({ windowId, kind })),
      async command(frame) {
        sent.push(frame)
        if (frame.type === 'window.open') open.set(frame.windowId, frame.kind)
        if (frame.type === 'window.close') open.delete(frame.windowId)
        return { ok: true }
      },
      send(frame) { sent.push(frame); return open.has(frame.windowId) },
    },
  }
}
const edit = async (h, args) => { const r = await runEdit(h.map, args); assert.equal(r.ok, true, r.message) }

async function clinicMap(h) {
  await edit(h, { op: 'add_area', title: 'Clinic', note: 'surgery work' })
  await edit(h, { op: 'add_area', title: 'Research' })
  await edit(h, { op: 'add', area: 'clinic', name: 'Registry', target: 'dan:clinic/registry' })
  await edit(h, { op: 'add', area: 'clinic', name: 'Consent form', target: 'dan:clinic/consent.md' })
  await edit(h, { op: 'add', area: 'clinic', name: 'Audit skill', section: 'Skills', target: 'memory:audit steps' })
  await edit(h, { op: 'add', area: 'clinic', name: 'Hospital portal', target: 'https://example.org/portal' })
  await edit(h, { op: 'add', area: 'research', name: 'See clinic', target: 'area:clinic' })
}

test('the brain: map things, the files under each dan: folder, routines, and links', async () => {
  const files = Array.from({ length: 30 }, (_, i) => ({ path: `clinic/registry/case-${i}.md`, kind: 'file', modified: 1_765_000_000 + i }))
  const h = host({ folders: { 'clinic/registry': [{ path: 'clinic/registry/old', kind: 'folder' }, ...files, { path: 'elsewhere/x.md', kind: 'file' }] } })
  await clinicMap(h)
  const store = new BrainStore(h.dir)
  const s = await buildBrain(h, store)
  assert.equal(s.pc, true)
  assert.equal(s.walked, 1)
  assert.deepEqual(h.listed.sort(), ['clinic/consent.md', 'clinic/registry'])
  const kinds = s.brain.nodes.reduce((m, x) => ({ ...m, [x.kind]: (m[x.kind] ?? 0) + 1 }), {})
  assert.deepEqual(kinds, { root: 1, area: 2, file: 33, skill: 1, app: 1, routine: 1 })
  assert.equal(s.brain.nodes.filter(x => x.id.startsWith('f:')).length, 30, 'folders and paths outside are left out')
  const registry = s.brain.nodes.findIndex(x => x.label === 'Registry')
  assert.equal(s.brain.links.filter(l => l.s === registry).length, 30)
  assert.ok(s.brain.nodes.find(x => x.id === 'routine:morning-review'))
  assert.deepEqual((await store.read()).builtAt, NOW)
  assert.match(brainText(s, NOW + 2 * 3_600_000), /^39 dots \(2 areas, 30 files from the PC\), built 2 hours ago\.$/)
})

test('offline PC: the brain has the map only, and says so', async () => {
  const h = host({ online: false })
  await clinicMap(h)
  const s = await buildBrain(h, new BrainStore(h.dir))
  assert.equal(s.pc, false)
  assert.deepEqual(h.listed, [])
  assert.match(brainText(s, NOW), /without the PC/)
})

test('panels: next 14 days, waiting, activity, each with its time', async () => {
  const todos = [
    { id: 1, text: 'Old one', due: '2026-12-01', created: '' },
    { id: 2, text: 'Today', due: '2026-12-08', time: '18:00', created: '' },
    { id: 3, text: 'Far', due: '2027-02-01', created: '' },
    { id: 4, text: 'Done', due: '2026-12-09', done: '2026-12-08T01:00:00Z', created: '' },
    { id: 5, text: 'No date', created: '' },
  ]
  assert.deepEqual(upcoming(todos, '2026-12-08').map(t => [t.id, t.overdue]), [[1, true], [2, false]])
  assert.equal(addDays('2026-12-25', 14), '2027-01-08')
  const h = host({ todos })
  await clinicMap(h)
  await buildBrain(h, new BrainStore(h.dir))
  const w = await snapshot(h, new BrainStore(h.dir), DEFAULT_VIEW)
  assert.equal(w.today, '2026-12-08')
  assert.equal(w.next.items.length, 2)
  assert.equal(w.next.asOf, NOW)
  assert.equal(w.waiting.items[0].who, 'you')
  assert.equal(w.routines.items[0].name, 'Morning review')
  assert.ok(w.activity.items.length >= 7 && w.activity.items.every(a => a.at >= NOW - 7 * 86_400_000 || a.at > 0))
  assert.ok(w.brain.nodes.length > 0)
  assert.equal(w.status.builtAt, NOW)
})

test('activity keeps the last 7 days, newest first, and skips torn lines', () => {
  const at = d => new Date(NOW - d * 86_400_000).toISOString()
  const log = [
    JSON.stringify({ at: at(10), op: 'add', message: 'too old' }),
    JSON.stringify({ at: at(2), op: 'add', message: 'Added A' }),
    '{"at": torn',
    JSON.stringify({ at: at(1), op: 'retire', message: 'Retired B' }),
  ].join('\n')
  assert.deepEqual(activityOf(log, NOW).map(a => a.message), ['Retired B', 'Added A'])
})

test('map check problems wait for the user', () => {
  assert.deepEqual(checkWaiting(undefined), [])
  assert.deepEqual(checkWaiting({ at: 1, by: 'night', pc: true, report: { errors: 1, warnings: 2 } }), [{ what: 'Work map: 3 problems to look at', who: 'you', since: 1 }])
})

test('a brain too large for one frame loses files from the end, keeping links right', () => {
  const nodes = [{ id: 'root', kind: 'root', label: 'MAP.md' }, { id: 'a', kind: 'area', label: 'A' }]
  for (let i = 0; i < 400; i++) nodes.push({ id: `f:${i}`, kind: 'file', label: `file-${i}-${'x'.repeat(60)}` })
  const links = [{ s: 0, t: 1 }, ...nodes.slice(2).map((_, i) => ({ s: 1, t: i + 2 }))]
  const brain = { nodes, links, areas: [], dropped: 0 }
  const { brain: b, cut } = fitBrain(brain, 20_000)
  assert.ok(JSON.stringify(b).length <= 20_000)
  assert.ok(cut > 0 && b.dropped === cut)
  assert.equal(b.nodes.length, 402 - cut)
  assert.ok(b.links.every(l => l.s < b.nodes.length && l.t < b.nodes.length))
  assert.equal(b.nodes.at(-1).id, `f:${399 - cut}`)
})

test('the tools: Dan only, phone refused, open, view, refresh, close', async () => {
  const h = host({ folders: { 'clinic/registry': [{ path: 'clinic/registry/a.md', kind: 'file' }] } })
  await clinicMap(h)
  const defs = {}
  registerWorkTools({ tools: { register: d => { defs[d.name] = d } } }, h)
  assert.deepEqual(Object.keys(defs).sort(), ['work_close', 'work_open', 'work_refresh', 'work_view'])
  assert.deepEqual(await defs.work_open.execute({}, { agent: 'helper' }), { ok: false, message: 'Only Dan can use this.' })
  assert.match((await defs.work_view.execute({ area: 'clinic' }, { agent: 'dan' })).message, /not open/)

  const opened = await defs.work_open.execute({}, { agent: 'dan' })
  assert.equal(opened.ok, true, opened.message)
  assert.match(opened.message, /^The Work window is open\. \d+ dots/)
  const frame = h.sent.find(f => f.type === 'window.open')
  assert.equal(frame.kind, 'work')
  assert.ok(frame.work.brain.nodes.length > 5)
  assert.deepEqual(frame.work.view, DEFAULT_VIEW)

  const v = await defs.work_view.execute({ area: 'Clinic', kind: 'files', search: 'reg', names: true }, { agent: 'dan' })
  assert.equal(v.ok, true, v.message)
  assert.equal(v.message, 'The Work window shows: rings view, area clinic, only files, search "reg", names on.')
  const cmd = h.sent.at(-1)
  assert.equal(cmd.type, 'work.cmd')
  assert.deepEqual(cmd.view, { view: 'rings', names: true, motion: true, area: 'clinic', kind: 'file', search: 'reg' })
  assert.match((await defs.work_view.execute({ area: 'nowhere' }, { agent: 'dan' })).message, /no area "nowhere". Areas: Clinic, Research/)
  assert.match((await defs.work_view.execute({ kind: 'cats' }, { agent: 'dan' })).message, /kind is one of/)
  const f = await defs.work_view.execute({ focus: 'registry', area: 'all', fit: true }, { agent: 'dan' })
  assert.equal(f.ok, true)
  assert.equal(h.sent.at(-1).view.focus, 'clinic:4')
  assert.equal(h.sent.at(-1).fit, true)
  assert.equal(h.sent.at(-1).view.area, undefined)
  assert.match((await defs.work_view.execute({ focus: 'zzz' }, { agent: 'dan' })).message, /Nothing called "zzz"/)
  // The six views.
  const o = await defs.work_view.execute({ view: 'Timeline' }, { agent: 'dan' })
  assert.equal(o.ok, true, o.message)
  assert.match(o.message, /^The Work window shows: timeline view/)
  assert.equal(h.sent.at(-1).view.view, 'timeline')
  assert.equal(h.sent.at(-1).view.focus, 'clinic:4', 'switching the view keeps the rest')
  assert.equal((await defs.work_view.execute({ view: '3D orbit' }, { agent: 'dan' })).ok, true)
  assert.equal(h.sent.at(-1).view.view, 'orbit')
  assert.match((await defs.work_view.execute({ view: 'pie' }, { agent: 'dan' })).message, /view is one of rings, circle, areas, links, timeline, orbit/)
  assert.equal(h.sent.at(-1).view.view, 'orbit', 'a refused view changes nothing')
  await defs.work_view.execute({ view: 'rings' }, { agent: 'dan' })

  // Reopening updates the same window; refresh redraws it.
  assert.match((await defs.work_open.execute({}, { agent: 'dan' })).message, /up to date/)
  assert.equal(h.sent.at(-1).type, 'window.update')
  assert.match((await defs.work_refresh.execute({}, { agent: 'dan' })).message, /^Rebuilt: /)
  assert.equal(h.sent.at(-1).type, 'window.update')
  assert.equal(h.sent.at(-1).work.view.names, true, 'the view Dan set is kept')
  assert.equal((await defs.work_close.execute({}, { agent: 'dan' })).message, 'Closed the Work window.')
  assert.equal((await defs.work_close.execute({}, { agent: 'dan' })).message, 'The Work window is not open.')

  const phone = host({ asker: 'phone' })
  const pdefs = {}
  registerWorkTools({ tools: { register: d => { pdefs[d.name] = d } } }, phone)
  assert.match((await pdefs.work_open.execute({}, { agent: 'dan' })).message, /on the PC for now/)
})

test('helpers', () => {
  assert.equal(viewText(DEFAULT_VIEW), 'rings view')
  assert.equal(viewText({ ...DEFAULT_VIEW, motion: false, focus: 'x' }), 'rings view, focus on x, motion off')
  const brain = { nodes: [{ id: 'a', label: 'Registry' }, { id: 'b', label: 'Registry notes' }], links: [], areas: [], dropped: 0 }
  assert.equal(findNode(brain, 'registry notes').id, 'b')
  assert.equal(findNode(brain, 'regis').id, 'a')
  assert.equal(findNode(brain, ''), undefined)
  assert.match(brainText(undefined, 0), /not been built/)
})

const job = (over = {}) => ({
  id: 'j1', request: 'Add a   health check tool', trusted: false, state: 'building', note: '', rounds: 0, plans: [{ version: 1 }],
  seq: 0, createdAt: NOW - 600_000, updatedAt: NOW - 60_000, ...over,
})

test('jobRow: steps, action, tests, failure, money', () => {
  const r = jobRow(job({
    spentUsd: 1.234, budgetUsd: 5,
    board: {
      todos: [{ content: 'Write the tool', status: 'completed' }, { content: 'Run the tests', status: 'in_progress' }, { content: 'Open the PR', status: 'pending' }],
      action: 'npm test', runs: [{ cmd: 'npm test', pass: false, by: 'alfred', at: 'x' }, { cmd: 'npm test', pass: true, by: 'alfred', at: 'y' }],
      failure: { step: 'Run the tests', error: 'expected 2, got 3', log: ['a', 'b', 'c', 'd', 'e'] },
    },
  }))
  assert.equal(r.what, 'Add a health check tool')
  assert.equal(r.section, 'running')
  assert.deepEqual(r.steps, ['Write the tool', 'Run the tests', 'Open the PR'])
  assert.deepEqual(r.stepState, ['d', 'r', 'p'])
  assert.equal(r.action, 'npm test')
  assert.deepEqual(r.tests, { passed: 1, failed: 1, last: 'npm test', lastPass: true })
  assert.deepEqual(r.failure, { step: 'Run the tests', error: 'expected 2, got 3', log: 'b\nc\nd\ne' })
  assert.equal(r.spent, 1.23)
  assert.equal(r.budget, 5)
  const w = jobRow(job({ state: 'awaiting_review' }))
  assert.equal(w.section, 'waiting')
  assert.match(w.ask, /Plan v1 is ready/)
  const f = jobRow(job({ state: 'failed', error: 'worker died', board: { todos: [], runs: [], action: 'x' } }))
  assert.equal(f.section, 'recent')
  assert.equal(f.action, undefined)
  assert.deepEqual(f.failure, { step: '', error: 'worker died', log: '' })
})

test('jobsPart: off without Alfred; waiting, running, then 3 newest finished', () => {
  assert.deepEqual(jobsPart({}, NOW), { items: [], asOf: NOW, off: true })
  const rows = [
    ...[1, 2, 3, 4, 5].map(i => ({ id: `r${i}`, section: 'recent', at: NOW - i })),
    { id: 'run', section: 'running', at: NOW },
    { id: 'wait', section: 'waiting', at: NOW - 100 },
  ]
  const p = jobsPart({ jobs: () => rows }, NOW)
  assert.deepEqual(p.items.map(j => j.id), ['wait', 'run', 'r1', 'r2', 'r3'])
})

test('jobsChanged: one small jobs-only update while the window is open', async () => {
  const rows = [jobRow(job())]
  const h = host({ jobs: rows })
  await clinicMap(h)
  const defs = {}
  const w = registerWorkTools({ tools: { register: d => { defs[d.name] = d } } }, h)
  w.jobsChanged()
  await new Promise(r => setTimeout(r, 50))
  assert.equal(h.sent.length, 0, 'nothing while the window is shut')
  assert.equal((await defs.work_open.execute({}, { agent: 'dan' })).ok, true)
  const opened = h.sent.find(f => f.type === 'window.open')
  assert.equal(opened.work.jobs.items[0].id, 'j1')
  const before = h.sent.length
  w.jobsChanged(); w.jobsChanged(); w.jobsChanged()
  await new Promise(r => setTimeout(r, 3_300))
  const ups = h.sent.slice(before)
  assert.equal(ups.length, 1)
  assert.equal(ups[0].type, 'window.update')
  assert.equal(ups[0].windowId, opened.windowId)
  assert.deepEqual(Object.keys(ups[0].work), ['jobs'])
  w.scheduler.stop?.()
})
