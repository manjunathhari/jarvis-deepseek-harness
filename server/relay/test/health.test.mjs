// Unit tests for health_check: the runner, the checklist and the standard checks (fake dependencies).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildChecks, checklistText, clampTimeoutS, cleanDetail, registerHealthTool, runChecks } from '../src/health.ts'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const NOW = 1_800_000_000_000
const run = async (deps, scope = 'all', extra = {}) => {
  const out = await runChecks(buildChecks({ now: () => NOW, ...deps }), { scope, now: () => NOW, ...extra })
  return Object.fromEntries(out.map(o => [o.id, o]))
}
const mk = (id, scope, fn, timeoutMs) => ({ id, scope, title: id, run: fn, ...(timeoutMs ? { timeoutMs } : {}) })

test('checks run in parallel', async () => {
  const t = Date.now()
  const out = await runChecks([
    mk('a.one', 'a', async () => { await sleep(300); return { status: 'ok', detail: 'x' } }),
    mk('a.two', 'a', async () => { await sleep(300); return { status: 'ok', detail: 'y' } }),
  ])
  assert.ok(Date.now() - t < 500, `took ${Date.now() - t} ms`)
  assert.deepEqual(out.map(o => o.status), ['ok', 'ok'])
})

test('a slow check times out without delaying the others; a thrown error is a fail', async () => {
  const t = Date.now()
  let aborted = false
  const out = await runChecks([
    mk('a.slow', 'a', ctx => new Promise((resolve) => { ctx.signal.addEventListener('abort', () => { aborted = true }); setTimeout(() => resolve({ status: 'ok', detail: 'late' }), 2000) }), 60),
    mk('a.boom', 'a', async () => { throw new Error('exploded') }),
    mk('a.fast', 'a', () => ({ status: 'ok', detail: 'fine' })),
  ])
  assert.ok(Date.now() - t < 1000)
  assert.equal(out[0].status, 'fail')
  assert.match(out[0].detail, /no answer in/)
  assert.ok(aborted)
  assert.equal(out[1].status, 'fail')
  assert.equal(out[1].detail, 'exploded')
  assert.equal(out[2].status, 'ok')
})

test('scope filter', async () => {
  const r = await run({}, 'phone')
  assert.deepEqual(Object.keys(r).sort(), ['phone.folder', 'phone.link'])
  const all = await run({})
  assert.ok(Object.keys(all).length >= 20)
})

test('checklist: summary first, non-ok before ok, worst first', () => {
  const o = (id, status) => ({ id, scope: id, title: id, status, detail: 'd', ms: 3 })
  const text = checklistText([o('a', 'ok'), o('b', 'warn'), o('c', 'ok'), o('d', 'fail'), o('e', 'skipped')])
  const lines = text.split('\n')
  assert.equal(lines[0], 'Health: 1 fail, 1 warn, 2 ok, 1 skipped.')
  assert.deepEqual(lines.slice(1).map(l => l.slice(0, 8)), ['[fail] d', '[warn] b', '[skipped', '[ok] a: ', '[ok] c: '])
  assert.equal(lines[1], '[fail] d: d (3 ms)')
})

test('phone not connected is a warn, PC not connected a fail, a refusal passes through; the listing runs once per device', async () => {
  let lists = 0
  const files = {
    connected: t => t === 'phone' ? false : true,
    list: async () => { lists++; return { ok: false, error: 'the folder is locked' } },
  }
  const r = await run({ files })
  assert.equal(r['phone.link'].status, 'warn')
  assert.equal(r['phone.folder'].status, 'skipped')
  assert.equal(r['pc.link'].status, 'ok')
  assert.equal(r['pc.folder'].status, 'fail')
  assert.match(r['pc.folder'].detail, /refused: the folder is locked/)
  assert.equal(lists, 1)
  const r2 = await run({ files: { connected: () => false, list: async () => ({ ok: true }) } })
  assert.equal(r2['pc.link'].status, 'fail')
})

test('the folder listing is shared through the memo', async () => {
  let calls = 0
  const out = await runChecks([
    mk('x.a', 'x', ctx => ctx.memo('k', async () => { calls++; await sleep(10); return 1 }).then(() => ({ status: 'ok', detail: '' }))),
    mk('x.b', 'x', ctx => ctx.memo('k', async () => { calls++; return 2 }).then(() => ({ status: 'ok', detail: '' }))),
  ])
  assert.equal(out.length, 2)
  assert.equal(calls, 1)
})

test('room: service down, stale headlines, feeds-only top story', async () => {
  const fresh = { stale: false, asOf: NOW / 1000 - 60, items: [] }
  const morning = {
    configured: true,
    health: async () => { throw new Error('the Morning Room service is not answering') },
    digest: async s => (s === 'india' ? { stale: false, asOf: NOW / 1000 - 3 * 3600 } : fresh),
    top: async () => ({ gdeltOnly: true, stale: false, asOf: 0 }),
    channels: async () => ({ channels: [1, 2, 3], youtube: true }),
  }
  const r = await run({ morning })
  assert.equal(r['room.service'].status, 'fail')
  assert.equal(r['room.headlines'].status, 'warn')
  assert.match(r['room.headlines'].detail, /india 3 h/)
  assert.equal(r['room.top'].status, 'warn')
  assert.equal(r['room.channels'].status, 'ok')
  const off = await run({ morning: { ...morning, configured: false } })
  assert.equal(off['room.service'].status, 'skipped')
})

test('room: closed room skips the player; a stuck player warns, labelled unverified', async () => {
  const closed = await run({ room: { openOn: () => [], player: () => ({ state: 'buffering', at: NOW - 60_000 }) } })
  assert.equal(closed['room.open'].status, 'ok')
  assert.equal(closed['room.player'].status, 'skipped')
  const stuck = await run({ room: { openOn: () => ['pc'], player: () => ({ state: 'buffering', at: NOW - 20_000 }) } })
  assert.equal(stuck['room.player'].status, 'warn')
  assert.match(stuck['room.player'].detail, /unverified/)
  const playing = await run({ room: { openOn: () => ['pc'], player: () => ({ state: 'playing', at: NOW - 20_000 }) } })
  assert.equal(playing['room.player'].status, 'ok')
  const recent = await run({ room: { openOn: () => ['pc'], player: () => ({ state: 'buffering', at: NOW - 3_000 }) } })
  assert.equal(recent['room.player'].status, 'ok')
})

test('Alfred and Jeeves off are skipped; Jeeves paused and a failed last run warn', async () => {
  const r = await run({})
  for (const id of ['alfred.worker', 'alfred.gate', 'alfred.jobs', 'jeeves.state', 'jeeves.next']) assert.equal(r[id].status, 'skipped', id)
  const paused = await run({ jeeves: { paused: true, next: '2026-12-07 12:00', last: { outcome: 'failed', at: NOW - 3600_000 } } })
  assert.equal(paused['jeeves.state'].status, 'warn')
  assert.equal(paused['jeeves.next'].status, 'warn')
  const fine = await run({ jeeves: { paused: false, last: { outcome: 'ran', at: NOW - 3600_000 } } })
  assert.equal(fine['jeeves.state'].status, 'ok')
  assert.equal(fine['jeeves.next'].status, 'ok')
})

test('Alfred on: worker down is a fail, jobs are counted', async () => {
  const alfred = {
    ping: async which => (which === 'worker' ? { ok: false, error: 'the worker is not answering' } : { ok: true }),
    jobs: () => ({ open: 2, recent: [{ id: 'j5', state: 'building' }, { id: 'j4', state: 'done' }] }),
  }
  const r = await run({ alfred })
  assert.equal(r['alfred.worker'].status, 'fail')
  assert.equal(r['alfred.gate'].status, 'ok')
  assert.match(r['alfred.jobs'].detail, /2 open; latest: j5 building, j4 done/)
})

test('memory off is skipped; a failing probe is a fail', async () => {
  assert.equal((await run({}))['memory.recall'].status, 'skipped')
  assert.equal((await run({ memory: { probe: async () => ({ ok: false, error: 'down' }) } }))['memory.recall'].status, 'fail')
  assert.equal((await run({ memory: { probe: async () => ({ ok: true, count: 1 }) } }))['memory.recall'].status, 'ok')
})

test('helpers pool: counts, full is a warn', async () => {
  const ok = await run({ helpers: { running: 1, queued: 0, maxRunning: 3, maxQueued: 10 } })
  assert.equal(ok['helpers.pool'].status, 'ok')
  assert.match(ok['helpers.pool'].detail, /1\/3 running, 0\/10 queued/)
  assert.equal((await run({ helpers: { running: 3, queued: 10, maxRunning: 3, maxQueued: 10 } }))['helpers.pool'].status, 'warn')
})

test('web: weather without a place is skipped; stale cache warns; search is counted; no Lookout is skipped', async () => {
  const tool = async name => (name === 'lookout_search'
    ? { ok: true, message: 'm', data: { results: [{}], source: 'brave' } }
    : { ok: true, message: 'm', data: { stale_because: 'timeout' } })
  const none = await run({ web: { defaultPlace: '', tool } })
  assert.equal(none['web.weather'].status, 'skipped')
  assert.equal(none['web.search'].detail, '1 result(s) from brave')
  const stale = await run({ web: { defaultPlace: 'Bengaluru', tool } })
  assert.equal(stale['web.weather'].status, 'warn')
  const missing = await run({ web: { defaultPlace: 'Bengaluru', tool: () => undefined } })
  assert.equal(missing['web.search'].status, 'skipped')
  assert.equal(missing['web.weather'].status, 'skipped')
  const bad = await run({ web: { defaultPlace: '', tool: async () => ({ ok: false, message: 'Search failed: boom.' }) } })
  assert.equal(bad['web.search'].status, 'fail')
})

test('relay: devices by name; reply speed p50/p95, slow p95 warns', async () => {
  const turns = [100, 200, 300, 400, 500, 600, 700, 800, 900, 5000].map(ms => ({ firstTextMs: ms, status: 'completed' }))
  const r = await run({ devices: () => ['pc', 'phone'], turns: () => [...turns, { firstTextMs: null, status: 'failed' }] })
  assert.equal(r['relay.devices'].detail, 'pc, phone')
  assert.equal(r['relay.replies'].status, 'warn')
  assert.match(r['relay.replies'].detail, /11 turns; first word p50 500 ms, p95 5000 ms; 1 failed/)
  const quick = await run({ turns: () => turns.slice(0, 5) })
  assert.equal(quick['relay.replies'].status, 'ok')
  assert.equal((await run({ turns: () => [] }))['relay.replies'].status, 'skipped')
})

test('details: secrets withheld, control characters stripped, capped', async () => {
  assert.equal(cleanDetail('token sk-ant-abcdefghijklmnop1234 leaked'), '(detail withheld)')
  assert.equal(cleanDetail('line one\u0000\u001b[31m\nline two'), 'line one [31m line two')
  assert.ok(cleanDetail('x'.repeat(500)).length <= 160)
  const out = await runChecks([mk('a.s', 'a', () => ({ status: 'fail', detail: 'password is hunter2 and sk-abcdefghijklmnopqrstu' }))])
  assert.equal(out[0].detail, '(detail withheld)')
})

test('timeout_s is clamped to 1..10 and a token split by a control character is still withheld', () => {
  assert.deepEqual([undefined, 0, 3.4, 99, NaN].map(clampTimeoutS), [5, 1, 3, 10, 5])
  assert.equal(cleanDetail('key sk-ant-abcdefgh\u0000ijklmnop1234'), '(detail withheld)')
})

test('the tool: Dan only, always ok, honours scope and extra checks', async () => {
  let def
  registerHealthTool({ tools: { register: d => { def = d } } }, {
    isDan: agent => agent === 'dan',
    deps: () => ({ devices: () => ['pc'] }),
    extra: () => [mk('later.thing', 'later', () => ({ status: 'warn', detail: 'added by another feature' }))],
  })
  assert.equal(def.name, 'health_check')
  assert.deepEqual(await def.execute({}, { agent: 'helper' }), { ok: false, message: 'Only Dan can use this.' })
  const all = await def.execute({}, { agent: 'dan' })
  assert.equal(all.ok, true)
  assert.match(all.message, /^Health: .*\n\[warn\] later\.thing: added by another feature/s)
  const one = await def.execute({ scope: 'relay' }, { agent: 'dan' })
  assert.match(one.message, /\[ok\] relay\.devices: pc/)
  assert.ok(!one.message.includes('later.thing'))
  await assert.rejects(def.execute({ scope: 'nope' }, { agent: 'dan' }), /scope/)
})
