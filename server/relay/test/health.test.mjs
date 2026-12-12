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
  assert.deepEqual(Object.keys(r).sort(), ['phone.app', 'phone.folder', 'phone.link'])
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

test('link round trip and folder entry count come from the one listing', async () => {
  let t = NOW
  const files = { connected: () => true, list: async () => { t += 42; return { ok: true, entries: 7 } } }
  const out = await runChecks(buildChecks({ files }), { scope: 'pc', now: () => t })
  const r = Object.fromEntries(out.map(o => [o.id, o]))
  assert.equal(r['pc.link'].detail, 'connected, round trip 42 ms')
  assert.equal(r['pc.folder'].detail, 'the folder answered a listing (7 entries)')
  const one = await run({ files: { connected: () => true, list: async () => ({ ok: true, entries: 1 }) } }, 'phone')
  assert.match(one['phone.folder'].detail, /\(1 entry\)/)
})

test('timeout_s reaches the folder listing, and an abort stops it', async () => {
  const seen = []
  let aborted = false
  const files = {
    connected: () => true,
    // Like the relay's bridge: gives up after timeoutMs, or at once when the signal aborts.
    list: (target, timeoutMs, signal) => new Promise((resolve) => {
      seen.push(timeoutMs)
      setTimeout(() => resolve({ ok: false, error: 'the PC did not answer in time' }), timeoutMs)
      signal.addEventListener('abort', () => { aborted = true; resolve({ ok: false, error: 'aborted' }) })
    }),
  }
  const t = Date.now()
  const r = await run({ files }, 'pc', { timeoutS: 1 })
  assert.ok(Date.now() - t < 1500)
  assert.ok(seen[0] <= 1000 && seen[0] >= 300, `timeoutMs ${seen[0]}`)
  assert.equal(r['pc.folder'].status, 'fail')
  assert.match(r['pc.folder'].detail, /did not answer in time/)
  assert.equal(r['pc.link'].status, 'ok')
  // A listing that never answers: the check's timeout aborts the signal it was given.
  const hung = { connected: () => true, list: (target, timeoutMs, signal) => new Promise((resolve) => { signal.addEventListener('abort', () => { aborted = true }) }) }
  aborted = false
  const h = await run({ files: hung }, 'pc', { timeoutS: 1 })
  assert.equal(h['pc.folder'].status, 'fail')
  assert.match(h['pc.folder'].detail, /no answer in 1 s/)
  assert.ok(aborted)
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

const fresh = { stale: false, asOf: NOW / 1000 - 60, items: [{}, {}] }
const goodMorning = {
  configured: true,
  health: async () => ({ ok: true, feedsOk: 5, feeds: 6, weather: true, top: true, youtube: true, youtubeUnits: 120, youtubeCap: 9000 }),
  digest: async () => fresh,
  top: async () => ({ method: 'gdelt+gnews', stale: false, asOf: 0 }),
  channels: async () => ({ channels: [{ name: 'A', live: true }, { name: 'B', live: false }, { name: 'C', live: true }], youtube: true }),
}

test('room: service down, stale headlines, feeds-only top story', async () => {
  const morning = {
    ...goodMorning,
    health: async () => { throw new Error('the Morning Room service is not answering') },
    digest: async s => (s === 'india' ? { ...fresh, asOf: NOW / 1000 - 3 * 3600 } : fresh),
    top: async () => ({ method: 'feeds', gdeltOnly: true, stale: false, asOf: 0 }),
  }
  const r = await run({ morning })
  assert.equal(r['room.service'].status, 'fail')
  assert.equal(r['room.headlines'].status, 'warn')
  assert.match(r['room.headlines'].detail, /india: 2 items, 3 h/)
  assert.equal(r['room.top'].status, 'warn')
  assert.equal(r['room.channels'].status, 'ok')
  const off = await run({ morning: { ...morning, configured: false } })
  assert.equal(off['room.service'].status, 'skipped')
})

test('room.top follows method, not gdeltOnly', async () => {
  const top = async (m) => (await run({ morning: { ...goodMorning, top: async () => m } }))['room.top']
  // GDELT down: the story is worked out from the feeds, whatever gdeltOnly says.
  const down = await top({ method: 'feeds', gdeltOnly: false, stale: false, asOf: 1 })
  assert.equal(down.status, 'warn')
  assert.match(down.detail, /room's own feeds/)
  // GDELT up but Google disagreeing: gdeltOnly is true, and it is fine.
  const up = await top({ method: 'gdelt', gdeltOnly: true, stale: false, asOf: 1 })
  assert.equal(up.status, 'ok')
  assert.match(up.detail, /wider index reachable/)
  assert.equal((await top({ method: 'gdelt+gnews', gdeltOnly: false, stale: false, asOf: 1 })).status, 'ok')
  assert.equal((await top({ method: 'gdelt', stale: true, asOf: 1 })).status, 'warn')
  assert.equal((await top({ method: '', stale: false, asOf: 1 })).status, 'warn')
})

test('room.service shows feeds, weather, key presence and quota; never the key', async () => {
  const r = (await run({ morning: goodMorning }))['room.service']
  assert.equal(r.status, 'ok')
  assert.equal(r.detail, 'the service answered; feeds 5 of 6 ok, weather present, YouTube key present, quota 120 of 9000')
  const noKey = await run({ morning: { ...goodMorning, health: async () => ({ feedsOk: 0, feeds: 6, weather: false, youtube: false, youtubeUnits: 0, youtubeCap: 9000, key: 'sk-secret' }) } })
  assert.equal(noKey['room.service'].status, 'warn')
  assert.match(noKey['room.service'].detail, /weather missing, YouTube key missing/)
  assert.ok(!noKey['room.service'].detail.includes('sk-secret'))
  const full = await run({ morning: { ...goodMorning, health: async () => ({ feedsOk: 6, feeds: 6, youtubeUnits: 9000, youtubeCap: 9000 }) } })
  assert.equal(full['room.service'].status, 'warn')
  assert.equal((await run({ morning: { ...goodMorning, health: async () => ({ ok: true }) } }))['room.service'].detail, 'the service answered')
})

test('room.headlines: an empty feed is a fail; room.channels counts the live ones', async () => {
  const r = await run({ morning: { ...goodMorning, digest: async s => (s === 'local' ? { ...fresh, items: [] } : fresh) } })
  assert.equal(r['room.headlines'].status, 'fail')
  assert.match(r['room.headlines'].detail, /empty feed: .*local: 0 items/)
  const ok = await run({ morning: goodMorning })
  assert.equal(ok['room.headlines'].status, 'ok')
  assert.equal(ok['room.channels'].detail, "3 channels, 2 live (A, C), from the service's cache")
  const off = await run({ morning: { ...goodMorning, channels: async () => ({ channels: [], youtube: false }) } })
  assert.equal(off['room.channels'].status, 'warn')
})

test('room: closed room skips the player; a stuck player warns, labelled unverified', async () => {
  const closed = await run({ room: { openOn: () => [], player: () => ({ state: 'buffering', at: NOW - 60_000 }) } })
  assert.equal(closed['room.open'].status, 'ok')
  assert.equal(closed['room.player'].status, 'skipped')
  const stuck = await run({ room: { openOn: () => ['pc'], player: () => ({ state: 'buffering', at: NOW - 20_000 }) } })
  assert.equal(stuck['room.player'].status, 'warn')
  assert.match(stuck['room.player'].detail, /unverified/)
  const playing = await run({ room: { openOn: () => ['pc'], player: () => ({ state: 'playing', at: NOW - 20_000, muted: true, volume: 40, live: true }) } })
  assert.equal(playing['room.player'].status, 'ok')
  assert.match(playing['room.player'].detail, /^playing, muted, volume 40, live, as of 20 s ago/)
  const recent = await run({ room: { openOn: () => ['pc'], player: () => ({ state: 'buffering', at: NOW - 3_000 }) } })
  assert.equal(recent['room.player'].status, 'ok')
})

test('Alfred and Jeeves off are skipped; Jeeves paused and a failed last run warn', async () => {
  const r = await run({})
  for (const id of ['alfred.worker', 'alfred.gate', 'alfred.model', 'alfred.jobs', 'jeeves.state', 'jeeves.next']) assert.equal(r[id].status, 'skipped', id)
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
  assert.equal(r['alfred.model'].status, 'skipped')
})

test("Alfred's model: ok names provider and model; a failure gives the gate's line", async () => {
  const good = await run({ alfred: { ping: async () => ({ ok: true }), jobs: () => ({ open: 0, recent: [] }), probeModel: async () => ({ ok: true, provider: 'DeepSeek', model: 'deepseek-v4-pro', ms: 420 }) } })
  assert.equal(good['alfred.model'].status, 'ok')
  assert.equal(good['alfred.model'].detail, 'DeepSeek deepseek-v4-pro answered in 420 ms')
  const line = 'DeepSeek 401 invalid API key (gate settings): Authentication Fails (model deepseek-v4-pro)'
  const bad = await run({ alfred: { ping: async () => ({ ok: true }), jobs: () => ({ open: 0, recent: [] }), probeModel: async () => ({ ok: false, line }) } })
  assert.equal(bad['alfred.model'].status, 'fail')
  assert.equal(bad['alfred.model'].detail, line)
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
  let seenExec
  registerHealthTool({ tools: { register: d => { def = d } } }, {
    isDan: agent => agent === 'dan',
    deps: (e) => { seenExec = e; return { devices: () => ['pc'] } },
    extra: () => [mk('later.thing', 'later', () => ({ status: 'warn', detail: 'added by another feature' }))],
  })
  assert.equal(def.name, 'health_check')
  assert.deepEqual(await def.execute({}, { agent: 'helper' }), { ok: false, message: 'Only Dan can use this.' })
  const exec = { agent: 'dan' }
  const all = await def.execute({}, exec)
  assert.equal(seenExec, exec) // the tool's own execution context reaches the deps (for the Lookout calls)
  assert.equal(all.ok, true)
  assert.match(all.message, /^Health: .*\n\[warn\] later\.thing: added by another feature/s)
  const one = await def.execute({ scope: 'relay' }, { agent: 'dan' })
  assert.match(one.message, /\[ok\] relay\.devices: pc/)
  assert.ok(!one.message.includes('later.thing'))
  await assert.rejects(def.execute({ scope: 'nope' }, { agent: 'dan' }), /scope/)
})

test('relay.todo: counts when readable, warn with set-aside copies, fail when unreadable, skipped without a store', async () => {
  const summary = s => ({ todo: { summary: async () => ({ ok: true, total: 3, open: 2, done: 1, overdue: 1, backups: [], ...s }) } })
  assert.equal((await run({}, 'relay'))['relay.todo'].status, 'skipped')
  const good = (await run(summary({}), 'relay'))['relay.todo']
  assert.equal(good.status, 'ok')
  assert.equal(good.detail, '2 open (1 overdue), 1 done')
  const warned = (await run(summary({ backups: ['todo.json.corrupt-1', 'todo.json.corrupt-2'] }), 'relay'))['relay.todo']
  assert.equal(warned.status, 'warn')
  assert.match(warned.detail, /2 unreadable copies set aside \(todo\.json\.corrupt-2\)/)
  const failed = (await run(summary({ ok: false, error: 'the file cannot be read (wrong content)' }), 'relay'))['relay.todo']
  assert.equal(failed.status, 'fail')
  assert.match(failed.detail, /cannot be read/)
})

test('video.ytdlp / video.ffmpeg: version when found, fail when the tools are loaded but a program is missing', async () => {
  assert.equal((await run({}, 'video'))['video.ytdlp'].status, 'skipped')
  const found = { 'yt-dlp': { ok: true, version: '2026.12.06', path: '/usr/local/bin/yt-dlp' }, ffmpeg: { ok: true, version: '5.1.8-0+deb12u1', path: 'ffmpeg' } }
  const video = (loaded, answers, extra = {}) => ({ video: { loaded, missing: loaded ? [] : ['video_probe', 'video_storyboard', 'video_subtitles', 'video_zoom'], plugin: '0.8.5', version: async tool => answers[tool], ...extra } })
  let out = await run(video(true, found), 'video')
  assert.deepEqual(Object.keys(out).sort(), ['video.cookies', 'video.ffmpeg', 'video.tools', 'video.ytdlp'])
  assert.equal(out['video.cookies'].status, 'skipped')
  assert.equal(out['video.tools'].status, 'ok')
  assert.equal(out['video.tools'].detail, 'video tools loaded (dsh-video-storyboard 0.8.5): video_probe, video_storyboard, video_subtitles, video_zoom')
  assert.equal(out['video.ytdlp'].status, 'ok')
  assert.equal(out['video.ytdlp'].detail, 'yt-dlp found (2026.12.06) at /usr/local/bin/yt-dlp')
  assert.equal(out['video.ffmpeg'].detail, 'ffmpeg found (5.1.8-0+deb12u1) at ffmpeg')
  out = await run(video(true, { ...found, 'yt-dlp': { ok: false, path: 'yt-dlp', error: 'no such program' } }), 'video')
  assert.equal(out['video.ytdlp'].status, 'fail')
  assert.match(out['video.ytdlp'].detail, /^yt-dlp not found at yt-dlp \(no such program\): online videos/)
  assert.equal(out['video.ffmpeg'].status, 'ok')
  // Video tools not loaded: a missing program is only a warning, a present one says the tools are missing.
  out = await run(video(false, { ...found, ffmpeg: { ok: false, error: 'no such program' } }), 'video')
  assert.equal(out['video.ytdlp'].status, 'warn')
  assert.match(out['video.ytdlp'].detail, /but the video tools are not loaded/)
  assert.equal(out['video.ffmpeg'].status, 'warn')
  // A slow yt-dlp (first Python start) gets 8 s, not the run's default.
  assert.equal(buildChecks({}).find(c => c.id === 'video.ytdlp').timeoutMs, 8000)
})

test('video.tools: names the missing tools and why (not installed, or installed but not loaded)', async () => {
  const base = { loaded: true, version: async () => ({ ok: true, version: 'x' }) }
  let out = await run({ video: { ...base, missing: ['video_zoom'], plugin: '0.8.5' } }, 'video')
  assert.equal(out['video.tools'].status, 'fail')
  assert.match(out['video.tools'].detail, /^not loaded: video_zoom; dsh-video-storyboard 0\.8\.5 is installed but did not register them/)
  out = await run({ video: { ...base, loaded: false, missing: ['video_probe', 'video_storyboard'] } }, 'video')
  assert.match(out['video.tools'].detail, /^not loaded: video_probe, video_storyboard; the dsh-video-storyboard plugin is not installed/)
  assert.equal((await run({}, 'video'))['video.tools'].status, 'skipped')
})

test('video.cookies: none warns, a signed-in file is ok until it expires, never shows a value', async () => {
  const day = 86_400_000
  const with_ = c => ({ video: { loaded: true, missing: [], version: async () => ({ ok: true, version: 'x' }), cookies: () => c } })
  let out = await run(with_({ set: false }), 'video')
  assert.equal(out['video.cookies'].status, 'warn')
  assert.match(out['video.cookies'].detail, /^none set up: YouTube may refuse the server .* JARVIS_YT_COOKIES/)
  out = await run(with_({ set: true, error: 'the file is missing' }), 'video')
  assert.equal(out['video.cookies'].status, 'fail')
  out = await run(with_({ set: true, youtube: 0 }), 'video')
  assert.equal(out['video.cookies'].status, 'fail')
  out = await run(with_({ set: true, youtube: 9 }), 'video')
  assert.equal(out['video.cookies'].status, 'warn')
  assert.match(out['video.cookies'].detail, /no sign-in cookie/)
  out = await run(with_({ set: true, youtube: 9, loginExpiresMs: NOW + 30 * day }), 'video')
  assert.equal(out['video.cookies'].status, 'ok')
  assert.equal(out['video.cookies'].detail, `9 youtube.com cookies, signed in until ${new Date(NOW + 30 * day).toISOString().slice(0, 10)} (YouTube can end the session sooner)`)
  out = await run(with_({ set: true, youtube: 9, loginExpiresMs: NOW - day }), 'video')
  assert.equal(out['video.cookies'].status, 'fail')
  assert.match(out['video.cookies'].detail, /sign-in expired/)
  // The daily check (cookie-check.ts): a refusal fails even when the expiry date looks fine.
  const probed = p => ({ video: { ...with_({ set: true, youtube: 9, loginExpiresMs: NOW + 30 * day }).video, cookieCheck: () => p } })
  out = await run(probed({ at: NOW - 3_600_000, state: 'refused', why: "Sign in to confirm you're not a bot" }), 'video')
  assert.equal(out['video.cookies'].status, 'fail')
  assert.match(out['video.cookies'].detail, /^YouTube refused the cookies at the last check \(.* UTC\): Sign in to confirm/)
  out = await run(probed({ at: NOW - 3_600_000, state: 'ok', why: 'YouTube accepted the cookies' }), 'video')
  assert.equal(out['video.cookies'].status, 'ok')
  assert.match(out['video.cookies'].detail, /; YouTube took them at .* UTC$/)
})

test('relay.errors: quiet is ok, new or fatal errors warn, no book is skipped', async () => {
  assert.equal((await run({}))['relay.errors'].status, 'skipped')
  const none = await run({ errors: { recent: () => ({ entries: 0, fatal: 0, classes: 0, newClasses: 0 }) } })
  assert.equal(none['relay.errors'].status, 'ok')
  const old = await run({ errors: { recent: () => ({ entries: 4, fatal: 0, classes: 1, newClasses: 0, top: { kind: 'tool.video_probe', message: 'yt-dlp not found', count: 4 } }) } })
  assert.equal(old['relay.errors'].status, 'ok')
  assert.match(old['relay.errors'].detail, /4 in 1 class; most: tool.video_probe 4× \(yt-dlp not found\)/)
  const bad = await run({ errors: { recent: () => ({ entries: 3, fatal: 1, classes: 2, newClasses: 1, top: { kind: 'panic', message: 'boom', count: 2 } }) } })
  assert.equal(bad['relay.errors'].status, 'warn')
  assert.match(bad['relay.errors'].detail, /3 in 2 classes, 1 new, 1 fatal/)
})
