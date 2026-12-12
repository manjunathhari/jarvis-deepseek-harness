// Unit tests for the spoken morning review (runner, short commands) and its schedule.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ASK_MS, GAP_MS, OFFER_MS, ReviewRunner, lineFallbackMs, matchCommand } from '../src/review.ts'
import { LATE_LIMIT_MS, MorningSettingsStore, checkChange, daysText, nextRun, runMorning, scheduleText } from '../src/morning-schedule.ts'
import { parseClientFrame } from '../src/protocol.ts'

const line = (text, extra = {}) => ({ text, item: null, title: '', url: '', source: '', ...extra })
const REVIEW = {
  length: 5, seconds: 75, asOf: 1,
  segments: [
    { kind: 'weather', label: 'Weather', tile: 't-weather', channel: '', lines: [line('Good morning. It is 21 degrees.')] },
    { kind: 'world', label: 'World', tile: 't-world', channel: '', lines: [line('From around the world.'), line('Story A, from BBC.', { item: 0, title: 'Story A', url: 'https://bbc.co.uk/a', source: 'BBC' }), line('Story B, from NPR.', { item: 1, title: 'Story B', url: 'https://npr.org/b', source: 'NPR' })] },
    { kind: 'india', label: 'India', tile: 't-india', channel: '', lines: [line('Here in India.'), line('Story C, from The Hindu.', { item: 0, title: 'Story C', url: 'https://thehindu.com/c', source: 'The Hindu' })] },
    { kind: 'close', label: 'Live TV', tile: 't-player', channel: 'ndtv', lines: [line('That is the morning. Shall I put on NDTV 24x7 live?')] },
  ],
}

/** Fake timers: run them by hand. */
function clock() {
  let now = 0
  const pending = new Map()
  let seq = 0
  return {
    timers: { set: (fn, ms) => { const id = ++seq; pending.set(id, { fn, at: now + ms }); return id }, clear: id => pending.delete(id) },
    async advance(ms) {
      const until = now + ms
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        pending.delete(due[0])
        now = due[1].at
        due[1].fn()
        await new Promise(r => setImmediate(r))
      }
      now = until
    },
  }
}

function setup(overrides = {}) {
  const said = []
  const cmds = []
  const played = []
  const more = []
  let n = 0
  const c = clock()
  const host = {
    fetch: async () => structuredClone(REVIEW),
    show: async () => ({ ok: true, windowId: 'w-room' }),
    play: async (channel, device) => { played.push([channel, device]); return { ok: true, message: `Playing ${channel}.` } },
    speak: (_d, text) => { said.push(text); return `room-${++n}` },
    room: (windowId, cmd) => { cmds.push({ windowId, ...cmd }); return true },
    more: async (_d, l) => { more.push(l.title) },
    cancelTurn: () => { more.push('cancelled') },
    log: () => {},
    ...overrides,
  }
  const runner = new ReviewRunner(host, c.timers)
  const lastId = () => `room-${n}`
  return { runner, said, cmds, played, more, clock: c, lastId }
}

test('the review reads line by line as the device finishes each one, lighting up tiles', async () => {
  const { runner, said, cmds, clock: c, lastId } = setup()
  const r = await runner.start('pc', 5)
  assert.equal(r.ok, true)
  assert.match(r.message, /about 1 minute, Weather, World, India, Live TV/)
  assert.deepEqual(said, ['Good morning. It is 21 degrees.'])
  assert.deepEqual(cmds[0], { windowId: 'w-room', action: 'focus', tile: 't-weather' })
  assert.equal(cmds[1].action, 'review')
  assert.equal(cmds[1].label, 'Weather')
  assert.equal(cmds[1].step, 1)
  assert.equal(cmds[1].total, 4)
  // A "spoken" for another line does nothing; the right one moves on after a short gap.
  runner.spoken('room-999')
  await c.advance(GAP_MS)
  assert.equal(said.length, 1)
  runner.spoken(lastId())
  await c.advance(GAP_MS)
  assert.deepEqual(said.slice(1), ['From around the world.'])
  runner.spoken(lastId()); await c.advance(GAP_MS)
  assert.equal(said.at(-1), 'Story A, from BBC.')
  assert.deepEqual(cmds.filter(x => x.action === 'focus').at(-1), { windowId: 'w-room', action: 'focus', tile: 't-world', item: 0 })
})

test('with the voice off, a timer worked out from the words moves the review on', async () => {
  const { runner, said, clock: c } = setup()
  await runner.start('pc', 5)
  await c.advance(lineFallbackMs('Good morning. It is 21 degrees.') - 1)
  assert.equal(said.length, 1)
  await c.advance(1)
  assert.equal(said.length, 2)
})

test('skip, back, stop', async () => {
  const { runner, said, cmds } = setup()
  await runner.start('pc', 5)
  assert.match(await runner.command('next'), /Skipped to World/)
  assert.equal(said.at(-1), 'From around the world.')
  assert.match(await runner.command('next'), /India/)
  assert.match(await runner.command('back'), /Back to World/)
  assert.equal(said.at(-1), 'From around the world.')
  assert.match(await runner.command('stop'), /Stopped/)
  assert.equal(runner.active, false)
  assert.equal(cmds.at(-1).action, 'review_end')
  assert.match(await runner.command('next'), /No review is running/)
})

test('more on that asks Dan about the headline being read, then carries on', async () => {
  const { runner, said, more, clock: c, lastId } = setup()
  await runner.start('pc', 5)
  await runner.command('next') // World intro
  runner.spoken(lastId()); await c.advance(GAP_MS) // Story A
  assert.match(await runner.command('more'), /Story A/)
  assert.deepEqual(more, ['Story A'])
  assert.equal(said.at(-1), 'Story B, from NPR.')
  assert.equal(runner.phase, 'reading')
})

test('the written brief: a pause after each held part until "carry on"; late additions come before the close', async () => {
  const held = structuredClone(REVIEW)
  held.segments[1].hold = true
  let asked = 0
  const { runner, said, cmds, clock: c, lastId } = setup({
    fetch: async () => structuredClone(held),
    late: () => { asked++; return [{ kind: 'since', label: 'Since the brief', tile: '', channel: '', lines: [line('Since six forty — something new.')] }] },
  })
  await runner.start('pc', 5)
  for (let i = 0; i < 3; i++) { runner.spoken(lastId()); await c.advance(GAP_MS) }
  assert.equal(said.at(-1), 'Story B, from NPR.')
  runner.spoken(lastId()); await c.advance(GAP_MS)
  assert.equal(runner.phase, 'paused', 'stands before India')
  assert.equal(said.at(-1), 'Story B, from NPR.')
  assert.match(cmds.at(-1).title, /Next: India/)
  await c.advance(60_000)
  assert.equal(said.at(-1), 'Story B, from NPR.', 'waits as long as it takes')
  assert.match(await runner.command('resume'), /Carrying on/)
  assert.equal(said.at(-1), 'Here in India.')
  runner.spoken(lastId()); await c.advance(GAP_MS)
  runner.spoken(lastId()); await c.advance(GAP_MS)
  assert.equal(said.at(-1), 'Since six forty — something new.')
  assert.equal(asked, 1)
  runner.spoken(lastId()); await c.advance(GAP_MS)
  assert.equal(said.at(-1), 'That is the morning. Shall I put on NDTV 24x7 live?')
  assert.equal(asked, 1, 'asked once per review')
})

test('"skip" at a held pause reads the part ahead rather than skipping it', async () => {
  const held = structuredClone(REVIEW)
  held.segments[1].hold = true
  const { runner, said, clock: c, lastId } = setup({ fetch: async () => structuredClone(held) })
  await runner.start('pc', 5)
  for (let i = 0; i < 4; i++) { runner.spoken(lastId()); await c.advance(GAP_MS) }
  assert.equal(runner.phase, 'paused')
  assert.match(await runner.command('next'), /On to India/)
  assert.equal(said.at(-1), 'Here in India.')
})

test('the closing offer plays the channel on yes, or ends quietly', async () => {
  const a = setup()
  await a.runner.start('phone', 5)
  await a.runner.command('next'); await a.runner.command('next'); await a.runner.command('next')
  a.runner.spoken(a.lastId()); await a.clock.advance(GAP_MS)
  assert.equal(a.runner.phase, 'offer')
  assert.equal(matchCommand('Yes please', a.runner.phase), 'yes')
  assert.match(await a.runner.command('yes'), /Playing ndtv/)
  assert.deepEqual(a.played, [['ndtv', 'phone']])
  assert.equal(a.runner.active, false)

  const b = setup()
  await b.runner.start('pc', 5)
  await b.runner.command('next'); await b.runner.command('next'); await b.runner.command('next')
  b.runner.spoken(b.lastId()); await b.clock.advance(GAP_MS)
  await b.clock.advance(OFFER_MS)
  assert.equal(b.runner.active, false)
  assert.deepEqual(b.played, [])
})

test('a scheduled start asks first and begins after 10 s, or stops on "not now"', async () => {
  const a = setup()
  await a.runner.start('pc', 5, { ask: true })
  assert.deepEqual(a.said, ['Good morning. Shall I begin your morning review?'])
  assert.equal(a.runner.phase, 'asking')
  await a.clock.advance(ASK_MS)
  assert.equal(a.said.at(-1), 'Good morning. It is 21 degrees.')

  const b = setup()
  await b.runner.start('pc', 5, { ask: true })
  assert.equal(matchCommand('not now', b.runner.phase), 'no')
  assert.match(await b.runner.command('no'), /no review this morning/)
  await b.clock.advance(ASK_MS * 2)
  assert.equal(b.said.length, 1)
})

test('quiet: only the room with its Start button; Dan says nothing until asked', async () => {
  const { runner, said, cmds } = setup()
  await runner.start('pc', 5, { quiet: true })
  assert.deepEqual(said, [])
  assert.equal(cmds.at(-1).label, 'Morning review ready')
  await runner.command('start')
  assert.equal(said.at(-1), 'Good morning. It is 21 degrees.')
})

test('Dan starting it mid-reply waits for the reply to end; a question pauses it', async () => {
  const { runner, said } = setup()
  await runner.start('pc', 5, { deferred: true })
  assert.deepEqual(said, [])
  runner.turnEnded()
  assert.equal(said.length, 1)
  runner.interrupt()
  assert.equal(runner.phase, 'paused')
  assert.match(await runner.command('resume'), /Carrying on/)
  assert.equal(said.length, 2)
})

test('a device that went away ends the review', async () => {
  const { runner } = setup({ speak: () => undefined })
  await runner.start('pc', 5)
  assert.equal(runner.active, false)
})

test('short commands are recognised; anything longer goes to Dan', () => {
  assert.equal(matchCommand('Skip.', 'reading'), 'next')
  assert.equal(matchCommand('Dan, go back', 'reading'), 'back')
  assert.equal(matchCommand('more on that please', 'reading'), 'more')
  assert.equal(matchCommand('Play that', 'reading'), 'play')
  assert.equal(matchCommand("That's enough", 'reading'), 'stop')
  assert.equal(matchCommand('carry on', 'paused'), 'resume')
  assert.equal(matchCommand('yes', 'reading'), undefined)
  assert.equal(matchCommand('what is the weather in Mysuru tomorrow', 'reading'), undefined)
  assert.equal(matchCommand('skip the part about the budget and tell me', 'reading'), undefined)
})

test('the schedule: settings are checked and saved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'morning-'))
  const store = new MorningSettingsStore(join(dir, 'settings.json'))
  assert.deepEqual(store.get(), { time: '07:30', days: [1, 2, 3, 4, 5], length: 10, mode: 'speak', device: 'auto', localHelp: true })
  store.update({ time: '7:05', days: [6, 0, 0], length: 5 })
  const again = new MorningSettingsStore(join(dir, 'settings.json'))
  assert.equal(again.get().time, '07:05')
  assert.deepEqual(again.get().days, [0, 6])
  assert.throws(() => checkChange({ time: '25:00' }))
  assert.throws(() => checkChange({ length: 4 }))
  assert.throws(() => checkChange({ mode: 'loud' }))
  assert.equal(daysText([1, 2, 3, 4, 5]), 'weekdays')
  assert.equal(daysText([0, 1, 2, 3, 4, 5, 6]), 'every day')
  assert.equal(daysText([1, 3]), 'Mon, Wed')
})

test('the next run skips days that are off', () => {
  const s = { time: '07:30', days: [1, 2, 3, 4, 5], length: 10, mode: 'speak', device: 'auto' }
  // Saturday 2026-12-05 09:00 IST -> Monday 2026-12-07 07:30 IST (02:00 UTC).
  const next = nextRun(s, 'Asia/Kolkata', Date.parse('2026-12-05T03:30:00Z'))
  assert.equal(new Date(next).toISOString(), '2026-12-07T02:00:00.000Z')
  assert.equal(nextRun({ ...s, mode: 'off' }, 'Asia/Kolkata', 0), undefined)
  assert.match(scheduleText(s, 'Asia/Kolkata', Date.parse('2026-12-05T03:30:00Z')), /07:30 \(Asia\/Kolkata\), weekdays, 10 minutes; Dan asks.*Next: Monday 07:30/)
})

test('at the set time: PC first, quiet when the user was just talking, nothing when late or offline', async () => {
  const s = { time: '07:30', days: [1, 2, 3, 4, 5], length: 10, mode: 'speak', device: 'auto' }
  const slot = Date.parse('2026-12-07T02:00:00Z')
  const started = []
  const host = (over = {}) => ({
    connected: () => ['phone', 'pc'], lastUserTurn: () => 0, busy: () => false,
    start: async (device, length, opts) => { started.push([device, length, opts]); return { ok: true, message: 'ok' } },
    log: () => {}, ...over,
  })
  assert.equal(await runMorning(s, host(), slot, slot + 1000), 'started')
  assert.deepEqual(started.at(-1), ['pc', 10, { ask: true }])
  assert.equal(await runMorning(s, host({ connected: () => ['phone'] }), slot, slot), 'started')
  assert.equal(started.at(-1)[0], 'phone')
  assert.equal(await runMorning(s, host({ lastUserTurn: () => slot - 60_000 }), slot, slot), 'offered')
  assert.deepEqual(started.at(-1)[2], { quiet: true })
  assert.equal(await runMorning({ ...s, mode: 'quiet' }, host(), slot, slot), 'offered')
  assert.equal(await runMorning({ ...s, device: 'phone' }, host({ connected: () => ['pc'] }), slot, slot), 'no device')
  assert.equal(await runMorning(s, host(), slot, slot + LATE_LIMIT_MS + 1), 'late')
  assert.equal(await runMorning(s, host({ connected: () => [] }), slot, slot), 'no device')
})

test('frames: spoken, morning.set and review buttons are checked', () => {
  assert.deepEqual(parseClientFrame(JSON.stringify({ v: 1, type: 'spoken', requestId: 'room-1' })), { v: 1, type: 'spoken', requestId: 'room-1' })
  assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'spoken' })))
  assert.deepEqual(parseClientFrame(JSON.stringify({ v: 1, type: 'morning.set', time: '07:00', days: [5, 1, 1], length: 5, mode: 'quiet', device: 'phone' })),
    { v: 1, type: 'morning.set', time: '07:00', days: [1, 5], length: 5, mode: 'quiet', device: 'phone' })
  assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'morning.set', length: 4 })))
  assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'morning.set', days: [7] })))
  assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'morning.set', exec: 'x' })))
  assert.equal(parseClientFrame(JSON.stringify({ v: 1, type: 'room.event', windowId: 'w-1', event: 'review', action: 'next' })).action, 'next')
  assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'room.event', windowId: 'w-1', event: 'review', action: 'install' })))
  assert.throws(() => parseClientFrame(JSON.stringify({ v: 1, type: 'room.event', windowId: 'w-1', event: 'player', action: 'next' })))
})

test('withMissions puts the due missions right after the weather, and nothing when none is due', async () => {
  const { withMissions } = await import('../src/review.ts')
  const line = text => ({ text, item: null, title: '', url: '', source: '' })
  const review = { length: 3, asOf: 1, seconds: 60, segments: [
    { kind: 'weather', label: 'Weather', tile: 't-weather', channel: '', lines: [line('Good morning.')] },
    { kind: 'top', label: 'Most covered', tile: 't-top', channel: '', lines: [line('The story.')] },
  ] }
  assert.equal(withMissions(review, []), review)
  const r = withMissions(review, ['One mission needs your eye.', 'Mission m1 is due today, with 0 of 2 steps done.'])
  assert.deepEqual(r.segments.map(s => s.kind), ['weather', 'missions', 'top'])
  assert.equal(r.segments[1].tile, '', 'no tile to light up')
  assert.equal(r.segments[1].hold, undefined, 'no pause: the news follows')
  assert.ok(r.seconds > review.seconds)
  assert.equal(review.segments.length, 2, 'the original is left alone')
})

test('withWeek goes after the weather and the missions', async () => {
  const { withMissions, withWeek } = await import('../src/review.ts')
  const line = text => ({ text, item: null, title: '', url: '', source: '' })
  const review = { length: 3, asOf: 1, seconds: 60, segments: [
    { kind: 'weather', label: 'Weather', tile: 't-weather', channel: '', lines: [line('Good morning.')] },
    { kind: 'top', label: 'Most covered', tile: 't-top', channel: '', lines: [line('The story.')] },
  ] }
  assert.deepEqual(withWeek(withMissions(review, ['m']), ['w']).segments.map(s => s.kind), ['weather', 'missions', 'week', 'top'])
  assert.deepEqual(withWeek(review, ['w']).segments.map(s => s.kind), ['weather', 'week', 'top'])
  assert.equal(withWeek(review, []), review)
})
