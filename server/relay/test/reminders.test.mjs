// Unit tests for reminders: time zones, repeat rules, catch-up, quiet hours, bad input, the
// file (atomic, queued, corrupt), firing order and to-do alerts.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { diskCost } from './disk-cost.mjs'
import {

  REMINDER_RULES, ReminderClock, ReminderSettingsStore, ReminderStore, claimDue, dueLine, inQuiet, lateness, markDelivered,
  nextOccurrence, parseDays, parseWhen, quietEnd, registerReminderTool, runReminder, suggestCut,
} from '../src/reminders.ts'
// The formats before the date relation tags (13 Dec 2026); the tags are tested in date-relation.test.mjs.
process.env.JARVIS_DATE_TAGS = '0'

const root = mkdtempSync(join(tmpdir(), 'reminders-'))
test.after(() => rmSync(root, { recursive: true, force: true }))

const ZONE = 'Asia/Kolkata'
// Tue 2026-12-08 18:00 in Kolkata (12:30 UTC)
const NOW = Date.UTC(2026, 11, 8, 12, 30)
const ist = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h, mi) - 330 * 60_000
let n = 0
const fresh = () => {
  const dir = join(root, `case-${++n}`)
  return { store: new ReminderStore(join(dir, 'reminders.json')), settings: new ReminderSettingsStore(join(dir, 'settings.json')), dir }
}
const call = (s, args, now = NOW) => runReminder(s.store, args, { now, zone: ZONE, settings: s.settings })
const ok = async (s, args, now) => { const r = await call(s, args, now); assert.equal(r.ok, true, r.message); return r.message }
const bad = async (s, args, pattern) => { const r = await call(s, args); assert.equal(r.ok, false, `expected a refusal: ${r.message}`); if (pattern) assert.match(r.message, pattern); return r.message }
const onDisk = s => JSON.parse(readFileSync(s.store.file, 'utf8'))
const SETTINGS = { quietStart: '23:00', quietEnd: '07:00', device: 'auto', mode: 'speak' }

test('parseWhen: local ISO, offsets, HH:MM (next one), relative', () => {
  const a = parseWhen('2026-12-08T19:00', ZONE, NOW)
  assert.equal(a.at, ist(2026, 12, 8, 19, 0))
  assert.equal(a.time, '19:00')
  assert.equal(parseWhen('2026-12-08 19:00', ZONE, NOW).at, ist(2026, 12, 8, 19, 0))
  assert.equal(parseWhen('2026-12-08T13:30:00Z', ZONE, NOW).at, Date.UTC(2026, 11, 8, 13, 30))
  assert.equal(parseWhen('2026-12-08T19:00+05:30', ZONE, NOW).at, ist(2026, 12, 8, 19, 0))
  // 19:00 is later today; 07:00 already passed, so tomorrow.
  assert.equal(parseWhen('19:00', ZONE, NOW).at, ist(2026, 12, 8, 19, 0))
  assert.equal(parseWhen('7:00', ZONE, NOW).at, ist(2026, 12, 9, 7, 0))
  assert.equal(parseWhen('+60m', ZONE, NOW).at, NOW + 3_600_000)
  assert.equal(parseWhen('+1h30m', ZONE, NOW).at, NOW + 90 * 60_000)
  assert.equal(parseWhen('in 2 hours', ZONE, NOW).at, NOW + 2 * 3_600_000)
  assert.equal(parseWhen('+1d', ZONE, NOW).at, NOW + 86_400_000)
  // Whole minutes.
  assert.equal(parseWhen('+60m', ZONE, NOW + 41_000).at, NOW + 3_600_000)
  // Another zone: the same wall time is a different instant.
  assert.equal(parseWhen('2026-12-08T19:00', 'Europe/London', NOW).at, Date.UTC(2026, 11, 8, 19, 0))
  for (const v of ['', 'tomorrow', '25:00', '2026-02-30T10:00', '2026-12-08T24:00', '+0m', '+999999m', 42, undefined]) {
    assert.ok('error' in parseWhen(v, ZONE, NOW), `should refuse ${v}`)
  }
})

test('time zones: DST in London is followed (wall clock, not a fixed offset)', () => {
  const r = { repeat: 'daily', time: '07:30', zone: 'Europe/London' }
  // Sat 28 Mar 2026 (GMT) then Sun 29 Mar (BST starts at 01:00).
  const before = nextOccurrence(r, Date.UTC(2026, 2, 28, 0, 0))
  assert.equal(before, Date.UTC(2026, 2, 28, 7, 30))
  const after = nextOccurrence(r, before)
  assert.equal(after, Date.UTC(2026, 2, 29, 6, 30))
})

test('repeat rules: daily, weekdays, weekly, chosen days', () => {
  const at = (repeat, days) => nextOccurrence({ repeat, days, time: '07:25', zone: ZONE }, NOW)
  assert.equal(at('daily'), ist(2026, 12, 9, 7, 25))
  // Fri 2026-12-11 18:00: the next weekday is Monday 14th.
  const friday = ist(2026, 12, 11, 18, 0)
  assert.equal(nextOccurrence({ repeat: 'weekdays', time: '07:25', zone: ZONE }, friday), ist(2026, 12, 14, 7, 25))
  assert.equal(nextOccurrence({ repeat: 'daily', time: '07:25', zone: ZONE }, friday), ist(2026, 12, 12, 7, 25))
  assert.equal(at('weekly', [0]), ist(2026, 12, 13, 7, 25))
  assert.equal(at('days', [3, 6]), ist(2026, 12, 9, 7, 25))
  assert.deepEqual(parseDays(['Mon', 'friday', 3, 'mon']), [1, 3, 5])
  assert.deepEqual(parseDays('sat, sun'), [0, 6])
  assert.ok('error' in parseDays(['someday']))
  assert.ok('error' in parseDays([]))
})

test('quiet hours across midnight, and when they end', () => {
  assert.equal(inQuiet(SETTINGS, ZONE, ist(2026, 12, 9, 2, 0)), true)
  assert.equal(inQuiet(SETTINGS, ZONE, ist(2026, 12, 8, 23, 0)), true)
  assert.equal(inQuiet(SETTINGS, ZONE, ist(2026, 12, 9, 7, 0)), false)
  assert.equal(inQuiet(SETTINGS, ZONE, ist(2026, 12, 8, 22, 59)), false)
  assert.equal(inQuiet({ quietStart: '07:00', quietEnd: '07:00' }, ZONE, ist(2026, 12, 9, 2, 0)), false)
  assert.equal(inQuiet({ quietStart: '13:00', quietEnd: '14:00' }, ZONE, ist(2026, 12, 9, 13, 30)), true)
  assert.equal(quietEnd(SETTINGS, ZONE, ist(2026, 12, 9, 2, 0)), ist(2026, 12, 9, 7, 0))
  assert.equal(quietEnd(SETTINGS, ZONE, ist(2026, 12, 8, 23, 30)), ist(2026, 12, 9, 7, 0))
  assert.equal(quietEnd(SETTINGS, ZONE, ist(2026, 12, 9, 9, 0)), ist(2026, 12, 9, 9, 0))
  assert.equal(lateness(80 * 60_000), '1 h 20 min')
  assert.equal(lateness(5 * 60_000), '5 min')
  assert.equal(lateness(51 * 3_600_000), '2 days 3 h')
})

test('acceptance 1: one-off at 19:00, one line back with the time; fires at 19:00 with one line', async () => {
  const s = fresh()
  const m = await ok(s, { action: 'add', text: 'take the tablets', when: '19:00' })
  assert.match(m, /^Reminder 1 set: take the tablets; Tue 8 Dec 19:00, once\./)
  const data = onDisk(s)
  assert.equal(data.items[0].next, ist(2026, 12, 8, 19, 0))
  assert.equal(claimDue(data, { now: ist(2026, 12, 8, 18, 59), zone: ZONE, settings: SETTINGS }).due.length, 0)
  const got = claimDue(data, { now: ist(2026, 12, 8, 19, 0), zone: ZONE, settings: SETTINGS })
  assert.equal(got.due.length, 1)
  assert.equal(dueLine(got.due[0]), '[reminder] 19:00 take the tablets')
  const after = markDelivered(got.data, got.due, ist(2026, 12, 8, 19, 0))
  assert.ok(after.items[0].fired)
  // Fired once: never again.
  assert.equal(claimDue(after, { now: ist(2026, 12, 9, 19, 0), zone: ZONE, settings: SETTINGS }).due.length, 0)
})

test('acceptance 2: every weekday at 7:25 fires Mon-Fri only; the list shows the next one', async () => {
  const s = fresh()
  const m = await ok(s, { action: 'add', text: 'check the review', when: '07:25', repeat: 'weekdays' })
  assert.match(m, /weekdays at 07:25, next Wed 9 Dec 07:25/)
  assert.match(await ok(s, { action: 'list' }), /1\. check the review; next Wed 9 Dec 07:25, weekdays at 07:25/)
  let data = onDisk(s)
  const fired = []
  for (let t = NOW; t < NOW + 8 * 86_400_000; t += 60_000) {
    const got = claimDue(data, { now: t, zone: ZONE, settings: SETTINGS })
    data = got.due.length > 0 ? markDelivered(got.data, got.due, t) : got.data
    for (const d of got.due) fired.push(new Date(d.at + 330 * 60_000).toISOString().slice(0, 16))
  }
  assert.deepEqual(fired, ['2026-12-09T07:25', '2026-12-10T07:25', '2026-12-11T07:25', '2026-12-14T07:25', '2026-12-15T07:25', '2026-12-16T07:25'])
})

test('acceptance 3: in an hour with a task: the line carries the task', async () => {
  const s = fresh()
  await ok(s, { action: 'add', text: 'check the pull request', when: '+60m', task: 'look at PR 76 checks and report in one line' })
  const got = claimDue(onDisk(s), { now: NOW + 3_600_000, zone: ZONE, settings: SETTINGS })
  assert.equal(dueLine(got.due[0]), '[reminder] 19:00 check the pull request | task: look at PR 76 checks and report in one line')
})

test('acceptance 5: no device at the time: it waits, then fires once marked late', async () => {
  const s = fresh()
  await ok(s, { action: 'add', text: 'call Amma', when: '2026-12-08T19:00' })
  let data = onDisk(s)
  // 19:00: claimed, but no device took it.
  let got = claimDue(data, { now: ist(2026, 12, 8, 19, 0), zone: ZONE, settings: SETTINGS })
  data = got.data
  assert.equal(data.items[0].pending, ist(2026, 12, 8, 19, 0))
  // 20:20: the PC starts.
  got = claimDue(data, { now: ist(2026, 12, 8, 20, 20), zone: ZONE, settings: SETTINGS })
  assert.equal(got.due.length, 1)
  assert.equal(dueLine(got.due[0]), '[reminder] 19:00 call Amma (late, 1 h 20 min)')
  data = markDelivered(got.data, got.due, ist(2026, 12, 8, 20, 20))
  assert.equal(claimDue(data, { now: ist(2026, 12, 8, 20, 21), zone: ZONE, settings: SETTINGS }).due.length, 0)
})

test('a repeat missed for days catches up once, never a burst', async () => {
  const s = fresh()
  await ok(s, { action: 'add', text: 'stretch', when: '19:00', repeat: 'daily' })
  let data = onDisk(s)
  // Off for three days: 8th, 9th, 10th 19:00 all missed.
  let got = claimDue(data, { now: ist(2026, 12, 11, 10, 0), zone: ZONE, settings: SETTINGS })
  assert.equal(got.due.length, 1)
  assert.match(dueLine(got.due[0]), /^\[reminder\] 19:00 stretch \(late, /)
  data = markDelivered(got.data, got.due, ist(2026, 12, 11, 10, 0))
  assert.equal(data.items[0].next, ist(2026, 12, 11, 19, 0))
  assert.equal(claimDue(data, { now: ist(2026, 12, 11, 10, 1), zone: ZONE, settings: SETTINGS }).due.length, 0)
  // Claimed at 19:00 on the 11th but no device until the 13th: one, and the next is the 13th 19:00.
  got = claimDue(data, { now: ist(2026, 12, 11, 19, 0), zone: ZONE, settings: SETTINGS })
  data = got.data
  got = claimDue(data, { now: ist(2026, 12, 13, 9, 0), zone: ZONE, settings: SETTINGS })
  assert.equal(got.due.length, 1)
  data = markDelivered(got.data, got.due, ist(2026, 12, 13, 9, 0))
  assert.equal(data.items[0].next, ist(2026, 12, 13, 19, 0))
})

test('acceptance 6: quiet hours: due at 02:00 waits until 07:00, unless wake', async () => {
  const s = fresh()
  await ok(s, { action: 'add', text: 'quiet one', when: '2026-12-09T02:00' })
  const m = await ok(s, { action: 'add', text: 'flight check-in', when: '2026-12-09T02:00', wake: true })
  assert.doesNotMatch(m, /quiet hours/)
  let data = onDisk(s)
  assert.match((await call(s, { action: 'list' })).message, /wakes you/)
  let got = claimDue(data, { now: ist(2026, 12, 9, 2, 0), zone: ZONE, settings: SETTINGS })
  assert.deepEqual(got.due.map(d => d.text), ['flight check-in'])
  data = markDelivered(got.data, got.due, ist(2026, 12, 9, 2, 0))
  got = claimDue(data, { now: ist(2026, 12, 9, 6, 59), zone: ZONE, settings: SETTINGS })
  assert.equal(got.due.length, 0)
  got = claimDue(got.data, { now: ist(2026, 12, 9, 7, 0), zone: ZONE, settings: SETTINGS })
  assert.deepEqual(got.due.map(d => dueLine(d)), ['[reminder] 02:00 quiet one'])
  // Adding one in quiet hours says so.
  assert.match(await ok(s, { action: 'add', text: 'x', when: '2026-12-10T01:00' }), /quiet hours \(23:00-07:00\), so it will wait until 07:00/)
})

test('acceptance 7: cancel by number; the list is right afterwards; cancel needs confirmed', async () => {
  const s = fresh()
  await ok(s, { action: 'add', text: 'one', when: '19:00' })
  await ok(s, { action: 'add', text: 'two', when: '20:00' })
  await ok(s, { action: 'add', text: 'three', when: '21:00' })
  await bad(s, { action: 'cancel', id: 2 }, /ask first/)
  assert.match(await ok(s, { action: 'cancel', id: 2, confirmed: true }), /^Cancelled reminder 2: two\./)
  const list = await ok(s, { action: 'list' })
  assert.match(list, /^2 reminders/)
  assert.match(list, /1\. one/)
  assert.match(list, /3\. three/)
  assert.doesNotMatch(list, /two/)
  await bad(s, { action: 'cancel', id: 2, confirmed: true }, /no reminder 2/)
  // Numbers start again at 1 when the list empties.
  await ok(s, { action: 'cancel', id: 1, confirmed: true })
  await ok(s, { action: 'cancel', id: 3, confirmed: true })
  assert.match(await ok(s, { action: 'add', text: 'again', when: '19:00' }), /^Reminder 1 set/)
})

test('acceptance 8: two at the same minute both fire, in order', async () => {
  const s = fresh()
  await ok(s, { action: 'add', text: 'first', when: '19:00' })
  await ok(s, { action: 'add', text: 'second', when: '19:00' })
  const got = claimDue(onDisk(s), { now: ist(2026, 12, 8, 19, 0), zone: ZONE, settings: SETTINGS })
  assert.deepEqual(got.due.map(d => d.text), ['first', 'second'])
  const after = markDelivered(got.data, got.due, ist(2026, 12, 8, 19, 0))
  assert.ok(after.items.every(r => r.fired))
})

test('bad input is refused with a useful message', async () => {
  const s = fresh()
  await bad(s, { action: 'nope' }, /Unknown action/)
  await bad(s, { action: 'add', when: '19:00' }, /reminder text/)
  await bad(s, { action: 'add', text: 'x'.repeat(201), when: '19:00' }, /too long/)
  await bad(s, { action: 'add', text: 'x' }, /Give when/)
  await bad(s, { action: 'add', text: 'x', when: 'soonish' }, /not a time/)
  await bad(s, { action: 'add', text: 'x', when: '2026-12-08T09:00' }, /already passed.*Tue 8 Dec 18:00/)
  await bad(s, { action: 'add', text: 'x', when: '07:00', repeat: 'hourly' }, /repeat must be/)
  await bad(s, { action: 'add', text: 'x', when: '07:00', repeat: 'days' }, /give days/)
  await bad(s, { action: 'add', text: 'x', when: '07:00', repeat: 'weekly', days: ['mon', 'tue'] }, /weekly is one day/)
  await bad(s, { action: 'add', text: 'x', when: '19:00', tag: 'play' }, /tag/)
  await bad(s, { action: 'add', text: 'x', when: '19:00', task: 'y'.repeat(201) }, /task is too long/)
  await bad(s, { action: 'edit', id: 'one', text: 'y' }, /reminder number/)
  await bad(s, { action: 'edit', id: 9, text: 'y' }, /no reminder 9/)
  await bad(s, { action: 'settings', quiet_start: '25:00' }, /HH:MM/)
  await bad(s, { action: 'settings', device: 'tablet' }, /auto, pc or phone/)
  // Control characters are cleaned, not stored.
  assert.match(await ok(s, { action: 'add', text: 'call\n​Amma', when: '19:00' }), /set: call Amma;/)
})

test('edit re-arms; done handles a one-off; done refuses a repeat', async () => {
  const s = fresh()
  await ok(s, { action: 'add', text: 'tablets', when: '19:00' })
  let data = onDisk(s)
  const got = claimDue(data, { now: ist(2026, 12, 8, 19, 0), zone: ZONE, settings: SETTINGS })
  writeFileSync(s.store.file, JSON.stringify(markDelivered(got.data, got.due, ist(2026, 12, 8, 19, 0))))
  assert.match(await ok(s, { action: 'list' }), /fired Tue 8 Dec 19:00, not marked done/)
  assert.match(await ok(s, { action: 'done', id: 1 }), /Marked reminder 1 done/)
  assert.match(await ok(s, { action: 'list' }), /^No reminders/)
  await ok(s, { action: 'edit', id: 1, when: '2026-12-09T09:00' })
  data = onDisk(s)
  assert.equal(data.items[0].done, undefined)
  assert.equal(data.items[0].next, ist(2026, 12, 9, 9, 0))
  // Into a repeat, keeping the time.
  assert.match(await ok(s, { action: 'edit', id: 1, repeat: 'daily' }), /every day at 09:00/)
  await bad(s, { action: 'done', id: 1 }, /repeats/)
  assert.match(await ok(s, { action: 'edit', id: 1, task: 'say how many are left', tag: 'home' }), /then: say how many are left/)
  assert.doesNotMatch(await ok(s, { action: 'edit', id: 1, task: '' }), /then:/)
})

test('settings are saved to their file and shown', async () => {
  const s = fresh()
  assert.match(await ok(s, { action: 'settings' }), /quiet hours 23:00-07:00, device auto, spoken and shown/)
  assert.match(await ok(s, { action: 'settings', quiet_start: '22:30', quiet_end: '6:30', device: 'phone', mode: 'show' }), /22:30-06:30, device phone, shown only/)
  const again = new ReminderSettingsStore(join(s.dir, 'settings.json'))
  assert.equal(again.get().quietEnd, '06:30')
  assert.match(await ok(s, { action: 'settings', quiet_start: '07:00', quiet_end: '07:00' }), /quiet hours off/)
})

test('acceptance 4: a to-do item with a date and time is told when it comes due, once', () => {
  const todo = { version: 1, nextId: 4, items: [
    { id: 1, text: 'buy milk', due: '2026-12-08', time: '18:30', created: 'x' },
    { id: 2, text: 'no time', due: '2026-12-08', created: 'x' },
    { id: 3, text: 'was done', due: '2026-12-08', time: '18:10', created: 'x', done: 'y' },
  ] }
  let data = { version: 1, nextId: 1, items: [] }
  // First look: watching starts now; nothing due before now is told.
  let got = claimDue(data, { now: NOW, zone: ZONE, settings: SETTINGS, todo: { ...todo, items: [...todo.items, { id: 4, text: 'old', due: '2026-12-01', time: '10:00', created: 'x' }] } })
  assert.equal(got.due.length, 0)
  data = got.data
  got = claimDue(data, { now: ist(2026, 12, 8, 18, 30), zone: ZONE, settings: SETTINGS, todo })
  assert.deepEqual(got.due.map(dueLine), ['[to-do due] 18:30 1: buy milk'])
  data = markDelivered(got.data, got.due, ist(2026, 12, 8, 18, 30))
  assert.equal(claimDue(data, { now: ist(2026, 12, 8, 18, 40), zone: ZONE, settings: SETTINGS, todo }).due.length, 0)
  // Moved to a new time: told again at that time.
  const moved = { ...todo, items: [{ ...todo.items[0], time: '19:00' }] }
  assert.equal(claimDue(data, { now: ist(2026, 12, 8, 19, 0), zone: ZONE, settings: SETTINGS, todo: moved }).due.length, 1)
})

test('the file: a corrupt file is set aside and reported, never wiped', async () => {
  const s = fresh()
  mkdirSync(s.dir, { recursive: true })
  writeFileSync(s.store.file, '{"version":1,"items":[{"id":"x"}]}')
  const r = await call(s, { action: 'list' })
  assert.equal(r.ok, false)
  assert.match(r.message, /set aside as reminders\.json\.corrupt-/)
  assert.ok(readdirSync(s.dir).some(f => f.startsWith('reminders.json.corrupt-')))
  assert.match(await ok(s, { action: 'add', text: 'after', when: '19:00' }), /^Reminder 1 set/)
})

test('the file: concurrent adds all land; every call answers in well under 50 ms (plus the disk\'s own save time)', async () => {
  const s = fresh()
  await Promise.all(Array.from({ length: 20 }, (_, i) => ok(s, { action: 'add', text: `r${i}`, when: '19:00' })))
  assert.equal(onDisk(s).items.length, 20)
  assert.deepEqual(onDisk(s).items.map(r => r.id).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1))
  // The better of two rounds (another test file can take the CPU for a few calls; see todo.test.mjs).
  const round = async () => {
    const times = []
    for (let i = 0; i < 30; i++) {
      const t = performance.now()
      await call(s, { action: i % 2 ? 'list' : 'add', text: 'x', when: '+5m' })
      times.push(performance.now() - t)
    }
    times.sort((a, b) => a - b)
    return times[Math.floor(times.length * 0.9)]
  }
  // 50 ms of the tool's own work, plus this disk's time for the saves a call makes (see todo.test.mjs).
  const disk = diskCost(join(s.dir, 'disk'))
  const budget = 50 + 2 * disk
  let p90 = await round()
  if (p90 >= budget) p90 = Math.min(p90, await round())
  assert.ok(p90 < budget, `p90 ${p90.toFixed(1)} ms (budget ${budget.toFixed(1)} ms: 50 + 2 x disk ${disk.toFixed(1)} ms)`)
})

test('the clock: claims, delivers, retries when no device took it', async () => {
  const s = fresh()
  await ok(s, { action: 'add', text: 'first', when: '19:00' })
  await ok(s, { action: 'add', text: 'second', when: '19:00' })
  let now = ist(2026, 12, 8, 19, 0)
  let online = false
  const batches = []
  const clock = new ReminderClock({
    store: s.store, settings: s.settings, zone: () => ZONE, todo: async () => undefined,
    deliver: async (due) => { if (!online) return false; batches.push(due.map(dueLine)); return true },
    log: () => {}, now: () => now,
  })
  await clock.check()
  assert.equal(batches.length, 0)
  assert.ok(onDisk(s).items.every(r => r.pending !== undefined))
  online = true
  now += 5 * 60_000
  await clock.check()
  assert.deepEqual(batches, [['[reminder] 19:00 first (late, 5 min)', '[reminder] 19:00 second (late, 5 min)']])
  await clock.check()
  assert.equal(batches.length, 1)
})

test('the tool: Dan only, rules mention the key points', async () => {
  const s = fresh()
  let def
  let used = 0
  let changed = 0
  registerReminderTool({ tools: { register: d => { def = d } } }, {
    isDan: a => a === 'dan', store: s.store, settings: s.settings, zone: () => ZONE, now: () => NOW,
    onUse: () => { used++ }, changed: () => { changed++ },
  })
  assert.equal(def.name, 'reminder')
  assert.deepEqual(await def.execute({ action: 'list' }, { agent: 'helper' }), { ok: false, message: 'Only Dan can use this.' })
  assert.match((await def.execute({ action: 'add', text: 'x', when: '19:00' }, { agent: 'dan' })).message, /^Reminder 1 set/)
  assert.equal(used, 1)
  assert.equal(changed, 1)
  assert.match(REMINDER_RULES, /not todo/)
  assert.match(REMINDER_RULES, /Never create a reminder the user did not ask for/)
  assert.match(REMINDER_RULES, /\[reminder\] 19:00/)
})

test('to-do told list keeps only keys of items still open with that time (no cap that forgets)', () => {
  const items = Array.from({ length: 400 }, (_, i) => ({ id: i + 1, text: `t${i}`, due: '2026-12-08', time: '18:30', created: 'x' }))
  let data = claimDue({ version: 1, nextId: 1, items: [] }, { now: NOW, zone: ZONE, settings: SETTINGS, todo: { version: 1, nextId: 401, items } }).data
  let got = claimDue(data, { now: ist(2026, 12, 8, 18, 30), zone: ZONE, settings: SETTINGS, todo: { version: 1, nextId: 401, items } })
  assert.equal(got.due.length, 400)
  data = markDelivered(got.data, got.due, ist(2026, 12, 8, 18, 30))
  // All 400 stay remembered: none is told again.
  assert.equal(claimDue(data, { now: ist(2026, 12, 8, 19, 0), zone: ZONE, settings: SETTINGS, todo: { version: 1, nextId: 401, items } }).due.length, 0)
  // Done or removed items drop out of the told list.
  got = claimDue(data, { now: ist(2026, 12, 8, 19, 0), zone: ZONE, settings: SETTINGS, todo: { version: 1, nextId: 401, items: items.slice(0, 2) } })
  assert.equal(got.data.todo.told.length, 2)
})

test('the clock waits 30 s after a device did not show the note, unless a device connects', async () => {
  const s = fresh()
  await ok(s, { action: 'add', text: 'one', when: '19:00' })
  let now = ist(2026, 12, 8, 19, 0)
  let tries = 0
  let take = false
  const clock = new ReminderClock({
    store: s.store, settings: s.settings, zone: () => ZONE, todo: async () => undefined,
    deliver: async () => { tries++; return take }, log: () => {}, now: () => now,
  })
  await clock.check()
  now += 5_000
  await clock.check()
  assert.equal(tries, 1, 'no second note 5 s later')
  now += 30_000
  await clock.check()
  assert.equal(tries, 2)
  take = true
  await clock.check(true)
  assert.equal(tries, 3)
  assert.ok(onDisk(s).items[0].fired)
})

test('J-45: an over-long reminder is refused with the limit, how much to cut and a cut that fits', async () => {
  const s = fresh()
  const long = 'Metro to MG Road with Asha, booking ref KX-4471, platform 2, leave by 18:20, take the blue line two stops, '
    + 'change at Majestic for the green line, carry the card and some change for the parking at the other end please'
  assert.ok(long.length > 200)
  const msg = await bad(s, { action: 'add', text: long, when: '19:00' }, /too long/)
  assert.match(msg, new RegExp(`${long.length} characters; the limit is 200, so cut at least ${long.length - 200}`))
  assert.match(msg, /nothing was saved/)
  const cut = suggestCut(long, 200)
  assert.ok(cut.length <= 200 && cut.length > 150)
  assert.ok(long.startsWith(cut))
  assert.ok(!/[\s,]$/.test(cut))
  assert.ok(msg.includes(`"${cut}"`))
  // The suggested cut goes through as is, and nothing was saved before.
  assert.match(await ok(s, { action: 'add', text: cut, when: '19:00' }), /^Reminder 1 set/)
  // No word break in reach: a plain cut at the limit.
  assert.equal(suggestCut('x'.repeat(250), 200), 'x'.repeat(200))
  assert.equal(suggestCut('short', 200), 'short')
})
