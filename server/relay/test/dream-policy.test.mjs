// The fixed rules of Dream Stage 1: folder choice, exact comparison, promotion
// detection and the one-line note. No MemPalace and no DSH needed.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as d from '../src/dream-policy.ts'
import { FOLDERS } from '../src/memory-policy.ts'

test('the agreed folders are the only refile targets', () => {
  assert.deepEqual([...FOLDERS], ['people', 'work', 'projects', 'decisions', 'preferences', 'health', 'home', 'facts'])
  assert.equal(d.isFolder('health'), true)
  assert.equal(d.isFolder('tasks'), false)
  assert.equal(d.isFolder('archive'), false)
})

test('a folder wins only when its vocabulary clearly wins', () => {
  const cases = [
    ["I'm allergic to penicillin.", 'health', /allergy/],
    ["The user's favourite tea is masala chai.", 'preferences', /preference/],
    ['My sister is called Priya.', 'people', /relative/],
    ['I work at Acme Corp.', 'work', /employer/],
    ['The deploy for the new project failed.', 'projects', /project/],
    ['We decided to cancel the subscription.', 'decisions', /decision/],
    ['The spare key is under the blue flowerpot.', 'home', /home/],
  ]
  for (const [text, folder, matched] of cases) {
    const result = d.classifyTopic(text)
    assert.equal(result.folder, folder, text)
    assert.match(result.matched.join(' '), matched, text)
  }
  assert.equal(d.classifyTopic('The sky is blue.').folder, null)
  // One weak term is not enough.
  assert.equal(d.classifyTopic('tea').folder, null)
  // Two folders tying is ambiguous, and the pass leaves it alone.
  const tie = d.classifyTopic('My work project is late.')
  assert.equal(tie.folder, null)
  assert.equal(tie.ambiguous, true)
})

test('texts are compared without case, width, spacing or trailing punctuation', () => {
  assert.equal(d.normalizeText('  The  USER’s   tea. '), 'the user’s tea')
  assert.equal(d.normalizeText('ＡＢＣ！'), 'abc')
  assert.equal(d.mergeKey('Hello, world!'), d.mergeKey('  hello,   world  '))
  assert.notEqual(d.mergeKey('hello world'), d.mergeKey('hello there'))
})

test('sentences keep their words and their punctuation', () => {
  assert.deepEqual(d.splitSentences('One. Two! Three?\nFour'), ['One.', 'Two!', 'Three?', 'Four'])
  assert.deepEqual(d.splitSentences('   '), [])
})

test('only a typed message gives the user\'s words; voice and Dan are ignored', () => {
  const typed = '2026-12-09T20:00:00Z — the user typed: I am allergic to penicillin.\nDan replied: Noted.'
  assert.equal(d.parseUserTyped(typed), 'I am allergic to penicillin.')
  const said = '2026-12-09T20:00:00Z — the user said: I am allergic to penicillin.\nDan replied: Noted.'
  assert.equal(d.parseUserTyped(said), null)
  assert.equal(d.parseUserTyped('just a note'), null)
})

test('a lasting statement is promoted verbatim, and only from the whitelist', () => {
  assert.deepEqual(d.detectPromotion("I'm allergic to penicillin."), { quote: "I'm allergic to penicillin.", matched: 'allergy' })
  assert.deepEqual(d.detectPromotion('Remember that the spare key is under the blue drawer.'), {
    quote: 'Remember that the spare key is under the blue drawer.', matched: 'remember',
  })
  assert.equal(d.detectPromotion('The sky is blue.'), null)
  assert.equal(d.detectPromotion('I like this film.'), null)

  // The quote is never rewritten, even when it starts with a cue.
  const remember = d.detectPromotion('Remember that I am allergic to penicillin.')
  assert.equal(remember?.quote, 'Remember that I am allergic to penicillin.')
})

test('questions, hypotheticals, other people and secrets are never promoted', () => {
  assert.equal(d.promotionReject('Am I allergic to penicillin?'), 'a question')
  assert.match(d.promotionReject('If I were allergic to penicillin.'), /conditional/)
  assert.match(d.promotionReject('My sister is allergic to penicillin.'), /someone else/)
  assert.match(d.promotionReject('I take my medication when they say so.'), /someone else/)
  assert.match(d.promotionReject('my password is hunter2'), /secret/)
  assert.equal(d.promotionReject("I'm allergic to penicillin."), null)
  assert.equal(d.promotionReject('I prefer tea'), null)
})

test('one typed message can yield several separate quotes', () => {
  const found = d.promotionCandidates("I'm allergic to penicillin. My sister is allergic too. I prefer tea.")
  assert.deepEqual(found.map(item => item.quote), ["I'm allergic to penicillin.", 'I prefer tea.'])
})

test('the note says what would have happened, and says nothing when nothing would', () => {
  assert.equal(
    d.dreamNote({ scanned: 9, refiled: 7, merged: 2, promoted: 3, digests: 2, archived: 1, skipped: 4 }),
    'Would have: 7 refiled, 2 duplicates merged, 3 promoted, 2 folder digests, 1 archived.',
  )
  assert.equal(d.dreamNote({ scanned: 0, refiled: 0, merged: 0, promoted: 0, digests: 0, archived: 0, skipped: 0 }), 'Nothing to do.')
  assert.equal(d.dreamNote({ scanned: 1, refiled: 1, merged: 0, promoted: 0, digests: 0, archived: 0, skipped: 0 }), 'Would have: 1 refiled.')
})

test('previews are single-line and bounded', () => {
  assert.equal(d.preview('one\ntwo   three'), 'one two three')
  const long = d.preview('x'.repeat(300))
  assert.equal(long.length, 200)
  assert.ok(long.endsWith('…'))
})
