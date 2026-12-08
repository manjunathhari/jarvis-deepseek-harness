// Unit tests for the extra brain routes merged into the live cordis.patch.yml (profile/model-routes.mjs).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { mergeRoutes, ollamaModels } from '../../profile/model-routes.mjs'

const shipped = readFileSync(new URL('../../profile/cordis.patch.yml', import.meta.url), 'utf8')

test('adds catalog routes only for keys that are set, once', () => {
  const a = mergeRoutes(shipped, { GEMINI_API_KEY: 'g', GROQ_API_KEY: '' })
  assert.deepEqual(a.changes, ['added google'])
  assert.match(a.text, /    providers:\n      google:\n        apiKeyEnv: GEMINI_API_KEY\n      anthropic:/)
  const b = mergeRoutes(a.text, { GEMINI_API_KEY: 'g' })
  assert.equal(b.text, a.text)
  assert.deepEqual(b.changes, [])
})

test('the Ollama route follows JARVIS_OLLAMA_MODELS on every start', () => {
  const a = mergeRoutes(shipped, { JARVIS_OLLAMA_MODELS: 'qwen3.5:4b, gemma4:e4b' })
  assert.match(a.text, /      ollama:\n        displayName: Ollama \(on the server\)\n        api: openai-completions\n        baseURL: http:\/\/ollama:11434\/v1/)
  assert.match(a.text, /- id: "qwen3\.5:4b"\n            contextWindow: 32768/)
  assert.match(a.text, /- id: "gemma4:e4b"/)
  const b = mergeRoutes(a.text, { JARVIS_OLLAMA_MODELS: 'qwen3.5:9b', JARVIS_OLLAMA_CONTEXT: '16384' })
  assert.doesNotMatch(b.text, /gemma4/)
  assert.match(b.text, /- id: "qwen3\.5:9b"\n            contextWindow: 16384/)
  assert.equal(b.text.match(/      ollama:/g).length, 1)
  const c = mergeRoutes(b.text, {})
  assert.equal(c.text, shipped)
  assert.deepEqual(c.changes, ['removed ollama (JARVIS_OLLAMA_MODELS is empty)'])
})

test('leaves an ollama route someone added by hand, and a file without the block', () => {
  const hand = shipped.replace('    providers:\n', '    providers:\n      ollama:\n        api: openai-completions\n')
  const a = mergeRoutes(hand, { JARVIS_OLLAMA_MODELS: 'qwen3.5:4b' })
  assert.equal(a.text, hand)
  const b = mergeRoutes('- id: something-else\n', { GEMINI_API_KEY: 'g' })
  assert.match(b.problem, /llm-pi-ai/)
  assert.equal(b.text, '- id: something-else\n')
})

test('model names are cleaned', () => {
  assert.deepEqual(ollamaModels({ JARVIS_OLLAMA_MODELS: 'a:1, a:1,, b c' }), ['a:1'])
})
