// Unit tests for Dan's context budget: the reset limit, overflow recognition and the handover note.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_RESET_TOKENS, HANDOVER_LINES, HANDOVER_MARK, contextBudget, handoverNote, isContextOverflow, overBudget } from '../src/context-budget.ts'

test('reset limit: default, a number, 0 for off, junk keeps the default', () => {
  assert.equal(contextBudget({}).resetTokens, DEFAULT_RESET_TOKENS)
  assert.equal(contextBudget({ JARVIS_CONTEXT_RESET_TOKENS: ' 250000 ' }).resetTokens, 250_000)
  assert.equal(contextBudget({ JARVIS_CONTEXT_RESET_TOKENS: '0' }).resetTokens, 0)
  for (const junk of ['-5', '1e6', 'lots', '12.5', '']) assert.equal(contextBudget({ JARVIS_CONTEXT_RESET_TOKENS: junk }).resetTokens, DEFAULT_RESET_TOKENS, junk)
})

test('over budget only when measured and at or past the limit', () => {
  const b = { resetTokens: 400_000 }
  assert.equal(overBudget(793_393, b), true)
  assert.equal(overBudget(400_000, b), true)
  assert.equal(overBudget(399_999, b), false)
  assert.equal(overBudget(undefined, b), false)
  assert.equal(overBudget(Number.NaN, b), false)
  assert.equal(overBudget(10_000_000, { resetTokens: 0 }), false)
})

test('overflow: DSH codes and the provider wording from 10 Dec', () => {
  assert.equal(isContextOverflow('CONTEXT_WINDOW_EXCEEDED', undefined), true)
  // A failed model-switch summary keeps the old model and the history: never a fresh conversation.
  assert.equal(isContextOverflow('MODEL_SWITCH_COMPACTION_FAILED', undefined), false)
  assert.equal(isContextOverflow('MODEL_SWITCH_COMPACTION_FAILED', 'Cannot switch to deepseek-official/deepseek-v4-pro: context compaction failed: boom. The previous request model is preserved; retry or select a model with a larger context window.'), false)
  assert.equal(isContextOverflow(undefined, 'Cannot switch to x/y: context compaction failed: boom.'), false)
  assert.equal(isContextOverflow(undefined, "This model's maximum context length is 1048576 tokens. However, you requested 1049393 tokens (793393 in the messages, 256000 in the completion)."), true)
  assert.equal(isContextOverflow(undefined, 'context_length_exceeded'), true)
  assert.equal(isContextOverflow(undefined, 'prompt is too long: 210000 tokens > 200000 maximum'), true)
  assert.equal(isContextOverflow('RATE_LIMIT', 'Too many requests'), false)
  assert.equal(isContextOverflow(undefined, 'fetch failed'), false)
  assert.equal(isContextOverflow(undefined, undefined), false)
})

test('handover note: why, the last exchanges oldest first, failed replies and blanks left out', () => {
  const lines = [
    { who: 'me', text: 'write the case report' },
    { who: 'dan', text: 'Done, sir; it is in the window.' },
    { who: 'me', text: 'based on the story, can you do an illustration' },
    { who: 'dan', text: 'Certainly', status: 'failed' },
    { who: 'dan', text: '   ' },
  ]
  const note = handoverNote(lines, 'overflow')
  assert.ok(note.startsWith(HANDOVER_MARK))
  assert.match(note, /too long for the model/)
  assert.match(note, /User: write the case report\nDan: Done, sir; it is in the window\.\nUser: based on the story, can you do an illustration\n/)
  assert.doesNotMatch(note, /Certainly/)
  assert.match(handoverNote([], 'size'), /no recent exchanges/)
})

test('handover note: at most the last lines, each cut short', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ who: i % 2 ? 'dan' : 'me', text: `line ${i} ${'x'.repeat(2000)}` }))
  const note = handoverNote(many, 'size')
  const kept = note.split('\n').filter(l => /^(User|Dan): /.test(l))
  assert.equal(kept.length, HANDOVER_LINES)
  assert.match(kept[0], /^User: line 28 /)
  assert.ok(kept.every(l => l.length < 700))
})

test('handover notes for a new and a reopened conversation', () => {
  const fresh = handoverNote([{ who: 'me', text: 'old stuff' }], 'new')
  assert.ok(fresh.startsWith(HANDOVER_MARK))
  assert.doesNotMatch(fresh, /old stuff/)
  const back = handoverNote([{ who: 'me', text: 'draft the paper' }, { who: 'dan', text: 'Done.' }], 'reopen', { title: 'Hernia case report', artifacts: ['art-1 "Draft"'] })
  assert.match(back, /reopened an earlier conversation, "Hernia case report"/)
  assert.match(back, /User: draft the paper/)
  assert.match(back, /art-1 "Draft"/)
})
