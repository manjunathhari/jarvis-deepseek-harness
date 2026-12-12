// J-14: the quick check before a window command to a quiet PC (quiet-pc.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PC_CHECK_MS, QUIET_PC_MS, quietCheck, timeoutText } from '../src/quiet-pc.ts'

/** A fake clock: sleep moves time; `onStep` runs at each step (a frame arriving, an answer). */
function io(start, { sendOk = true, onStep } = {}) {
  const clock = { t: start, sent: 0, cancelled: 0 }
  let answer
  return {
    clock,
    answer: () => answer?.(),
    io: {
      now: () => clock.t,
      sleep: async ms => { clock.t += ms; onStep?.(clock) },
      send: a => { if (!sendOk) return undefined; clock.sent++; answer = a; return () => { clock.cancelled++ } },
    },
  }
}

test('a PC heard from within two pings, and a phone, are not checked', async () => {
  const f = io(100_000)
  assert.equal(await quietCheck({ phone: false, device: 'pc', lastSeen: 100_000 - QUIET_PC_MS + 1 }, f.io), undefined)
  assert.equal(await quietCheck({ phone: true, device: 'phone', lastSeen: 0 }, f.io), undefined)
  assert.equal(await quietCheck(undefined, f.io), undefined)
  assert.equal(f.clock.sent, 0)
})

test('a quiet PC that answers the list, or sends any frame, passes; the check is cancelled', async () => {
  const t = { phone: false, device: 'pc', lastSeen: 0 }
  const a = io(60_000, { onStep: c => { if (c.t >= 60_500) a.answer() } })
  assert.equal(await quietCheck(t, a.io), undefined)
  assert.equal(a.clock.cancelled, 1)
  assert.ok(a.clock.t - 60_000 < PC_CHECK_MS)
  const t2 = { phone: false, device: 'pc', lastSeen: 0 }
  const b = io(60_000, { onStep: c => { if (c.t >= 61_000) t2.lastSeen = c.t } })
  assert.equal(await quietCheck(t2, b.io), undefined, 'its ping during the check proves the link')
})

test('a silent PC fails after the check, names how long it was quiet, and was not sent the command', async () => {
  const f = io(60_000)
  const why = await quietCheck({ phone: false, device: 'pc', lastSeen: 15_000 }, f.io)
  assert.match(why, /^the PC is connected but not answering: nothing heard from it for 45 s, and no answer to a quick check in 3 s .*The command was not sent$/)
  assert.equal(f.clock.cancelled, 1)
  assert.equal(f.clock.t - 60_000, PC_CHECK_MS)
  // The check could not be sent (link closing): the command's own path reports it.
  assert.equal(await quietCheck({ phone: false, device: 'pc', lastSeen: 0 }, io(60_000, { sendOk: false }).io), undefined)
})

test('timeouts name the device and its own budget', () => {
  assert.equal(timeoutText({ phone: true, device: 'phone', lastSeen: 1_000 }, 15_000, 21_000), 'the phone did not answer in time (15 s; the phone was last heard from 20 s ago and its link is still open)')
  assert.match(timeoutText({ phone: false, device: 'pc', lastSeen: 0 }, 5_000, 2_000), /^the PC did not answer in time \(5 s;/)
})
