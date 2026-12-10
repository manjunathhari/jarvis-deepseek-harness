// The fixed rules of Dream Stage 1: evidence-based folder choice, exact
// comparison, promotion detection and the one-line note. No MemPalace, no DSH.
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

test('words claimed by two folders count for neither, and that list is derived', () => {
  assert.ok(d.SHARED_TERMS.has('my boss'))
  assert.ok(d.SHARED_TERMS.has('task'))
  assert.ok(d.SHARED_TERMS.has('note'))
  assert.ok(d.SHARED_TERMS.has('plan'))
  assert.ok(d.SHARED_TERMS.has('decision'))
  assert.ok(d.SHARED_TERMS.has('decisions'))
  assert.ok(d.SHARED_TERMS.has('condition'))
  assert.equal(d.SHARED_TERMS.has('penicillin'), false)
  assert.deepEqual(d.foldersForTerm('my boss'), ['people', 'work'])
})

test('a room\'s own words are its vocabulary', () => {
  assert.equal(d.sourceVocabulary('tasks').has('task'), true)
  assert.equal(d.sourceVocabulary('work_notes').has('note'), true)
  assert.equal(d.sourceVocabulary('work_notes').has('work'), true)
})

test('a folder needs two signals, one phrase and a real margin', () => {
  const cases = [
    ["I'm allergic to penicillin.", 'health'],
    ["The user's favourite tea is masala chai.", 'preferences'],
    ['My sister is called Priya.', 'people'],
    ['I work at Acme Corp and my salary is paid monthly.', 'work'],
    ['The deploy for the new project failed.', 'projects'],
    ['We decided to cancel the subscription.', 'decisions'],
    ['The spare key to my flat is under the blue flowerpot.', 'home'],
  ]
  for (const [text, folder] of cases) {
    const result = d.classifyTopic(text)
    assert.equal(result.folder, folder, text)
    assert.ok(result.score >= d.MIN_REFILE_SCORE, `${text}: score ${result.score}`)
    assert.ok(result.signals.length >= d.MIN_REFILE_SIGNALS, text)
    assert.ok(result.signals.some(signal => signal.kind === 'phrase'), text)
  }
})

test('one weak word is never enough', () => {
  const one = d.classifyTopic('The approved plan is in the note.', { sourceRoom: 'tasks' })
  assert.equal(one.folder, null)
  assert.match(one.reason, /only one signal/)
  assert.equal(one.signals.length, 1)
  assert.equal(one.signals[0].term, 'approved')

  const noPhrase = d.classifyTopic('approved and cancelled')
  assert.equal(noPhrase.folder, null)
  assert.match(noPhrase.reason, /no phrase-level evidence/)
})

test('a shared word is ignored and explained, not counted', () => {
  const match = d.classifyTopic('A condition of the flat.', { sourceRoom: 'tasks' })
  assert.equal(match.folder, null)
  assert.match(match.reason, /no counted evidence/)
  assert.ok(match.ignored.some(signal => signal.term === 'condition' && signal.why === 'shared word'))
})

test('a single word in a phrase is not counted twice', () => {
  const match = d.classifyTopic('The project is late.')
  assert.equal(match.folder, null)
  assert.equal(match.signals.length, 1, 'the phrase subsumes the word inside it')
})

test('two folders too close together fail closed', () => {
  const match = d.classifyTopic('My doctor prescribed my medication and I work at Acme, where my salary is paid monthly.')
  assert.equal(match.folder, null)
  assert.equal(match.ambiguous, true)
  assert.match(match.reason, /two folders are close/)
})

test('the two bad refiles from the report are not proposed, and say why', () => {
  const alfred = d.classifyTopic(
    'Note for a later Alfred job (9 Dec 2026): in j13 he changed server/test/morning-live.mjs beyond the '
    + 'approved plan, treating remote 5xx (503) replies from Google News and YouTube as a pass with a note.',
    { sourceRoom: 'tasks' },
  )
  assert.equal(alfred.folder, null)
  assert.match(alfred.reason, /only one signal/)
  assert.deepEqual(alfred.signals.map(signal => signal.term), ['approved'])

  const files = d.classifyTopic(
    'Pending task: when the PC is back online, save the drafted logs/decisions.md and logs/tasks.md, '
    + 'and check the condition of the backup drive.',
    { sourceRoom: 'tasks' },
  )
  assert.equal(files.folder, null)
  assert.match(files.reason, /no counted evidence/)
  const ignored = files.ignored.map(signal => signal.term)
  assert.ok(ignored.includes('decisions'))
  assert.ok(ignored.includes('condition'))
})

test('a genuine health fact sitting in tasks is still suggested, with its evidence', () => {
  const match = d.classifyTopic(
    'Pending task: collect my prescription from the pharmacy; the doctor said to take the tablets daily.',
    { sourceRoom: 'tasks' },
  )
  assert.equal(match.folder, 'health')
  assert.ok(match.score >= 4, String(match.score))
  const terms = match.signals.map(signal => signal.term)
  assert.ok(terms.includes('my prescription'))
  assert.ok(terms.includes('the pharmacy'))
  for (const signal of match.signals) assert.match(signal.snippet, /prescription|pharmacy|doctor/i)
})

test('a source folder\'s own words do not count', () => {
  const match = d.classifyTopic('My job is to keep the task list tidy.', { sourceRoom: 'tasks' })
  assert.equal(match.folder, null)
  assert.ok(match.ignored.some(signal => signal.why === 'source folder' || signal.why === 'shared word'))
})

test('the classifier has no evidence for a plain sentence', () => {
  assert.equal(d.classifyTopic('The sky is blue.').folder, null)
  assert.equal(d.classifyTopic('tea').folder, null)
  assert.equal(d.classifyTopic('The sky is blue.').signals.length, 0)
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

test('the note suggests, never acts, and is silent when empty', () => {
  assert.equal(
    d.dreamNote({ scanned: 9, refiled: 7, merged: 2, promoted: 3, digests: 2, archived: 1, skipped: 4 }),
    'Would suggest: 7 refiles, 2 duplicates merged, 3 promoted, 2 folder digests, 1 archived.',
  )
  assert.equal(d.dreamNote({ scanned: 0, refiled: 0, merged: 0, promoted: 0, digests: 0, archived: 0, skipped: 0 }), 'Nothing to suggest.')
  assert.equal(d.dreamNote({ scanned: 1, refiled: 1, merged: 0, promoted: 0, digests: 0, archived: 0, skipped: 0 }), 'Would suggest: 1 refile.')
})

test('previews are single-line and bounded', () => {
  assert.equal(d.preview('one\ntwo   three'), 'one two three')
  const long = d.preview('x'.repeat(300))
  assert.equal(long.length, 200)
  assert.ok(long.endsWith('…'))
})
