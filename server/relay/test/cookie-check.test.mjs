// The daily YouTube cookie check: what counts as refused, one buzz per bad spell, never without cookies.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CookieCheck, PROBE_VIDEO, classify } from '../src/cookie-check.ts'

test('yt-dlp output is read as ok, refused or unknown', () => {
  assert.equal(classify(0, `${PROBE_VIDEO}\n`, '').state, 'ok')
  assert.equal(classify(1, '', `ERROR: [youtube] ${PROBE_VIDEO}: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies`).state, 'refused')
  assert.equal(classify(1, '', 'WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated').state, 'refused')
  assert.equal(classify(1, '', 'ERROR: token rejected by youtube').state, 'refused')
  assert.equal(classify(1, '', 'ERROR: Unable to download webpage: <urlopen error [Errno -3] Temporary failure in name resolution>').state, 'unknown')
  assert.equal(classify(0, 'something else', '').state, 'unknown')
})

const refused = async () => ({ code: 1, stdout: '', stderr: "ERROR: [youtube] x: Sign in to confirm you're not a bot" })
const fine = async () => ({ code: 0, stdout: `${PROBE_VIDEO}\n`, stderr: '' })

test('a refusal is booked each time and buzzes once until it works again', async () => {
  const booked = []
  const buzzed = []
  let run = refused
  const args = []
  const c = new CookieCheck({
    env: { DSH_VIDEO_COOKIES: '/data/secrets/youtube-cookies.txt', DSH_YTDLP_PATH: '/usr/local/bin/yt-dlp' },
    run: (path, a) => { args.push([path, a]); return run() },
    book: e => booked.push(e), buzz: w => buzzed.push(w), now: () => 1,
  })
  assert.equal((await c.check()).state, 'refused')
  await c.check()
  assert.equal(buzzed.length, 1)
  assert.equal(booked.filter(e => e.severity === 'error').length, 2)
  run = fine
  assert.equal((await c.check()).state, 'ok')
  run = refused
  await c.check()
  assert.equal(buzzed.length, 2)
  // The cookies go in by path, and nothing is downloaded.
  assert.equal(args[0][0], '/usr/local/bin/yt-dlp')
  assert.ok(args[0][1].includes('--simulate'))
  assert.equal(args[0][1][args[0][1].indexOf('--cookies') + 1], '/data/secrets/youtube-cookies.txt')
})

test('no cookies, nothing to check; a network failure is not a refusal', async () => {
  const none = new CookieCheck({ env: {}, run: () => { throw new Error('must not run') } })
  assert.equal(await none.check(), undefined)
  const buzzed = []
  const c = new CookieCheck({ env: { DSH_VIDEO_COOKIES: '/x' }, run: async () => ({ code: null, stdout: '', stderr: '', error: 'timed out' }), buzz: w => buzzed.push(w) })
  assert.equal((await c.check()).state, 'unknown')
  assert.equal(buzzed.length, 0)
})

test('the check can be switched off or spaced out', () => {
  assert.equal(new CookieCheck({ env: {} }).hours(), 24)
  assert.equal(new CookieCheck({ env: { JARVIS_YT_COOKIE_CHECK_HOURS: '0' } }).hours(), 0)
  assert.equal(new CookieCheck({ env: { JARVIS_YT_COOKIE_CHECK_HOURS: '6' } }).hours(), 6)
  assert.equal(new CookieCheck({ env: { JARVIS_YT_COOKIE_CHECK_HOURS: 'x' } }).hours(), 24)
})
