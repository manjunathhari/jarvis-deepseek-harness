// Unit tests for the phone notifications (docs/notifications.md): one buzz per thing, quiet
// hours, and a queue that waits for a phone instead of shouting into an empty room.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MAX_TRIES, NotificationCenter, RESEND_MS, clean, cleanLine } from '../src/notifications.ts'

const ZONE = 'Asia/Kolkata'
/** 11:30 in Bengaluru: not quiet hours. */
const DAY = Date.parse('2026-12-09T06:00:00Z')
/** 01:30 in Bengaluru: inside the default 23:00–07:00. */
const NIGHT = Date.parse('2026-12-09T20:00:00Z')
const QUIET = { quietStart: '23:00', quietEnd: '07:00' }

function make(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'notify-'))
  const state = { now: opts.now ?? DAY, quiet: opts.quiet ?? QUIET }
  const file = join(dir, 'notifications.json')
  const made = (over = {}) => new NotificationCenter({
    file,
    zone: () => ZONE,
    quiet: () => state.quiet,
    now: () => over.now ?? state.now,
    log: () => undefined,
  })
  return { dir, file, state, center: made, made }
}

const card = (key, over = {}) => ({ kind: 'approval', key, title: 'Dan is waiting for your yes', lines: ['Dan wants to run fs_write.'], ...over })

test('a title and lines are cleaned to what a notification shade shows', () => {
  assert.deepEqual(clean({ kind: 'helper', key: 'k', title: '  Write   finished ', lines: [' one\ntwo ', '', 'three'] }), {
    title: 'Write finished',
    lines: ['one two', 'three'],
  })
  assert.equal(clean({ kind: 'helper', key: 'k', title: '   ', lines: ['x'] }), undefined)
  assert.equal(clean({ kind: 'helper', key: 'k', title: 'x', lines: ['', '  '] }), undefined)
  const many = clean({ kind: 'helper', key: 'k', title: 'x', lines: Array.from({ length: 20 }, (_, i) => `line ${i}`) })
  assert.equal(many.lines.length, 10)
  assert.equal(clean({ kind: 'helper', key: 'k', title: 't', lines: ['x'.repeat(400)] }).lines[0].length, 300)
})

test('the same thing is only ever told once', () => {
  const { center } = make()
  const n = center()
  assert.ok(n.post(card('approval:a1')))
  assert.equal(n.post(card('approval:a1')), undefined, 'a second post of the same key is dropped')
  assert.ok(n.wasTold('approval:a1'))
  assert.equal(n.pending().length, 1)
})

test('quiet hours hold a notification until they end, and nothing is lost', () => {
  const { center, state } = make({ now: NIGHT })
  const n = center()
  n.post(card('alfred:j1:question:1'))
  assert.equal(n.due().length, 0, 'held during quiet hours')
  assert.equal(n.held(), 1)
  const sent = []
  assert.equal(n.flush(r => { sent.push(r); return true }), 0)
  // 07:00 the next morning in Bengaluru.
  state.now = Date.parse('2026-12-10T01:30:00Z')
  assert.equal(n.due().length, 1, 'quiet hours over')
  assert.equal(n.flush(r => { sent.push(r); return true }), 1)
  assert.equal(sent[0].lines[0], 'Dan wants to run fs_write.')
  assert.equal(n.pending().length, 1, 'sent, but kept until the phone acknowledges it')
  assert.ok(n.ack(sent[0].id))
  assert.equal(n.pending().length, 0, 'acknowledged records leave the queue')
})

test('an urgent one goes through quiet hours', () => {
  const { center } = make({ now: NIGHT })
  const n = center()
  n.post(card('approval:a2', { urgent: true }))
  assert.equal(n.due().length, 1)
})

test('with no phone connected it waits, then goes out at the next connection', () => {
  const { center } = make()
  const n = center()
  n.post(card('helper:h1'))
  assert.equal(n.flush(() => false), 0, 'no phone: nothing delivered')
  assert.equal(n.pending().length, 1, 'still waiting')
  const sent = []
  assert.equal(n.flush(r => { sent.push(r); return true }), 1, 'a phone came back')
  assert.equal(sent[0].kind, 'approval')
})

test('the queue and what was told survive a restart', () => {
  const { center, file } = make()
  const first = center()
  first.post(card('approval:a3'))
  first.post(card('jeeves:2026-12-09'))
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.queue.length, 2)
  // A fresh process reads the same file: the told keys stay told, the waiting ones stay waiting.
  const second = center()
  assert.equal(second.post(card('approval:a3')), undefined)
  assert.equal(second.post(card('jeeves:2026-12-09')), undefined)
  assert.equal(second.pending().length, 2)
})

test('a key older than a week may be told again', () => {
  const { center, state } = make()
  const n = center()
  n.post(card('approval:a4'))
  n.flush(r => { n.ack(r.id); return true })
  state.now = DAY + 8 * 86_400_000
  assert.ok(n.post(card('approval:a4')), 'the key aged out')
})

test('a send without an acknowledgement goes again at the next connection or after a while', () => {
  const { center, state } = make()
  const n = center()
  n.post(card('alfred:j2:plan:v1'))
  const sent = []
  const phone = r => { sent.push(r.id); return true }
  assert.equal(n.flush(phone), 1)
  assert.equal(n.flush(phone), 0, 'not again on the next tick')
  assert.equal(n.flush(phone, { resend: true }), 1, 'a phone connected: the unacknowledged goes again')
  state.now += RESEND_MS
  assert.equal(n.flush(phone), 1, 'and again after a while')
  assert.equal(new Set(sent).size, 1, 'always the same id, so the app shows it once')
  // An app that never acknowledges (an old build) is given up after a few tries.
  for (let i = 0; i < MAX_TRIES; i += 1) n.flush(phone, { resend: true })
  assert.equal(n.pending().length, 0)
})

test('a card answered before the phone heard of it is not sent late', () => {
  const { center } = make({ now: NIGHT })
  const n = center()
  n.post(card('approval:a5'))
  assert.equal(n.flush(() => true), 0, 'held by quiet hours')
  assert.ok(n.withdraw('approval:a5'))
  assert.equal(n.pending().length, 0)
  assert.equal(n.post(card('approval:a5')), undefined, 'the key stays told')
  assert.equal(n.withdraw('approval:a5'), false)
})

test('a long line is cut by character, never inside an emoji', () => {
  const line = cleanLine('\u{1F600}'.repeat(400), 300)
  assert.equal(Array.from(line).length, 300)
  assert.doesNotMatch(line, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
  assert.equal(cleanLine('ab\u{1F600}', 3), 'ab\u{1F600}')
})

test('a lone surrogate from upstream is dropped, so the gate never sees invalid JSON', () => {
  const cut = '\u{1F600}'.slice(0, 1) // half an emoji, as a UTF-16 cut elsewhere leaves it
  assert.equal(cleanLine(`ok ${cut}`, 300), 'ok')
  assert.equal(cleanLine(`\uDE00x`, 300), 'x')
  assert.equal(cleanLine('fine \u{1F600}', 300), 'fine \u{1F600}')
})
