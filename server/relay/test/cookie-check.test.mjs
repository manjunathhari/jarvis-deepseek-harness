// The daily YouTube cookie check: what counts as refused, when it buzzes, the cookies file kept safe.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CookieCheck, PROBE_VIDEO, classify } from '../src/cookie-check.ts'

const GOOD = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1900000000\tSID\tv1\n'
const FRESH = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1900000000\tSID\tv2\n'

function setup(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cookies-'))
  const file = join(dir, 'youtube-cookies.txt')
  writeFileSync(file, GOOD)
  const booked = [], buzzed = [], calls = []
  let now = 1_000_000
  const out = { run: async () => ({ code: 0, stdout: `${PROBE_VIDEO}\n`, stderr: '' }) }
  const make = () => new CookieCheck({
    env: { DSH_VIDEO_COOKIES: file, DSH_YTDLP_PATH: '/usr/local/bin/yt-dlp' },
    stateFile: join(dir, 'state.json'), now: () => now,
    run: (path, args, ms) => { calls.push({ path, args }); return out.run(path, args, ms) },
    book: e => booked.push(e), buzz: (w, sure) => buzzed.push({ w, sure }), ...opts,
  })
  return { dir, file, booked, buzzed, calls, out, make, tick: ms => { now += ms } }
}
const say = (stderr, code = 1) => async () => ({ code, stdout: '', stderr })

test('yt-dlp output is read as ok, refused, botcheck or unknown', () => {
  assert.equal(classify(0, `${PROBE_VIDEO}\n`, '').state, 'ok')
  assert.equal(classify(0, `${PROBE_VIDEO}\n`, 'WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated').state, 'refused')
  assert.equal(classify(1, '', 'ERROR: token rejected by youtube').state, 'refused')
  assert.equal(classify(1, '', `ERROR: [youtube] ${PROBE_VIDEO}: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies`).state, 'botcheck')
  assert.equal(classify(1, '', 'ERROR: Unable to download webpage: <urlopen error [Errno -3] Temporary failure in name resolution>').state, 'unknown')
  assert.equal(classify(0, 'something else', '').state, 'unknown')
})

test('dead cookies buzz once per bad spell, booked each time; a working check resets it', async () => {
  const t = setup()
  t.out.run = say('WARNING: The provided YouTube account cookies are no longer valid')
  const c = t.make()
  assert.equal((await c.check()).state, 'refused')
  await c.check()
  assert.deepEqual(t.buzzed.map(b => b.sure), [true])
  assert.equal(t.booked.filter(e => e.severity === 'error').length, 2)
  t.out.run = async () => ({ code: 0, stdout: `${PROBE_VIDEO}\n`, stderr: '' })
  assert.equal((await c.check()).state, 'ok')
  t.out.run = say('WARNING: The provided YouTube account cookies are no longer valid')
  await c.check()
  assert.equal(t.buzzed.length, 2)
  // The real file is never handed to yt-dlp, and nothing is downloaded.
  const args = t.calls[0].args
  assert.equal(args[args.indexOf('--cookies') + 1], `${t.file}.probe`)
  assert.ok(args.includes('--simulate'))
  assert.ok(!args.includes('--no-warnings'))
  assert.ok(!existsSync(`${t.file}.probe`))
})

test("a bot check (dead cookies or a flagged IP) warns, and buzzes only the second time running", async () => {
  const t = setup()
  t.out.run = say("ERROR: [youtube] x: Sign in to confirm you're not a bot")
  const c = t.make()
  assert.equal((await c.check()).state, 'botcheck')
  assert.equal(t.buzzed.length, 0)
  assert.equal(t.booked[0].severity, 'warn')
  await c.check()
  assert.deepEqual(t.buzzed.map(b => b.sure), [false])
  await c.check()
  assert.equal(t.buzzed.length, 1)
})

test('the bad spell and the daily rhythm survive a restart', async () => {
  const t = setup()
  t.out.run = say('ERROR: token rejected by youtube')
  await t.make().check()
  t.tick(3_600_000)
  const after = t.make()
  assert.equal(after.last().state, 'refused')
  // Next check 23 h after the last one, not 10 min after the restart.
  assert.equal(after.firstWait(), 23 * 3_600_000)
  await after.check()
  assert.equal(t.buzzed.length, 1)
  rmSync(join(t.dir, 'state.json'))
  assert.equal(t.make().firstWait(), 10 * 60_000)
})

test('refreshed cookies replace the file only when valid, the old one kept as .bak; a broken file is put back', async () => {
  const t = setup()
  t.out.run = async (path, args) => { writeFileSync(args[args.indexOf('--cookies') + 1], FRESH); return { code: 0, stdout: `${PROBE_VIDEO}\n`, stderr: '' } }
  const c = t.make()
  await c.check()
  assert.equal(readFileSync(t.file, 'utf8'), FRESH)
  assert.equal(readFileSync(`${t.file}.bak`, 'utf8'), GOOD)
  // A probe that leaves a half-written copy changes nothing.
  t.out.run = async (path, args) => { writeFileSync(args[args.indexOf('--cookies') + 1], ''); return { code: null, stdout: '', stderr: '', error: 'timed out' } }
  await c.check()
  assert.equal(readFileSync(t.file, 'utf8'), FRESH)
  // The real file lost (killed during a video tool's write-back): put back from .bak.
  writeFileSync(t.file, '')
  t.out.run = async () => ({ code: 0, stdout: `${PROBE_VIDEO}\n`, stderr: '' })
  await c.check()
  assert.equal(readFileSync(t.file, 'utf8'), GOOD)
  assert.ok(t.booked.some(e => e.kind === 'video.cookies.restored'))
})

test('nothing to check without cookies or without video tools; network trouble never buzzes', async () => {
  const none = new CookieCheck({ env: {}, run: () => { throw new Error('must not run') } })
  assert.equal(await none.check(), undefined)
  const off = setup({ enabled: () => false })
  off.out.run = () => { throw new Error('must not run') }
  assert.equal(await off.make().check(), undefined)
  const t = setup()
  t.out.run = async () => ({ code: null, stdout: '', stderr: '', error: 'timed out' })
  assert.equal((await t.make().check()).state, 'unknown')
  assert.equal(t.buzzed.length, 0)
})

test('the check can be switched off or spaced out', () => {
  assert.equal(new CookieCheck({ env: {} }).hours(), 24)
  assert.equal(new CookieCheck({ env: { JARVIS_YT_COOKIE_CHECK_HOURS: '0' } }).hours(), 0)
  assert.equal(new CookieCheck({ env: { JARVIS_YT_COOKIE_CHECK_HOURS: '6' } }).hours(), 6)
  assert.equal(new CookieCheck({ env: { JARVIS_YT_COOKIE_CHECK_HOURS: '-3' } }).hours(), 24)
})
