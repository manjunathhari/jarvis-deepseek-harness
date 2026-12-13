// Dan's hands on the PC (pc-control.ts) against a fake Windows-MCP: sessions, cards, audit, takeover.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PcHands } from '../src/pc-control.ts'
import { snapshotText } from './pc-fixture.mjs'

const text = t => ({ content: [{ type: 'text', text: t }] })

function rig({ snaps = {}, answers = {}, version = '0.9.1' } = {}) {
  const calls = []
  const audit = []
  const reports = []
  const asked = []
  const clock = { t: 1_000_000 }
  let answer = 'allowed-once'
  const mcp = {
    async call(name, args) {
      calls.push({ name, args })
      if (name === 'Snapshot') return text(snapshotText(snaps))
      if (answers[name] !== undefined) return text(answers[name])
      return text(`${name} done.`)
    },
    async close() {},
  }
  const hands = new PcHands({
    apps: ['Notepad', 'Calculator'],
    connect: () => mcp,
    audit: l => audit.push(l),
    report: e => reports.push(e),
    now: () => clock.t,
  })
  const ask = async (reason) => { asked.push(reason); return answer }
  hands.attach({ url: 'http://100.101.102.103:47391/mcp', key: 'k'.repeat(64), version })
  return { hands, calls, audit, reports, asked, clock, ask, setAnswer: a => { answer = a } }
}

test('off until the PC turns it on', async () => {
  const hands = new PcHands({ apps: ['Notepad'], connect: () => { throw new Error('no') }, audit() {}, report() {}, now: () => 0 })
  assert.match((await hands.look()).message, /PC control is off/)
  assert.match((await hands.click('Edit', undefined, false, async () => 'allowed-once')).message, /PC control is off/)
})

test('a session needs one card, for listed apps only', async () => {
  const r = rig()
  assert.match((await r.hands.click('Edit', undefined, false, r.ask)).message, /No session/)
  assert.match((await r.hands.start(['Outlook'], 'mail', 5, r.ask)).message, /not on the list/)
  assert.equal(r.asked.length, 0)
  r.setAnswer('rejected')
  assert.match((await r.hands.start(['notepad'], 'write a line', 5, r.ask)).message, /Not approved/)
  r.setAnswer('allowed-once')
  const ok = await r.hands.start(['notepad'], 'write a line', 5, r.ask)
  assert.equal(ok.ok, true)
  assert.match(r.asked.at(-1), /use Notepad on this PC for 5 minutes: write a line/)
  assert.deepEqual(r.hands.sessionApps, ['Notepad'])
})

test('a plain click runs without another card, by label from a fresh snapshot, and is audited', async () => {
  const r = rig()
  await r.hands.start(['Notepad'], 'test', 10, r.ask)
  const before = r.asked.length
  const res = await r.hands.click('Edit', undefined, false, r.ask)
  assert.equal(res.ok, true, res.message)
  assert.equal(r.asked.length, before)
  assert.deepEqual(r.calls.map(c => c.name).slice(-3), ['Snapshot', 'Click', 'Snapshot'])
  assert.deepEqual(r.calls.find(c => c.name === 'Click').args, { label: 1, clicks: 1 })
  assert.match(res.message, /Clicked menuitem "Edit"[\s\S]*Text editor/)
  assert.equal(r.audit.at(-1).tool, 'pc_click')
  assert.equal(r.audit.at(-1).approval, 'session')
})

test('risky clicks ask each time; a no clicks nothing', async () => {
  const r = rig()
  await r.hands.start(['Notepad'], 'test', 10, r.ask)
  r.setAnswer('rejected')
  const res = await r.hands.click('Close', undefined, false, r.ask)
  assert.match(res.message, /Not approved/)
  assert.match(r.asked.at(-1), /click button "Close" in Untitled - Notepad/)
  assert.equal(r.calls.some(c => c.name === 'Click'), false)
  r.setAnswer('allowed-once')
  assert.equal((await r.hands.click('Save', undefined, false, r.ask)).ok, true)
  assert.match(r.asked.at(-1), /Save as" dialog/)
})

test('typing keeps the text out of the audit', async () => {
  const r = rig()
  await r.hands.start(['Notepad'], 'test', 10, r.ask)
  const res = await r.hands.type('Text editor', 'Hello from Dan', false, r.ask)
  assert.equal(res.ok, true, res.message)
  assert.deepEqual(r.calls.find(c => c.name === 'Type').args, { label: 3, text: 'Hello from Dan', clear: false, caret_position: 'end', press_enter: false })
  const line = r.audit.at(-1)
  assert.equal(line.textLen, 14)
  assert.equal(JSON.stringify(r.audit).includes('Hello from Dan'), false)
})

test('keys: never, ask, or free', async () => {
  const r = rig()
  await r.hands.start(['Notepad'], 'test', 10, r.ask)
  assert.match((await r.hands.keys('win+r', r.ask)).message, /never allowed/)
  const n = r.asked.length
  assert.equal((await r.hands.keys('ctrl+z', r.ask)).ok, true)
  assert.equal(r.asked.length, n)
  await r.hands.keys('ctrl+s', r.ask)
  assert.equal(r.asked.length, n + 1)
  assert.deepEqual(r.calls.filter(c => c.name === 'Shortcut').map(c => c.args.shortcut), ['ctrl+z', 'ctrl+s'])
})

test('nothing happens when the window in front is not in the session', async () => {
  const r = rig({ snaps: { focused: 'Inbox - Outlook' } })
  await r.hands.start(['Notepad'], 'test', 10, r.ask)
  const res = await r.hands.click('Edit', undefined, false, r.ask)
  assert.match(res.message, /window in front is an app Dan may not use/)
  assert.doesNotMatch(res.message, /Outlook/)
  assert.equal(r.calls.some(c => c.name === 'Click'), false)
})

test('the user taking the desktop ends the session and is booked', async () => {
  const r = rig({ answers: { Click: 'USER_CONTROL: the user has the desktop' } })
  await r.hands.start(['Notepad'], 'test', 10, r.ask)
  const res = await r.hands.click('Edit', undefined, false, r.ask)
  assert.match(res.message, /took the desktop back/)
  assert.equal(r.hands.sessionApps, undefined)
  assert.equal(r.reports.at(-1).kind, 'pc-user-took-over')
})

test('sessions run out, end on a stop, and pc_done hands the desktop back', async () => {
  const r = rig()
  await r.hands.start(['Notepad'], 'test', 2, r.ask)
  r.clock.t += 2 * 60_000 + 1
  assert.match((await r.hands.click('Edit', undefined, false, r.ask)).message, /No session/)
  await r.hands.start(['Notepad'], 'test', 10, r.ask)
  r.hands.endSession('reply stopped')
  assert.equal(r.hands.sessionApps, undefined)
  await r.hands.start(['Notepad'], 'test', 10, r.ask)
  assert.match((await r.hands.done()).message, /Session closed/)
  assert.deepEqual(r.calls.at(-1), { name: 'ControlStatus', args: { release: true } })
})

test('another version than the pinned one is booked; detach turns it off', async () => {
  const r = rig({ version: '0.9.2' })
  assert.equal(r.reports[0].kind, 'pc-version')
  r.hands.detach('turned off on the PC')
  assert.equal(r.hands.attached, false)
  assert.match((await r.hands.look()).message, /PC control is off/)
})

test('pc_open launches an app that is not open and switches to one that is', async () => {
  const r = rig({ snaps: { windows: ['Inbox - Outlook'] } })
  await r.hands.start(['Notepad', 'Calculator'], 'test', 10, r.ask)
  await r.hands.open('Calculator', undefined)
  assert.deepEqual(r.calls.find(c => c.name === 'App').args, { mode: 'launch', name: 'Calculator' })
  const r2 = rig()
  await r2.hands.start(['Notepad'], 'test', 10, r2.ask)
  await r2.hands.open('notepad', undefined)
  assert.deepEqual(r2.calls.find(c => c.name === 'App').args, { mode: 'switch', name: 'Untitled - Notepad' })
  assert.match((await r2.hands.open('Paint', undefined)).message, /not in this session/)
})
