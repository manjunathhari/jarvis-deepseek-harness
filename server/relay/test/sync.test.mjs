// Sync between the PC's and the phone's Dan folders: the plan (pure), and whole rounds
// against two real devices (the dan-files rules, through its sync-device example).
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { conflictName, newBase, plan, syncOnce } from '../src/sync.ts'

const e = (p, k, b = null, m = 0) => ({ p, k, b, m })

test('new on one side is copied; same on both does nothing', () => {
  const { steps } = plan([e('a.md', 'h1'), e('same.md', 'h2')], [e('same.md', 'h2'), e('Manjunath', 'd')])
  assert.deepEqual(steps, [
    { op: 'mkdir', on: 'pc', path: 'Manjunath' },
    { op: 'copy', from: 'pc', to: 'phone', path: 'a.md', expect: 'none' },
  ])
})

test('a file deleted on one side since the last sync is deleted on the other (into its bin)', () => {
  const { steps } = plan([e('old.md', 'h1', 'h1')], [e('old.md', null, 'h1')])
  assert.deepEqual(steps, [{ op: 'delete', on: 'pc', path: 'old.md', expect: 'h1' }])
})

test('a base the devices disagree on never deletes: the file is copied back instead', () => {
  const { steps } = plan([e('a.md', 'h1', 'h1')], [e('a.md', null, null)])
  assert.deepEqual(steps, [{ op: 'copy', from: 'pc', to: 'phone', path: 'a.md', expect: 'none' }])
})

test('changed on one side only: that side wins, whatever the times', () => {
  const { steps } = plan([e('n.md', 'old', 'old', 900)], [e('n.md', 'new', 'old', 100)])
  assert.deepEqual(steps, [{ op: 'copy', from: 'phone', to: 'pc', path: 'n.md', expect: 'old' }])
})

test('changed on both: the newer wins and the other is kept as a copy on both', () => {
  const { steps } = plan([e('plan.md', 'pcv', 'base', 100)], [e('plan.md', 'phonev', 'base', 200)])
  assert.deepEqual(steps, [
    { op: 'rename', on: 'pc', path: 'plan.md', to: 'plan (pc copy).md', expect: 'pcv' },
    { op: 'copy', from: 'phone', to: 'pc', path: 'plan.md', expect: 'none' },
    { op: 'copy', from: 'pc', to: 'phone', path: 'plan (pc copy).md', expect: 'none' },
  ])
  assert.equal(conflictName('a/b.tar', 'phone', p => p === 'a/b (phone copy).tar'), 'a/b (phone copy 2).tar')
})

test('a folder deleted on one side stays if something new was put in it on the other', () => {
  const pc = [e('trip', 'd', 'd'), e('trip/new.md', 'h9')]
  const phone = [e('trip', null, 'd')]
  assert.deepEqual(plan(pc, phone).steps, [{ op: 'copy', from: 'pc', to: 'phone', path: 'trip/new.md', expect: 'none' }])
  // Emptied and deleted: files first, then folders, deepest first.
  const gone = plan([e('a', 'd', 'd'), e('a/b', 'd', 'd'), e('a/b/c.md', 'h', 'h')], [e('a', null, 'd'), e('a/b', null, 'd'), e('a/b/c.md', null, 'h')])
  assert.deepEqual(gone.steps.map(s => s.path), ['a/b/c.md', 'a/b', 'a'])
})

test('big files, folder-versus-file and names differing only in capitals are left out', () => {
  const { steps, skipped } = plan(
    [{ p: 'video.mp4', k: null, b: null, x: 'larger than 25 MB' }, e('x', 'd'), e('Notes.md', 'h1')],
    [e('x', 'h'), e('notes.md', 'h2')],
  )
  assert.deepEqual(steps, [])
  assert.deepEqual(skipped.map(s => s.path).sort(), ['Notes.md', 'notes.md', 'video.mp4', 'x'])
})

test('most of a folder vanishing at once is copied back, not deleted on the other side', () => {
  const pc = Array.from({ length: 30 }, (_, i) => e(`f${i}.md`, `h${i}`, `h${i}`))
  const phone = Array.from({ length: 30 }, (_, i) => e(`f${i}.md`, null, `h${i}`))
  const { steps, skipped } = plan(pc, phone)
  assert.equal(steps.length, 30)
  assert.ok(steps.every(s => s.op === 'copy' && s.to === 'phone'))
  assert.match(skipped[0].why, /copied back instead of deleted/)
  // A few deletes are normal.
  const some = plan(pc, phone.map((x, i) => (i < 5 ? x : { ...x, k: x.b })))
  assert.equal(some.steps.filter(s => s.op === 'delete').length, 5)
})

test('the new base keeps the old one for paths still different', () => {
  const base = newBase([e('a', 'h'), e('b', 'h2', 'h1')], [e('a', 'h'), e('b', 'h3', 'h1'), e('c', 'h4')])
  assert.deepEqual(base, { a: 'h', b: 'h1' })
})

// ── whole rounds against the real device rules ──────────────────────────────

const crate = join(dirname(fileURLToPath(import.meta.url)), '../../../app/dan-files')
const exe = join(crate, 'target/debug/examples', process.platform === 'win32' ? 'sync-device.exe' : 'sync-device')
const cargo = spawnSync('cargo', ['build', '--quiet', '--example', 'sync-device'], { cwd: crate, stdio: 'inherit' })
const haveDevices = cargo.status === 0 && existsSync(exe)

function startDevice(root, name) {
  const child = spawn(exe, [root, name], { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const waiting = []
  lines.on('line', line => waiting.shift()?.(JSON.parse(line)))
  return {
    call: (op, args) => new Promise(resolve => { waiting.push(resolve); child.stdin.write(`${JSON.stringify({ op, args })}\n`) }),
    stop: () => child.kill(),
  }
}

function pair() {
  const dir = mkdtempSync(join(tmpdir(), 'dan-sync-'))
  const pcRoot = join(dir, 'pc', 'Dan')
  const phoneRoot = join(dir, 'phone', 'Dan')
  mkdirSync(pcRoot, { recursive: true })
  mkdirSync(phoneRoot, { recursive: true })
  const pc = startDevice(pcRoot, 'pc')
  const phone = startDevice(phoneRoot, 'phone')
  let pcOnline = true
  const call = (side, op, args) => {
    if (side === 'pc' && !pcOnline) return Promise.resolve({ ok: false, error: 'the PC is offline' })
    return (side === 'pc' ? pc : phone).call(op, args)
  }
  return {
    dir, pcRoot, phoneRoot, pc, phone, call,
    offline: (v) => { pcOnline = !v },
    done: () => { pc.stop(); phone.stop(); rmSync(dir, { recursive: true, force: true }) },
  }
}

const audit = root => readFileSync(join(root, '.dan-audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l))

test('acceptance: a folder made on the phone appears on the PC', { skip: !haveDevices && 'cargo not available' }, async () => {
  const p = pair()
  try {
    mkdirSync(join(p.phoneRoot, 'Manjunath'))
    writeFileSync(join(p.phoneRoot, 'Manjunath', 'hello.md'), 'made on the phone')
    const r = await syncOnce(p.call)
    assert.equal(r.failed.length, 0, JSON.stringify(r.failed))
    assert.equal(readFileSync(join(p.pcRoot, 'Manjunath', 'hello.md'), 'utf8'), 'made on the phone')
    const lines = audit(p.pcRoot)
    assert.ok(lines.some(l => l.tool === 'fs_sync_put' && l.device === 'pc' && l.approved === 'sync (switched on)'), JSON.stringify(lines))
    // A second round finds nothing to do.
    assert.equal((await syncOnce(p.call)).done, 0)
  } finally { p.done() }
})

test('changes made while the PC was offline catch up, deletes land in the bin', { skip: !haveDevices && 'cargo not available' }, async () => {
  const p = pair()
  try {
    writeFileSync(join(p.pcRoot, 'list.md'), 'milk')
    writeFileSync(join(p.pcRoot, 'old.md'), 'bye')
    await syncOnce(p.call)
    assert.ok(existsSync(join(p.phoneRoot, 'old.md')))
    p.offline(true)
    const off = await syncOnce(p.call)
    assert.equal(off.ran, false)
    writeFileSync(join(p.phoneRoot, 'list.md'), 'milk, eggs')
    rmSync(join(p.phoneRoot, 'old.md'))
    p.offline(false)
    const r = await syncOnce(p.call)
    assert.equal(r.failed.length, 0, JSON.stringify(r.failed))
    assert.equal(readFileSync(join(p.pcRoot, 'list.md'), 'utf8'), 'milk, eggs')
    assert.ok(!existsSync(join(p.pcRoot, 'old.md')))
    assert.equal(readdirSync(join(p.dir, 'pc', 'pc-bin')).length, 1, 'kept in the bin, not wiped')
  } finally { p.done() }
})

test('both changed: nothing is lost', { skip: !haveDevices && 'cargo not available' }, async () => {
  const p = pair()
  try {
    writeFileSync(join(p.pcRoot, 'plan.md'), 'v1')
    await syncOnce(p.call)
    writeFileSync(join(p.pcRoot, 'plan.md'), 'pc edit')
    writeFileSync(join(p.phoneRoot, 'plan.md'), 'phone edit')
    utimesSync(join(p.pcRoot, 'plan.md'), new Date(1_000_000_000), new Date(1_000_000_000))
    const r = await syncOnce(p.call)
    assert.equal(r.failed.length, 0, JSON.stringify(r.failed))
    for (const root of [p.pcRoot, p.phoneRoot]) {
      assert.equal(readFileSync(join(root, 'plan.md'), 'utf8'), 'phone edit')
      assert.equal(readFileSync(join(root, 'plan (pc copy).md'), 'utf8'), 'pc edit')
    }
  } finally { p.done() }
})

test('protected files stay put, and switching sync off on one device stops it', { skip: !haveDevices && 'cargo not available' }, async () => {
  const p = pair()
  try {
    writeFileSync(join(p.phoneRoot, '.env'), 'SECRET=1')
    writeFileSync(join(p.phoneRoot, 'my passwords.txt'), 'hunter2')
    writeFileSync(join(p.phoneRoot, 'ok.md'), 'fine')
    await syncOnce(p.call)
    assert.ok(existsSync(join(p.pcRoot, 'ok.md')))
    assert.ok(!existsSync(join(p.pcRoot, '.env')))
    assert.ok(!existsSync(join(p.pcRoot, 'my passwords.txt')))
    await p.phone.call('sync_switch', { on: false })
    writeFileSync(join(p.phoneRoot, 'later.md'), 'not yet')
    const r = await syncOnce(p.call)
    assert.equal(r.ran, false)
    assert.match(r.why, /sync is off/)
    assert.ok(!existsSync(join(p.pcRoot, 'later.md')))
  } finally { p.done() }
})
