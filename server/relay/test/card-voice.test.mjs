// A yes or a no said while approval cards wait (docs/approval-cards.md): what counts as an
// answer, which card it names, what is left over to ask next, and the apps' copy
// (app/ui/card-voice.js) agreeing.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'
import { cardsFor, expiredLine, parkedLine, readCardReply, readNamedReply, rerunText, waitingLine, whichLine } from '../src/card-voice.ts'

const CASES = [
  ['yes', 'yes', ''], ['Yes.', 'yes', ''], ['yes please', 'yes', ''], ['yes, do that one', 'yes', ''], ['Dan, yes', 'yes', ''],
  ["yes, and what's the weather", 'yes', "what's the weather"], ['yes and open the news', 'yes', 'open the news'],
  ['ok', 'yes', ''], ['okay.', 'yes', ''], ['go ahead', 'yes', ''], ['approve', 'yes', ''], ['Approved!', 'yes', ''],
  ['no', 'no', ''], ['no thanks', 'no', ''], ['cancel that', 'no', ''], ['stop', 'no', ''], ["don't", 'no', ''],
  ['no, what time is it?', 'no', 'what time is it?'], ['Nope. Read me the news', 'no', 'Read me the news'],
  ['no idea what time it is', undefined], ['yesterday was fine', undefined], ['ok what time is it', undefined],
  ['ok, what time is it', undefined], ['go home', undefined], ['what is the weather', undefined],
  ['sure thing, tell me a joke', undefined], ['notes please', undefined], ['yes-man is a film', undefined],
  ['how do I cancel my subscription', undefined], ['', undefined],
]

test('a clear yes or no answers the card; anything else does not', () => {
  for (const [text, answer, rest] of CASES) {
    const got = readCardReply(text)
    assert.equal(got.answer, answer, text)
    if (answer !== undefined) assert.equal(got.rest, rest, text)
    else assert.equal(got.rest, text.trim(), text)
  }
})

const NAMED = [
  ['the second one, no', 'no', 1, ''], ['no to the second one', 'no', 1, ''], ['yes to both', 'yes', 'all', ''],
  ['Yes to the first, and what time is it', 'yes', 0, 'what time is it'], ['second one yes', 'yes', 1, ''],
  ['2, no', 'no', 1, ''], ['yes, the first one', 'yes', 0, ''], ['Dan, no to the last one', 'no', 1, ''],
  ['no to all of them', 'no', 'all', ''], ['yes to the third', 'yes', 2, ''],
  ['yes', 'yes', undefined, ''], ['no idea which one', undefined], ['first, and the news', undefined],
  ['yes, and tell me the first one', 'yes', undefined, 'tell me the first one'],
]

test('a card is named by its place: "the second one, no", "yes to both"', () => {
  for (const [text, answer, ref, rest] of NAMED) {
    const got = readNamedReply(text, 2)
    assert.equal(got.answer, answer, text)
    assert.equal(got.ref, ref, text)
    if (answer !== undefined) assert.equal(got.rest, rest, text)
  }
  assert.deepEqual(cardsFor(readNamedReply('yes', 1), 1), [0], 'one card: a plain yes is for it')
  assert.equal(cardsFor(readNamedReply('yes', 2), 2), undefined, 'two cards: say which')
  assert.deepEqual(cardsFor(readNamedReply('yes to both', 2), 2), [0, 1])
  assert.equal(cardsFor(readNamedReply('yes to the third', 2), 2), undefined, 'no third card')
})

test("the apps read a yes or a no exactly as the server does", () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const source = readFileSync(join(here, '..', '..', '..', 'app', 'ui', 'card-voice.js'), 'utf8')
  const window = {}
  vm.runInNewContext(source, { window })
  for (const [text] of CASES) {
    assert.deepEqual({ ...window.DanCardVoice.readCardReply(text) }, { ...readCardReply(text) }, text)
  }
  for (const [text] of [...NAMED, ...CASES]) {
    for (const n of [1, 2, 3]) {
      const app = window.DanCardVoice.readNamedReply(text, n)
      assert.deepEqual({ ...app }, { ...readNamedReply(text, n) }, `${text} (${n})`)
      assert.deepEqual(window.DanCardVoice.cardsFor(app, n) && [...window.DanCardVoice.cardsFor(app, n)], cardsFor(readNamedReply(text, n), n), `${text} (${n})`)
    }
  }
})

test('the lines Dan says about cards name them', () => {
  assert.match(parkedLine('Save a note called test.'), /Card kept for later: Save a note called test\. Say yes or no/)
  assert.equal(waitingLine(['Save a note.']), '(Still waiting for your yes: Save a note.) ')
  assert.match(waitingLine(['Save a note', 'Delete old.md']), /^\(2 cards are waiting: 1\) Save a note; 2\) Delete old\.md\. Say "yes to the first"/)
  assert.match(whichLine(['A', 'B']), /^Which card\? 1\) A; 2\) B\./)
  assert.match(expiredLine('Save a note called test', 180), /ran out after 180 s without an answer, so it was not done: Save a note called test\./)
  const rerun = rerunText('fs_write', 'Dan wants to save notes/a.md.', { op: 'write', path: 'notes/a.md' })
  assert.match(rerun, /said yes to "Dan wants to save notes\/a\.md"\. Do it now by calling fs_write again/)
  assert.match(rerun, /"path":"notes\/a\.md"/)
})
