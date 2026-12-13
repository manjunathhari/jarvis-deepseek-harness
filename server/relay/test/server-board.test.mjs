// Unit tests for the Server board: the spoken line, the page, the cached readings, the
// hide/show choice, and the tool opening and refreshing one artifact in place.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { choose, cleanBlocks, registerServerBoard, renderServerBoard, serverReader, spokenLine } from '../src/server-board.ts'

const G = 1024 ** 3
const fine = {
  uptime: { seconds: 3 * 86400 + 4 * 3600 },
  load: { one: 0.42, five: 0.31, fifteen: 0.28, cores: 4 },
  memory: { total: 7.8 * G, available: 3.1 * G, swapTotal: 2 * G, swapFree: 1.8 * G },
  disk: {
    mounts: [{ mount: '/data', total: 150 * G, free: 41 * G }, { mount: '/', total: 60 * G, free: 39 * G }],
    folders: [{ name: 'dsh', bytes: 9.1 * G }, { name: 'jarvis-alfred', bytes: 3.4 * G }, { name: 'a', bytes: 1 }, { name: 'b', bytes: 2 }, { name: 'c', bytes: 3 }, { name: 'tiny', bytes: 0 }],
    partial: false, rootMissing: false, root: '/data',
  },
  diskAt: 0,
  network: { hostname: 'jarvis-brain', addresses: ['eth0 172.16.15.4'], internet: { reachable: true } },
}
const ALL = ['health', 'memory', 'disk', 'network']

test('all well: one plain line with the figures that matter', () => {
  assert.equal(spokenLine(fine), 'All well, sir. Up 3 days, load is light, 60% of memory in use, 41 GB of disk free. Online.')
})

test('worries come first, and only shown blocks are spoken of', () => {
  const bad = { ...fine, memory: { ...fine.memory, available: 0.4 * G }, network: { ...fine.network, internet: { reachable: false, reason: 'no DNS' } } }
  assert.equal(spokenLine(bad), 'Memory is tight (95% in use), and the internet is not reachable (no DNS), sir. Up 3 days, load is light, 41 GB of disk free.')
  assert.equal(spokenLine(bad, ['health', 'disk']), 'All well, sir. Up 3 days, load is light, 41 GB of disk free.')
  const busy = { ...fine, load: { ...fine.load, five: 5.2 } }
  assert.match(spokenLine(busy), /^The server is busy \(load 5\.20 on 4 cores\), sir\./)
})

test('missing readings are left out, never guessed', () => {
  const none = { uptime: { seconds: null }, load: { one: null, five: null, fifteen: null, cores: null }, memory: { total: null, available: null, swapTotal: null, swapFree: null } }
  assert.equal(spokenLine(none), 'Nothing to report yet, sir; the readings are not in.')
  const html = renderServerBoard(none, { now: 0, timeZone: 'UTC', shown: ALL, refreshSeconds: 15 })
  assert.match(html, /Uptime not available/)
  assert.match(html, /Measuring the disk/)
  assert.match(html, /Checking the network/)
})

test('the page: four blocks, five biggest folders with sizes, no scripts, text escaped', () => {
  const odd = { ...fine, network: { ...fine.network, hostname: '<b>x</b>' } }
  const html = renderServerBoard(odd, { now: 120_000, timeZone: 'UTC', shown: ALL, refreshSeconds: 15 })
  for (const h of ['Uptime and load', 'Memory', 'Disk', 'Network']) assert.ok(html.includes(`<h2>${h}</h2>`), h)
  assert.match(html, /Biggest under \/data: dsh 9\.1 GB · jarvis-alfred 3\.4 GB · c 0 MB · b 0 MB · a 0 MB</)
  assert.ok(!html.includes('tiny'))
  assert.match(html, /41 GB <small>free on \/data/)
  assert.match(html, /measured 2 min ago/)
  assert.ok(!/<script/i.test(html))
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'))
  assert.ok(!/https?:\/\//.test(html), 'nothing loaded from outside')
})

test('hidden blocks leave the page and are named in the footer', () => {
  const html = renderServerBoard(fine, { now: 0, timeZone: 'UTC', shown: ['memory'], refreshSeconds: 15 })
  assert.ok(html.includes('<h2>Memory</h2>'))
  assert.ok(!html.includes('<h2>Network</h2>'))
  assert.match(html, /Hidden: Uptime and load, Disk, Network\./)
  assert.match(renderServerBoard(fine, { now: 0, timeZone: 'UTC', shown: [], refreshSeconds: 15 }), /Every block is hidden/)
})

test('choose and cleanBlocks: aliases, unknown names reported, order kept', () => {
  assert.deepEqual(choose(ALL, ['Network'], []), { shown: ['health', 'memory', 'disk'], unknown: [] })
  assert.deepEqual(choose(['memory'], [], ['internet', 'load']), { shown: ['health', 'memory', 'network'], unknown: [] })
  assert.deepEqual(choose(ALL, ['cpu'], undefined).unknown, ['cpu'])
  assert.deepEqual(cleanBlocks(undefined), ALL)
  assert.deepEqual(cleanBlocks(['disk', 'junk', 'health']), ['health', 'disk'])
})

test('reader: disk and network are cached; a refresh does not wait on them', async () => {
  let t = 0
  let diskCalls = 0
  let netCalls = 0
  const r = serverReader({
    now: () => t,
    fast: () => ({ uptime: fine.uptime, load: fine.load, memory: fine.memory }),
    disk: async () => { diskCalls++; return fine.disk },
    network: async () => { netCalls++; return fine.network },
  })
  const first = await r.read(true)
  assert.equal(first.disk, fine.disk)
  assert.equal(first.network, fine.network)
  const settle = () => new Promise(res => setImmediate(res))
  t = 30_000; await r.read(); await settle()
  assert.deepEqual([diskCalls, netCalls], [1, 1])
  t = 61_000; await r.read(); await settle()
  assert.deepEqual([diskCalls, netCalls], [1, 2])
  t = 301_000; await r.read(); await settle()
  assert.deepEqual([diskCalls, netCalls], [2, 3])
})

test('reader: a slow first walk does not hold the board past its ceiling', async () => {
  const r = serverReader({
    fast: () => ({ uptime: fine.uptime, load: fine.load, memory: fine.memory }),
    disk: () => new Promise(() => {}),
    network: async () => fine.network,
  })
  const t0 = Date.now()
  const got = await r.read(true)
  assert.ok(Date.now() - t0 < 4_000)
  assert.equal(got.disk, undefined)
  assert.equal(got.network, fine.network)
})

function harness(dir = mkdtempSync(join(tmpdir(), 'server-board-'))) {
  let def
  const store = new Map()
  const shows = []
  let open = false
  const host = {
    dir,
    isDan: a => a === 'dan',
    artifacts: {
      get: id => store.get(id),
      create: (type, title, content) => { const id = `art-${store.size + 1}`; store.set(id, { id, title, content }); return { artifactId: id } },
      replace: (id, content) => { store.get(id).content = content },
    },
    show: async (id, onlyIfOpen) => { shows.push({ id, onlyIfOpen }); if (!onlyIfOpen) open = true; return open ? { ok: true } : { ok: false, error: 'not open' } },
    isOpen: () => open,
    timeZone: () => 'Asia/Kolkata',
    reader: { read: async () => fine },
    refreshMs: 60_000,
  }
  const board = registerServerBoard({ tools: { register: d => { def = d } } }, host)
  return { def: () => def, store, shows, board, dir, close: () => { open = false } }
}

test('the tool: only Dan, opens one board, refreshes it in place, keeps the choice', async () => {
  const h = harness()
  try {
    const tool = h.def()
    assert.equal(tool.name, 'server_board')
    assert.equal((await tool.execute({}, { agent: 'helper' })).ok, false)
    const a = await tool.execute({}, { agent: 'dan' })
    assert.equal(a.ok, true)
    assert.match(a.message, /Say: "All well, sir\. Up 3 days/)
    const b = await tool.execute({ hide: ['network'] }, { agent: 'dan' })
    assert.match(b.message, /showing Uptime and load, Memory, Disk\./)
    assert.equal(h.store.size, 1, 'one artifact, refreshed in place')
    assert.ok(!h.store.get('art-1').content.includes('<h2>Network</h2>'))
    const bad = await tool.execute({ hide: ['cpu'] }, { agent: 'dan' })
    assert.equal(bad.ok, false)
    assert.match(bad.message, /No block called cpu/)

    await h.board.refresh()
    assert.deepEqual(h.shows.at(-1), { id: 'art-1', onlyIfOpen: true })
    const before = h.shows.length
    h.close()
    await h.board.refresh()
    assert.equal(h.shows.length, before, 'nothing sent while closed')
  } finally { h.board.stop() }

  // A restart keeps the board and the choice.
  const again = harness(h.dir)
  try {
    again.store.set('art-1', { id: 'art-1', content: '' })
    const c = await again.def().execute({}, { agent: 'dan' })
    assert.match(c.message, /showing Uptime and load, Memory, Disk\./)
    assert.equal(again.store.size, 1)
  } finally { again.board.stop() }
})
