// Unit tests for the brain settings (model per input, persona) and spoken model names.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BrainStore, DEFAULT_PERSONA, isClaude, matchModel, ollamaChoices, parseChoices, routeOf } from '../src/brain.ts'

const choices = parseChoices('claude-haiku-5-5,claude-sonnet-5-5,claude-opus-5-5', 'claude-sonnet-5-5')

test('Claude choices have plain labels', () => {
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

test('a choice names its route: "provider/model", or the default route when bare', () => {
  assert.deepEqual(routeOf('claude-sonnet-5-5', 'anthropic'), { provider: 'anthropic', model: 'claude-sonnet-5-5' })
  assert.deepEqual(routeOf('deepseek-official/deepseek-flash', 'anthropic'), { provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.deepEqual(routeOf('openrouter/google/gemma-4-31b-it:free', 'anthropic'), { provider: 'openrouter', model: 'google/gemma-4-31b-it:free' })
  assert.deepEqual(routeOf('ollama/qwen3.5:4b', 'anthropic'), { provider: 'ollama', model: 'qwen3.5:4b' })
  // An unknown prefix is part of the model id (e.g. mock routes in tests).
  assert.deepEqual(routeOf('acme/x', 'mock'), { provider: 'mock', model: 'acme/x' })
  assert.ok(isClaude('claude-haiku-5-5') && isClaude('anthropic/claude-opus-5-5'))
  assert.ok(!isClaude('deepseek-official/deepseek-flash') && !isClaude('mock-george'))
})

test('the default list offers only brains whose key the server has', () => {
  const none = parseChoices(undefined, 'claude-sonnet-5-5', {})
  assert.deepEqual(none.map(c => c.id), ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'])
  const ds = parseChoices('', 'claude-sonnet-5-5', { DEEPSEEK_API_KEY: 'k', GEMINI_API_KEY: ' ' })
  assert.deepEqual(ds.slice(0, 2).map(c => c.label), ['DeepSeek Flash (cheap, fast)', 'DeepSeek V4 Pro (cheap, smarter)'])
  assert.ok(!ds.some(c => c.id.startsWith('google/')), 'a blank key hides the route')
  // The default model always stays, key or not.
  assert.ok(parseChoices('', 'deepseek-official/deepseek-flash', {}).some(c => c.id === 'deepseek-official/deepseek-flash'))
})

test('Ollama models become "ollama/..." choices with a plain label', () => {
  assert.deepEqual(ollamaChoices(' qwen3.5:4b, gemma4:e4b ,bad id!'), ['ollama/qwen3.5:4b', 'ollama/gemma4:e4b'])
  assert.deepEqual(ollamaChoices(undefined), [])
  const c = parseChoices('ollama/qwen3.5:4b', 'claude-sonnet-5-5', { OLLAMA_API_KEY: 'ollama' })
  assert.equal(c[0].label, 'qwen3.5:4b (on the server, free, slow)')
})

test('spoken names find the cheap and local brains', () => {
  const all = parseChoices(
    'deepseek-official/deepseek-flash,deepseek-official/deepseek-v4-pro,google/gemini-3.8-flash,google/gemini-3.8-flash-lite,groq/openai/gpt-oss-120b,ollama/qwen3.5:4b,claude-haiku-5-5,claude-opus-5-5',
    'claude-haiku-5-5')
  assert.equal(matchModel('switch to DeepSeek Flash', all), 'deepseek-official/deepseek-flash')
  assert.equal(matchModel('deepseek v4 pro', all), 'deepseek-official/deepseek-v4-pro')
  assert.equal(matchModel('deepseek', all), undefined, 'two DeepSeeks: ask which')
  assert.equal(matchModel('gemini 3.8 flash', all), 'google/gemini-3.8-flash')
  assert.equal(matchModel('gemini 3.8 flash lite', all), 'google/gemini-3.8-flash-lite')
  assert.equal(matchModel('qwen', all), 'ollama/qwen3.5:4b')
  assert.equal(matchModel('gpt oss 120b', all), 'groq/openai/gpt-oss-120b')
  assert.equal(matchModel('haiku', all), 'claude-haiku-5-5')
  assert.equal(matchModel('opus 5', all), 'claude-opus-5-5')
})
