// Unit tests for the work map tools: the store (atomic, history, log), the Rust program over
// stdin/stdout, the PC checks, the nightly record and the four tools (Dan only).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  MAX_DAN_CHECKS, WORK_MAP_RULES, WorkMapStore, danFacts, hitsText, registerWorkMapTools, reportText, runCheck, runEdit, runWorkmap,
} from '../src/work-map.ts'

const here = dirname(fileURLToPath(import.meta.url))
const crate = join(here, '..', '..', 'workmap')
/** The Rust program: JARVIS_WORKMAP_BIN, else built here once. */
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

const root = mkdtempSync(join(tmpdir(), 'workmap-'))
test.after(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const NOW = Date.UTC(2026, 11, 8, 7, 30)

/** A fake PC: a set of paths that exist, top folders, and whether it is connected. */
function fakePc(paths = [], top = [], online = true) {
  const asked = []
  return {
    asked,
    connected: () => online,
    async info(p) { asked.push(p); return paths.includes(p) ? { ok: true } : { ok: false, error: `${p} does not exist` } },
    async top() { return top },
  }
}

function host(pc = fakePc()) {
  return { isDan: a => a === 'dan', store: new WorkMapStore(join(root, `case-${++n}`)), bin: BIN, pc, zone: () => 'Asia/Kolkata', log: () => {}, now: () => NOW }
}

const edit = async (h, args) => { const r = await runEdit(h, args); assert.equal(r.ok, true, r.message); return r.message }

test('the program answers over stdin and refuses bad requests', async () => {
  const a = await runWorkmap(BIN, { cmd: 'edit', files: {}, op: { op: 'add_area', title: 'Clinic' } })
  assert.ok(a.files['MAP.md'].includes('- [Clinic](areas/clinic.md)'))
  await assert.rejects(runWorkmap(BIN, { cmd: 'nope' }), /unknown command/)
  await assert.rejects(runWorkmap(BIN, { cmd: 'edit', files: {}, op: { op: 'add', area: 'x', name: 'n', target: 'dan:../etc' } }), /no area|\.\./)
  await assert.rejects(runWorkmap('/nonexistent/jarvis-workmap', { cmd: 'check' }), /could not start/)
  // Files that are not map files are ignored, so they can never be written back.
  const b = await runWorkmap(BIN, { cmd: 'show', files: { '../x': 'y', 'MAP.md': '- [A](areas/a.md)\n' } })
  assert.match(b.text, /1 areas|Work map/)
})

test('builds a map, finds in two hops, keeps history and a log', async () => {
  const h = host()
  assert.match((await runEdit(h, { op: 'add', area: 'x', name: 'n', target: 'dan:n' })).message, /no area/)
  await edit(h, { op: 'add_area', title: 'Clinic', note: 'surgical registry and clinic admin' })
  await edit(h, { op: 'add_area', title: 'Writing' })
  await edit(h, { op: 'add', area: 'clinic', name: 'Registry app', target: 'https://github.com/a/registry', note: 'the surgical registry' })
  await edit(h, { op: 'add', area: 'writing', name: 'LinkedIn rules', target: 'dan:writing/linkedin-banned-words.md', note: 'words I never use in LinkedIn posts' })
  const files = await h.store.read()
  assert.deepEqual(Object.keys(files).sort(), ['MAP.md', 'areas/clinic.md', 'areas/writing.md'])
  const found = (await runWorkmap(BIN, { cmd: 'find', files, query: 'Which words am I never allowed to use in a LinkedIn post?' })).found
  assert.equal(found.hits[0].target, 'dan:writing/linkedin-banned-words.md')
  assert.match(hitsText(found.hits, 'q'), /^1\. LinkedIn rules \(Writing, Projects\): dan:writing\/linkedin-banned-words\.md/)
  const log = readFileSync(join(h.store.dir, 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(log.length, 4)
  assert.equal(log[2].op, 'add')
  // The area file's old text is kept every time it changes.
  assert.ok(readdirSync(join(h.store.dir, 'history')).some(f => f.endsWith('areas_clinic.md')))
  // retire: moved to Not here with today's local date, nothing deleted.
  assert.match(await edit(h, { op: 'retire', area: 'clinic', name: 'registry' }), /Nothing was deleted/)
  assert.match((await h.store.read())['areas/clinic.md'], /## Not here\n- \[Registry app\]\(https:\/\/github.com\/a\/registry\): retired 2026-12-08: the surgical registry/)
  assert.equal((await runEdit(h, { op: 'drop', area: 'clinic' })).ok, false)
})

test('changes run one at a time: none is lost', async () => {
  const h = host()
  await edit(h, { op: 'add_area', title: 'A' })
  const all = await Promise.all(Array.from({ length: 12 }, (_, i) => runEdit(h, { op: 'add', area: 'a', name: `n${i}`, target: `dan:a/${i}.md` })))
  assert.ok(all.every(r => r.ok), JSON.stringify(all))
  const text = (await h.store.read())['areas/a.md']
  for (let i = 0; i < 12; i++) assert.ok(text.includes(`[n${i}](dan:a/${i}.md)`), text)
})

test('check asks the PC about dan: paths and its top folders', async () => {
  const pc = fakePc(['work/plan.md'], ['work', 'music', '.dan-bin'])
  const h = host(pc)
  await edit(h, { op: 'add_area', title: 'Work' })
  await edit(h, { op: 'add', area: 'work', name: 'Plan', target: 'dan:work/plan.md' })
  await edit(h, { op: 'add', area: 'work', name: 'Old', target: 'dan:work/old.md' })
  const r = await runCheck(h, 'dan')
  assert.deepEqual(pc.asked.sort(), ['work/old.md', 'work/plan.md'])
  assert.equal(r.pc, true)
  assert.equal(r.report.errors, 1)
  const text = reportText(r.report, r.pc)
  assert.match(text, /Old points at dan:work\/old\.md, which is not in Dan's folder/)
  assert.match(text, /the folder music/)
  assert.doesNotMatch(text, /\.dan-bin|folder work /)
  const saved = await h.store.lastCheck()
  assert.equal(saved.by, 'dan')
  assert.equal(saved.at, NOW)
})

test('offline PC: dan: paths are unchecked, not broken', async () => {
  const h = host(fakePc([], [], false))
  await edit(h, { op: 'add_area', title: 'Work' })
  await edit(h, { op: 'add', area: 'work', name: 'Plan', target: 'dan:work/plan.md' })
  const r = await runCheck(h, 'night')
  assert.equal(r.report.ok, true)
  assert.equal(r.report.unchecked, 1)
  assert.match(reportText(r.report, r.pc), /1 path in Dan's folder not checked \(the PC is offline\)/)
})

test('danFacts: only "does not exist" counts as gone, and the count is capped', async () => {
  const many = Array.from({ length: MAX_DAN_CHECKS + 20 }, (_, i) => `f${i}`)
  const pc = { connected: () => true, asked: 0, async info(p) { this.asked++; return p === 'f1' ? { ok: false, error: 'the PC did not answer in time' } : { ok: true } }, async top() { return undefined } }
  const d = await danFacts(many, pc)
  assert.equal(pc.asked, MAX_DAN_CHECKS)
  assert.equal(d.found.f1, undefined)
  assert.equal(d.found.f0, true)
  assert.equal(d.top, undefined)
})

test('a hand-edited file is kept as written, and a broken one is reported', async () => {
  const h = host()
  await edit(h, { op: 'add_area', title: 'Work' })
  const path = join(h.store.mapDir, 'areas', 'work.md')
  writeFileSync(path, readFileSync(path, 'utf8').replace('## State\n', '## State\nMy own words.\n- not a link\n'))
  await edit(h, { op: 'add', area: 'work', name: 'Plan', target: 'https://x.org/plan' })
  assert.match((await h.store.read())['areas/work.md'], /My own words\./)
  const r = await runCheck(h, 'dan')
  assert.match(reportText(r.report, r.pc), /Problem: areas\/work\.md line \d+: a list line is/)
})

test('the tools: Dan only, no map yet, show, find, edit, check', async () => {
  const h = host(fakePc([], [], false))
  const defs = {}
  registerWorkMapTools({ tools: { register: d => { defs[d.name] = d } } }, h)
  assert.deepEqual(Object.keys(defs).sort(), ['map_check', 'map_edit', 'map_find', 'map_show'])
  assert.deepEqual(await defs.map_find.execute({ query: 'x' }, { agent: 'helper' }), { ok: false, message: 'Only Dan can use this.' })
  assert.match((await defs.map_find.execute({ query: 'plan' }, { agent: 'dan' })).message, /no work map yet/)
  assert.match((await defs.map_check.execute({ last: true }, { agent: 'dan' })).message, /not been checked yet/)
  assert.equal((await defs.map_edit.execute({ op: 'add_area', title: 'Work', note: 'day job' }, { agent: 'dan' })).ok, true)
  assert.equal((await defs.map_edit.execute({ op: 'add', area: 'Work', name: 'Plan', target: 'dan:work/plan.md' }, { agent: 'dan' })).ok, true)
  const dup = await defs.map_edit.execute({ op: 'add', area: 'work', name: 'Again', target: 'dan:Work/plan.md' }, { agent: 'dan' })
  assert.equal(dup.ok, false)
  assert.match(dup.message, /one home/)
  assert.match((await defs.map_show.execute({}, { agent: 'dan' })).message, /- Work \(work\): 1 thing\. day job/)
  assert.match((await defs.map_show.execute({ area: 'work' }, { agent: 'dan' })).message, /Projects:\n- Plan: dan:work\/plan\.md/)
  assert.match((await defs.map_find.execute({ query: 'plan' }, { agent: 'dan' })).message, /^1\. Plan \(Work, Projects\): dan:work\/plan\.md/)
  assert.match((await defs.map_check.execute({}, { agent: 'dan' })).message, /^Work map: 1 area, 1 thing\. All good\. 1 path/)
  assert.match((await defs.map_check.execute({ last: true }, { agent: 'dan' })).message, /^Checked 2026-12-08 07:30 UTC \(asked\)/)
  assert.match(WORK_MAP_RULES, /map_find first/)
})

test('find stays fast on a full map', async () => {
  const h = host()
  for (let a = 0; a < 20; a++) {
    await edit(h, { op: 'add_area', title: `Area ${a}` })
    for (let i = 0; i < 30; i++) await edit(h, { op: 'add', area: `area-${a}`, name: `Thing ${a}-${i} report`, target: `dan:a${a}/t${i}.md`, note: 'quarterly numbers' })
  }
  const files = await h.store.read()
  const times = []
  for (let i = 0; i < 20; i++) {
    const t = performance.now()
    await runWorkmap(BIN, { cmd: 'find', files, query: 'thing 7-12 report' })
    times.push(performance.now() - t)
  }
  times.sort((x, y) => x - y)
  // The program itself takes about a millisecond; most of this is starting it.
  assert.ok(times[Math.ceil(times.length * 0.95) - 1] < 100, `p95 ${times.at(-1)} ms`)
})
