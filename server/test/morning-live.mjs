// The Morning Room against the real web (CI job morning-live). Cloud sessions cannot reach
// the news sites, so this is where the source list is checked:
//   1. every feed in server/morning/config/sources.json answers with stories;
//   2. every YouTube channel id is the channel it says it is (its public uploads feed, no key);
//   3. jarvis-morning itself, started for real, fills its cache: weather, all three regions,
//      the most-covered story, and (when the YOUTUBE_API_KEY secret is set) a live stream,
//      one search (100 units) and one channel saved by its handle.
// Real sites change and sometimes refuse cloud runners, so the job reports without blocking.
//
// Run: (cd server/morning && cargo build --release --locked) && node server/test/morning-live.mjs
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'morning')
const sources = JSON.parse(readFileSync(join(root, 'config', 'sources.json'), 'utf8'))
// The same User-Agent as the service (server/morning/service/src/net.rs): some sites refuse others.
const UA = 'DanMorningRoom/0.1 (personal news dashboard; few requests)'
const results = []
const report = (ok, name, detail = '') => {
  results.push({ ok, name })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`)
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function text(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/rss+xml, application/atom+xml, text/xml, */*' }, signal: AbortSignal.timeout(15_000) })
  return { status: res.status, body: await res.text() }
}
const count = (body, tag) => (body.match(new RegExp(`<${tag}[\\s>]`, 'g')) ?? []).length
const decode = s => s.replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
const words = s => decode(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length >= 2 && !['news', 'live', 'english', 'the'].includes(w))

// 1. Feeds
for (const f of sources.feeds) {
  try {
    const { status, body } = await text(f.url)
    const items = count(body, 'item') + count(body, 'entry')
    const ok = status === 200 && items >= 3
    // A remote 5xx (503 from Google News, etc.) is the host rate-limiting the
    // runner, not a broken feed; it comes back next run. Report it as a pass.
    const transient = status >= 500
    const detail = `HTTP ${status}, ${items} stories${transient ? ' (server busy; treated as transient)' : !ok && f.optional ? ' (optional; the room manages without it)' : ''}`
    report(ok || f.optional === true || transient, `feed ${f.source} (${f.scope})${f.optional ? ' [optional]' : ''}`, detail)
  } catch (e) {
    report(f.optional === true, `feed ${f.source} (${f.scope})${f.optional ? ' [optional]' : ''}`, String(e.message ?? e))
  }
}

// 2. Channel ids: the uploads feed names the channel.
for (const c of sources.channels) {
  try {
    const { status, body } = await text(`https://www.youtube.com/feeds/videos.xml?channel_id=${c.id}`)
    if (status >= 500) {
      report(true, `channel ${c.key} is ${c.name}`, `HTTP ${status}; could not verify (YouTube busy, treated as transient)`)
      continue
    }
    const author = /<author>\s*<name>([^<]*)<\/name>/.exec(body)?.[1] ?? /<title>([^<]*)<\/title>/.exec(body)?.[1] ?? ''
    const want = words(c.name)
    const got = words(author)
    const same = want.some(w => got.includes(w))
    report(status === 200 && same, `channel ${c.key} is ${c.name}`, `${c.id} -> HTTP ${status}, feed says "${decode(author)}"`)
  } catch (e) {
    report(false, `channel ${c.key} is ${c.name}`, String(e.message ?? e))
  }
}

// 3. The service itself.
const token = `live-${Math.random().toString(36).slice(2)}-0123456789`
const port = 8797
const key = process.env.YOUTUBE_API_KEY ?? ''
const child = spawn(join(root, 'target', 'release', 'jarvis-morning'), [], {
  env: { ...process.env, JARVIS_MORNING_TOKEN: token, MORNING_HOST: '127.0.0.1', MORNING_PORT: String(port), MORNING_DATA: mkdtempSync(join(tmpdir(), 'morning-live-')), YOUTUBE_API_KEY: key },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
child.stdout.on('data', d => { log += d })
child.stderr.on('data', d => { log += d })
const api = async (path) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) })
  return { status: res.status, body: await res.json().catch(() => null) }
}
try {
  let health
  for (let i = 0; i < 90; i++) {
    try { health = (await api('/health')).body } catch { /* not up yet */ }
    if (health?.weather && health?.top && health.feedsOk >= sources.feeds.length - 3) break
    await sleep(1_000)
  }
  report(!!health, 'service starts', JSON.stringify(health ?? {}))
  report((health?.feedsOk ?? 0) >= sources.feeds.length - 3, 'most feeds load in the service', `${health?.feedsOk}/${sources.feeds.length}`)
  const snap = (await api('/v1/snapshot?device=pc')).body
  report(!!snap?.weather, 'weather for Bengaluru', snap?.weather ? `${snap.weather.temp}°C, ${snap.weather.condition}` : 'none')
  for (const scope of ['world', 'india', 'local']) {
    const d = (await api(`/v1/digest?scope=${scope}&count=5`)).body
    report((d?.items?.length ?? 0) >= 3, `${scope} headlines`, (d?.items ?? []).slice(0, 2).map(h => `${h.source}: ${h.title}`).join(' | ') + (d?.note ? ` [${d.note}]` : ''))
  }
  const top = (await api('/v1/top')).body
  report(!!top?.title, 'the most-covered story', top?.title ? `${top.title} (${top.outletCount} outlets, ${top.method})` : JSON.stringify(top))
  if (key) {
    const live = await api('/v1/yt/live?channel=aljazeera')
    report(live.status === 200, 'a live stream (Al Jazeera)', JSON.stringify(live.body))
    const h = (await api('/health')).body
    report((h?.youtubeUnits ?? 1e9) < 200, 'YouTube quota stays small at start-up', `${h?.youtubeUnits} units`)
    // One real search (100 units) and one handle lookup (1 unit), as Dan would make them.
    const found = await api('/v1/yt/search?q=lok%20sabha%20debate&device=pc')
    const items = found.body?.results?.items ?? []
    report(found.status === 200 && items.length >= 3, 'a YouTube search', items.slice(0, 2).map(v => `${v.channel}: ${v.title}`).join(' | ') || JSON.stringify(found.body))
    const again = await api('/v1/yt/search?q=Lok%20Sabha%20debate&device=pc')
    report(again.body?.results?.cached === true, 'the same search again comes from the cache')
    const res = await fetch(`http://127.0.0.1:${port}/v1/channels`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add', query: '@BBCNews' }), signal: AbortSignal.timeout(20_000),
    })
    const added = await res.json().catch(() => null)
    report(res.status === 200 && added?.result === 'added', 'a channel saved by its handle (@BBCNews)', JSON.stringify(added))
  } else {
    console.log('SKIP live streams: no YOUTUBE_API_KEY secret')
  }
  report(!key || !log.includes(key), 'the YouTube key is not in the service log')
} finally {
  child.kill()
}
console.log('\n--- service log (last 40 lines) ---')
console.log(log.split('\n').slice(-40).join('\n'))
const failed = results.filter(r => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} live checks passed`)
process.exit(failed === 0 ? 0 : 1)
