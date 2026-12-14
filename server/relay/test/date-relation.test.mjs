// Date relation tags (CC-2026-W50-8): every dated field the todo, reminder, mission_status and
// recall tools return says how it stands against now, and a passed one says its outcome is not
// recorded unless the store records it.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { NO_OUTCOME, dateTagsOn, daysBetween, instantTag, relationTag, saidTag, tagDatesInText } from '../src/date-relation.ts'
import { TodoStore, dueText, runTodo } from '../src/todo.ts'
import { whenText } from '../src/reminders.ts'
import { dueTag } from '../src/missions.ts'
import { describeHits } from '../src/memory-policy.ts'

const ZONE = 'Asia/Kolkata'
// Sun 13 Dec 2026, 14:00 in Kolkata (08:30 UTC)
const NOW = Date.UTC(2026, 11, 13, 8, 30)
const root = mkdtempSync(join(tmpdir(), 'date-tags-'))
test.after(() => rmSync(root, { recursive: true, force: true }))

test('the switch: on unless JARVIS_DATE_TAGS says off', () => {
  assert.equal(dateTagsOn({}), true)
  assert.equal(dateTagsOn({ JARVIS_DATE_TAGS: '1' }), true)
  for (const off of ['0', 'off', 'false', 'NO', ' 0 ']) assert.equal(dateTagsOn({ JARVIS_DATE_TAGS: off }), false, off)
})

test('relationTag: passed days say the outcome is not recorded', () => {
  assert.equal(daysBetween('2026-12-13', '2026-12-06'), -7)
  assert.equal(relationTag('2026-12-06', undefined, NOW, ZONE), `[Sun 2026-12-06 · 7 days ago · passed · ${NO_OUTCOME}]`)
  assert.equal(relationTag('2026-12-12', undefined, NOW, ZONE), `[Sat 2026-12-12 · yesterday · passed · ${NO_OUTCOME}]`)
  assert.equal(relationTag('2026-12-06', undefined, NOW, ZONE, { passedNote: 'not marked done' }), `[Sun 2026-12-06 · 7 days ago · passed · not marked done, ${NO_OUTCOME}]`)
  assert.equal(relationTag('2026-12-06', undefined, NOW, ZONE, { outcome: 'done 2026-12-07' }), '[Sun 2026-12-06 · 7 days ago · passed · done 2026-12-07]')
})

test('relationTag: today, tomorrow, hours and days ahead', () => {
  assert.equal(relationTag('2026-12-13', undefined, NOW, ZONE), '[Sun 2026-12-13 · today]')
  assert.equal(relationTag('2026-12-14', '09:00', NOW, ZONE), '[Mon 2026-12-14 09:00 · tomorrow · in 19 h · upcoming]')
  assert.equal(relationTag('2026-12-13', '14:20', NOW, ZONE), '[Sun 2026-12-13 14:20 · today · in 20 min · upcoming]')
  assert.equal(relationTag('2026-12-13', '09:00', NOW, ZONE), `[Sun 2026-12-13 09:00 · today · 5 h ago · passed · ${NO_OUTCOME}]`)
  assert.equal(relationTag('2026-12-20', '10:00', NOW, ZONE), '[Sun 2026-12-20 10:00 · in 7 days · upcoming]')
  assert.equal(relationTag('2026-12-20', undefined, NOW, ZONE), '[Sun 2026-12-20 · in 7 days · upcoming]')
  // An unknown zone falls back to Kolkata rather than throwing.
  assert.equal(relationTag('2026-12-06', undefined, NOW, 'Not/AZone'), `[Sun 2026-12-06 · 7 days ago · passed · ${NO_OUTCOME}]`)
})

test('instantTag and saidTag', () => {
  assert.equal(instantTag(Date.UTC(2026, 11, 8, 13, 30), NOW, ZONE, { passedNote: 'not marked done' }), `[Tue 2026-12-08 19:00 · 5 days ago · passed · not marked done, ${NO_OUTCOME}]`)
  assert.equal(saidTag('2026-12-03', NOW, ZONE), '[said 10 days ago; plans in it were as of then, outcome not recorded]')
  assert.equal(saidTag('2026-12-13', NOW, ZONE), '[said today; plans in it were as of then, outcome not recorded]')
})

test('tagDatesInText: each real ISO date in free text, once', () => {
  assert.equal(tagDatesInText('Cardiology review on 2026-12-05 at 10:00.', NOW, ZONE), `Cardiology review on 2026-12-05 [Sat 2026-12-05 · 8 days ago · passed · ${NO_OUTCOME}] at 10:00.`)
  assert.equal(tagDatesInText('Flight 2026-12-20 06:15', NOW, ZONE), 'Flight 2026-12-20 06:15 [Sun 2026-12-20 06:15 · in 7 days · upcoming]')
  assert.equal(tagDatesInText('not a date 2026-13-45, nor 2026-02-30', NOW, ZONE), 'not a date 2026-13-45, nor 2026-02-30')
  // Already tagged: left alone.
  const once = tagDatesInText('on 2026-12-05', NOW, ZONE)
  assert.equal(tagDatesInText(once, NOW, ZONE), once)
})

test('todo: list carries the tags (and the old format when off)', async () => {
  const store = new TodoStore(join(root, 'todo.json'))
  const add = async args => { const r = await runTodo(store, { action: 'add', ...args }, { now: NOW, zone: ZONE, tags: true }); assert.equal(r.ok, true, r.message); return r.message }
  await add({ text: 'dentist', due: '2026-12-06' })
  await add({ text: 'call the bank', due: '2026-12-14', time: '09:00' })
  await add({ text: 'no date' })
  const on = await runTodo(store, { action: 'list' }, { now: NOW, zone: ZONE, tags: true })
  assert.match(on.message, /1\. dentist due \[Sun 2026-12-06 · 7 days ago · passed · not marked done, outcome not recorded\]/)
  assert.match(on.message, /2\. call the bank due \[Mon 2026-12-14 09:00 · tomorrow · in 19 h · upcoming\]/)
  assert.match(on.message, /3\. no date$/m)
  const off = await runTodo(store, { action: 'list' }, { now: NOW, zone: ZONE, tags: false })
  assert.match(off.message, /1\. dentist due 2026-12-06 \(overdue\)/)
  assert.doesNotMatch(off.message, /passed/)
  // A done item says when it was done, not "not recorded".
  assert.equal(dueText({ due: '2026-12-06', done: '2026-12-07T05:00:00Z' }, NOW, ZONE), 'due [Sun 2026-12-06 · 7 days ago · passed · done 2026-12-07]')
  assert.equal(dueText({ done: '2026-12-07T05:00:00Z' }, NOW, ZONE), '(done 2026-12-07)')
  assert.equal(dueText({}, NOW, ZONE), '')
})

test('reminders: fired, done, and next', () => {
  const base = { zone: ZONE, repeat: 'none', next: Date.UTC(2026, 11, 8, 13, 30) }
  assert.equal(whenText({ ...base, fired: new Date(Date.UTC(2026, 11, 8, 13, 30)).toISOString() }, ZONE, NOW),
    `(fired [Tue 2026-12-08 19:00 · 5 days ago · passed · not marked done, ${NO_OUTCOME}])`)
  assert.equal(whenText({ ...base, done: '2026-12-08T14:00:00Z' }, ZONE, NOW), '(done; was [Tue 2026-12-08 19:00 · 5 days ago · passed · marked done])')
  assert.equal(whenText({ ...base, next: Date.UTC(2026, 11, 14, 3, 30) }, ZONE, NOW), '; next [Mon 2026-12-14 09:00 · tomorrow · in 19 h · upcoming], once')
  assert.equal(whenText({ ...base, next: NOW - 60_000, pending: NOW - 60_000 }, ZONE, NOW), '; next [Sun 2026-12-13 13:59 · today · 1 min ago · passed · due now, waiting for a device], once')
})

test('missions: due tags for open and closed missions', () => {
  assert.equal(dueTag({ status: 'active', due: '2026-12-01' }, NOW, ZONE), ` (due [Tue 2026-12-01 · 12 days ago · passed · still open, ${NO_OUTCOME}])`)
  assert.equal(dueTag({ status: 'done', due: '2026-12-01' }, NOW, ZONE), ' (due [Tue 2026-12-01 · 12 days ago · passed · mission done])')
  assert.equal(dueTag({ status: 'active', due: '2026-12-13' }, NOW, ZONE), ' (due [Sun 2026-12-13 · today])')
  assert.equal(dueTag({ status: 'active' }, NOW, ZONE), '')
})

test('recall: said-when tag and dates inside the memory', () => {
  const hit = { id: 'drawer_1', text: 'User said the cardiology review is on 2026-12-05.', room: 'facts', when: '2026-12-03', at: Date.UTC(2026, 11, 3, 6, 0), similarity: 0.8, authority: 'allowed', reason: '' }
  const on = describeHits('cardiology', [hit], 0, { now: NOW, zone: ZONE })
  assert.match(on, /- \[drawer_1\] 2026-12-03 \[said 10 days ago; plans in it were as of then, outcome not recorded\] \(facts, allowed\): User said the cardiology review is on 2026-12-05 \[Sat 2026-12-05 · 8 days ago · passed · outcome not recorded\]\./)
  const off = describeHits('cardiology', [hit], 0)
  assert.match(off, /- \[drawer_1\] 2026-12-03 \(facts, allowed\): User said the cardiology review is on 2026-12-05\.$/m)
})
