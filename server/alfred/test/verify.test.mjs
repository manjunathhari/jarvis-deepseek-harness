// Unit tests for the worker's own run of the plan's checks (verify.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checksToRun, fixBrief, receiptSection, sameCheck, verdict, MAX_CHECKS } from '../src/verify.ts'

test('verdict: exit 0 passes, anything else fails, a timeout says so', () => {
  assert.deepEqual(verdict(0, false), { pass: true })
  assert.deepEqual(verdict(1, false), { pass: false, note: 'exit code 1' })
  assert.deepEqual(verdict(null, true), { pass: false, note: 'timed out' })
  assert.deepEqual(verdict(0, true), { pass: false, note: 'timed out' })
  assert.deepEqual(verdict(null, false), { pass: false, note: 'killed' })
})

test('checksToRun skips checks already passed since the last change, keeps order, caps the list', () => {
  const checks = ['cd server/alfred && npm test', 'cd server/relay && npm test', 'bash server/test/run-alfred-e2e.sh']
  const recorded = [
    { cmd: 'set -o pipefail; cd server/alfred && npm test 2>&1 | tail -40', pass: true },
    { cmd: 'cd server/relay && npm test', pass: false },
  ]
  assert.deepEqual(checksToRun(checks, recorded), ['cd server/relay && npm test', 'bash server/test/run-alfred-e2e.sh'])
  assert.deepEqual(checksToRun(checks, []), checks)
  assert.deepEqual(checksToRun(checks, [], 1), [checks[0]])
  const many = Array.from({ length: 15 }, (_, i) => `true ${i}`)
  assert.equal(checksToRun(many, []).length, MAX_CHECKS)
  assert.deepEqual(checksToRun(['true', 'true'], []), ['true'])
})

test('sameCheck: pipefail, a trailing pipe and 2>&1 do not matter; a narrower run is not the check', () => {
  assert.ok(sameCheck('set -o pipefail; cargo test --locked 2>&1 | tail -30', 'cargo test --locked'))
  assert.ok(sameCheck('npm  test', 'npm test'))
  assert.ok(!sameCheck('npm test -- -t foo', 'npm test'))
  assert.ok(!sameCheck('false || npm test', 'npm test'))
})

test('the receipt section names every command, its result and time, and the tail of a failure', () => {
  const text = receiptSection([
    { cmd: 'true', pass: true, code: 0, ms: 12, timedOut: false, tail: [] },
    { cmd: 'grep -n x README.md', pass: true, code: 0, ms: 1500, timedOut: false, tail: ['1:x'] },
    { cmd: 'false', pass: false, code: 1, ms: 5, timedOut: false, tail: ['boom'] },
    { cmd: 'sleep 999', pass: false, code: null, ms: 600000, timedOut: true, tail: [] },
    { cmd: 'npm test', pass: false, code: null, ms: 0, timedOut: false, skipped: 'time', tail: [] },
    { cmd: 'npm run e2e', pass: false, code: null, ms: 0, timedOut: false, skipped: 'limit', tail: [] },
  ], [{ cmd: 'cd server/alfred && npm test', by: 'alfred' }, { cmd: 'npm run lint', by: 'worker', ms: 44800 }])
  assert.match(text, /^## Checks run by the worker/)
  assert.match(text, /- pass: `true` \(12 ms\)/)
  assert.match(text, /- pass: `grep -n x README.md` \(1\.5 s\)/)
  assert.match(text, /- FAIL: `false` \(5 ms, exit code 1\)\n {2}```\n {2}boom/)
  assert.match(text, /- FAIL: `sleep 999` \(10\.0 min, timed out\)/)
  assert.match(text, /- not run \(out of the worker's time for checks\): `npm test`/)
  assert.match(text, /- not run \(over the limit of 10 checks\): `npm run e2e`/)
  assert.match(text, /- pass \(Alfred's run after the last change, not repeated\): `cd server\/alfred && npm test`/)
  assert.match(text, /- pass \(the worker's earlier run after the last change, not repeated\): `npm run lint` \(44\.8 s\)/)
  assert.match(receiptSection([]), /\(none: the plan names no command to run\)/)
})

test('the fix brief carries only the failing checks and their tails', () => {
  const b = fixBrief([
    { cmd: 'true', pass: true, code: 0, ms: 1, timedOut: false, tail: ['fine'] },
    { cmd: 'false', pass: false, code: 1, ms: 1, timedOut: false, tail: ['it broke'] },
  ])
  assert.match(b, /\$ false\nit broke/)
  assert.doesNotMatch(b, /fine/)
  assert.match(b, /not about your change/)
})

test('a fix brief with only skipped checks says the worker ran out of time, never an empty list', () => {
  const b = fixBrief([{ cmd: 'npm test', pass: false, code: null, ms: 0, timedOut: false, skipped: 'time', tail: [] }])
  assert.match(b, /ran out of its time/)
  assert.doesNotMatch(b, /these failed/)
})
