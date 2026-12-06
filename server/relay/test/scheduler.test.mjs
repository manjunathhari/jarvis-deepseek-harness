// Unit tests for the harness scheduler: local times, restarts, catch-up once, pause, skip.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Scheduler, latestSlot, localDate, localParts, nextSlot, shiftTime, zonedTime } from '../src/scheduler.ts'

const IST = 'Asia/Kolkata'
const at = iso => Date.parse(iso)
const tmp = () => join(mkdtempSync(join(tmpdir(), 'sched-')), 'schedule.json')

test('local times convert both ways in the user\'s zone', () => {
  // 12:00 in Bengaluru is 06:30 UTC.
  assert.equal(new Date(zonedTime(IST, 2026, 12, 6, 12, 0)).toISOString(), '2026-12-06T06:30:00.000Z')
  assert.deepEqual(localParts(IST, at('2026-12-06T06:30:00Z')).hour, 12)
  assert.equal(localDate(IST, at('2026-12-06T19:00:00Z')), '2026-12-07')
  // Daylight saving: 09:00 in London in summer is 08:00 UTC.
  assert.equal(new Date(zonedTime('Europe/London', 2026, 7, 1, 9, 0)).toISOString(), '2026-07-01T08:00:00.000Z')
  assert.equal(shiftTime('12:00', -10), '11:50')
  assert.equal(shiftTime('00:05', -10), '23:55')
})

test('latest and next occurrences, daily and weekly', () => {
  const daily = { kind: 'daily', time: '11:50', timeZone: IST }
  assert.equal(new Date(latestSlot(daily, at('2026-12-06T07:00:00Z'))).toISOString(), '2026-12-06T06:20:00.000Z')
  assert.equal(new Date(latestSlot(daily, at('2026-12-06T05:00:00Z'))).toISOString(), '2026-12-05T06:20:00.000Z')
  assert.equal(new Date(nextSlot(daily, at('2026-12-06T05:00:00Z'))).toISOString(), '2026-12-06T06:20:00.000Z')
  // 2026-12-06 is a Sunday.
  const weekly = { kind: 'weekly', time: '12:15', weekday: 0, timeZone: IST }
  assert.equal(new Date(latestSlot(weekly, at('2026-12-09T12:00:00Z'))).toISOString(), '2026-12-06T06:45:00.000Z')
  assert.equal(new Date(nextSlot(weekly, at('2026-12-09T12:00:00Z'))).toISOString(), '2026-12-13T06:45:00.000Z')
})

function harness(file, startIso) {
  let now = at(startIso)
  const runs = []
  const s = new Scheduler(file, () => now)
  const task = { id: 'daily', spec: () => ({ kind: 'daily', time: '11:50', timeZone: IST }), run: async slot => { runs.push(new Date(slot).toISOString()) } }
  s.add(task)
  return { s, runs, task, set: iso => { now = at(iso) } }
}

test('runs once at the set time, and never twice for the same day', async () => {
  const file = tmp()
  const h = harness(file, '2026-12-06T05:00:00Z') // 10:30 IST, first start
  await h.s.tick()
  assert.deepEqual(h.runs, [], 'first start only sets the baseline')
  h.set('2026-12-06T06:20:30Z') // 11:50:30 IST
  await h.s.tick()
  await h.s.tick()
  assert.deepEqual(h.runs, ['2026-12-06T06:20:00.000Z'])
})

test('server off at the set time: runs once at the next start, only the latest missed day', async () => {
  const file = tmp()
  const a = harness(file, '2026-12-05T05:00:00Z')
  await a.s.tick() // baseline on the 5th, before 11:50
  a.set('2026-12-05T06:21:00Z')
  await a.s.tick()
  assert.equal(a.runs.length, 1)
  // Off from the 5th afternoon until the 7th evening: the 6th and 7th were missed.
  const b = harness(file, '2026-12-07T14:00:00Z')
  await b.s.tick()
  await b.s.tick()
  assert.deepEqual(b.runs, ['2026-12-07T06:20:00.000Z'], 'one catch-up run, for the latest missed occurrence')
  // A restart again the same day does not run it again.
  const c = harness(file, '2026-12-07T15:00:00Z')
  await c.s.tick()
  assert.deepEqual(c.runs, [])
  assert.equal(c.s.status('daily').last.outcome, 'ran')
})

test('a crash part-way through a run is not repeated after the restart', async () => {
  const file = tmp()
  const a = harness(file, '2026-12-06T05:00:00Z')
  await a.s.tick()
  a.set('2026-12-06T06:21:00Z')
  a.task.run = () => new Promise(() => {}) // never finishes: the process "dies" here
  void a.s.tick()
  await new Promise(r => setTimeout(r, 20))
  const b = harness(file, '2026-12-06T06:40:00Z')
  await b.s.tick()
  assert.deepEqual(b.runs, [])
})

test('paused and skipped days pass without running; resuming does not fire a stale run', async () => {
  const file = tmp()
  const h = harness(file, '2026-12-06T05:00:00Z')
  let paused = true
  h.task.paused = () => paused
  h.task.skipped = date => date === '2026-12-08'
  await h.s.tick()
  h.set('2026-12-06T07:00:00Z')
  await h.s.tick()
  assert.deepEqual(h.runs, [])
  paused = false
  await h.s.tick()
  assert.deepEqual(h.runs, [], 'the paused day is used up')
  h.set('2026-12-07T07:00:00Z')
  await h.s.tick()
  h.set('2026-12-08T07:00:00Z')
  await h.s.tick()
  assert.deepEqual(h.runs, ['2026-12-07T06:20:00.000Z'])
  assert.equal(h.s.status('daily').last.outcome, 'skipped')
})

test('changing the time starts afresh instead of firing at once', async () => {
  const file = tmp()
  const h = harness(file, '2026-12-06T04:00:00Z') // 09:30 IST
  let time = '11:50'
  h.task.spec = () => ({ kind: 'daily', time, timeZone: IST })
  await h.s.tick()
  h.set('2026-12-06T04:40:00Z') // 10:10 IST
  time = '09:50'
  await h.s.tick()
  assert.deepEqual(h.runs, [], 'not run just because 09:50 already passed today')
  h.set('2026-12-07T04:21:00Z') // 09:51 IST next day
  await h.s.tick()
  assert.deepEqual(h.runs, ['2026-12-07T04:20:00.000Z'])
})

test('a failing run is recorded and not retried for that day', async () => {
  const file = tmp()
  const h = harness(file, '2026-12-06T05:00:00Z')
  await h.s.tick()
  let calls = 0
  h.task.run = async () => { calls++; throw new Error('model down') }
  h.set('2026-12-06T06:21:00Z')
  await h.s.tick()
  await h.s.tick()
  assert.equal(calls, 1)
  assert.equal(h.s.status('daily').last.outcome, 'failed')
})
