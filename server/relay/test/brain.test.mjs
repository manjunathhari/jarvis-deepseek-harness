// Unit tests for the brain settings (model per input, persona) and spoken model names.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BrainStore, DEFAULT_PERSONA, matchModel, parseChoices } from '../src/brain.ts'

const choices = parseChoices(undefined, 'claude-sonnet-5-5')

test('default choices are Haiku, Sonnet and Opus 5.5 with plain labels', () => {
  assert.deepEqual(choices.map(c => c.id), ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'])
  assert.equal(choices[0].label, 'Haiku 5.5 (fastest)')
  assert.deepEqual(parseChoices('mock-george, bad id!', 'mock-fast').map(c => c.id), ['mock-george', 'mock-fast'])
})

test('spoken model names find the right model', () => {
  assert.equal(matchModel('haiku', choices), 'claude-haiku-5-5')
  assert.equal(matchModel('Opus 5', choices), 'claude-opus-5-5')
  assert.equal(matchModel('switch to Sonnet 5.5', choices), 'claude-sonnet-5-5')
  assert.equal(matchModel('claude-opus-5-5', choices), 'claude-opus-5-5')
  assert.equal(matchModel('opus 4', choices), undefined)
  assert.equal(matchModel('gpt', choices), undefined)
  assert.equal(matchModel('', choices), undefined)
})

test('settings start from the default, change, and survive a restart', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'brain-')), 'jarvis-brain.json')
  const a = new BrainStore(file, choices, 'claude-sonnet-5-5')
  assert.equal(a.modelFor('voice'), 'claude-sonnet-5-5')
  assert.equal(a.get().persona, DEFAULT_PERSONA)
  assert.match(DEFAULT_PERSONA, /^You are Dan,/)
  a.update({ voiceModel: 'claude-haiku-5-5', persona: '  You are Dan, but terser.  ' })
  assert.equal(a.modelFor('voice'), 'claude-haiku-5-5')
  assert.equal(a.modelFor('text'), 'claude-sonnet-5-5')
  const b = new BrainStore(file, choices, 'claude-sonnet-5-5')
  assert.equal(b.modelFor('voice'), 'claude-haiku-5-5')
  assert.equal(b.get().persona, 'You are Dan, but terser.')
  b.update({ persona: '' })
  assert.ok(b.personaIsDefault())
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).persona, '', 'the default prompt is not copied into the file')
})

test('refuses models not on offer and overlong prompts, changing nothing', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'brain-')), 'b.json')
  const s = new BrainStore(file, choices, 'claude-sonnet-5-5')
  assert.throws(() => s.update({ voiceModel: 'gpt-9', textModel: 'claude-haiku-5-5' }), /not one of the models/)
  assert.equal(s.modelFor('text'), 'claude-sonnet-5-5')
  assert.throws(() => s.update({ persona: 'x'.repeat(8_001) }), /longer than/)
})

test('a stored model that is no longer offered falls back to the default', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'brain-')), 'b.json')
  new BrainStore(file, choices, 'claude-sonnet-5-5').update({ textModel: 'claude-opus-5-5' })
  const narrower = parseChoices('claude-haiku-5-5', 'claude-sonnet-5-5')
  assert.equal(new BrainStore(file, narrower, 'claude-sonnet-5-5').modelFor('text'), 'claude-sonnet-5-5')
})

test('a new persona starts a new conversation; model changes do not', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'brain-')), 'b.json')
  const a = new BrainStore(file, choices, 'claude-sonnet-5-5')
  assert.equal(a.sessionGeneration(), 1, 'first start with this prompt: a fresh conversation, not George\'s')
  a.update({ voiceModel: 'claude-haiku-5-5' })
  assert.equal(a.sessionGeneration(), 1)
  a.update({ persona: 'You are Dan, briefer.' })
  assert.equal(a.sessionGeneration(), 2)
  a.update({ persona: 'You are Dan, briefer.' })
  assert.equal(a.sessionGeneration(), 2, 'saving the same prompt again keeps the conversation')
  assert.equal(new BrainStore(file, choices, 'claude-sonnet-5-5').sessionGeneration(), 2, 'a restart keeps it too')
})
