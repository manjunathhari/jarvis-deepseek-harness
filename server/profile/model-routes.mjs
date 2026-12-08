#!/usr/bin/env node
// Extra brain routes for Dan (docs/brain-models.md), run by entrypoint.sh on every start.
//
// The live profile's cordis.patch.yml is copied only on the first start (the admin
// screen writes to it afterwards), so new provider routes are merged into it here:
//   - google, openrouter, groq: pi-ai catalog routes, added once when their key is set.
//   - ollama: a hand-declared route to the Ollama server on the VPS, rewritten on every
//     start from JARVIS_OLLAMA_MODELS (between marker comments), or removed when empty.
// DeepSeek needs nothing here: dsh-base already mounts DSH's own deepseek-official route.
//
//   node model-routes.mjs merge <cordis.patch.yml>   add/refresh the routes, print what changed
//   node model-routes.mjs pull                       ask Ollama to download any missing model

import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'

export const CATALOG_ROUTES = { google: 'GEMINI_API_KEY', openrouter: 'OPENROUTER_API_KEY', groq: 'GROQ_API_KEY' }
const START = '      # jarvis:ollama-start (written by model-routes.mjs on each start; edit JARVIS_OLLAMA_MODELS instead)'
const END = '      # jarvis:ollama-end'

/** Model names from JARVIS_OLLAMA_MODELS ("qwen3.5:4b, gemma4:e4b"), cleaned. */
export function ollamaModels(env) {
  return [...new Set((env.JARVIS_OLLAMA_MODELS ?? '').split(',').map(s => s.trim()).filter(s => /^[A-Za-z0-9._:/-]{1,80}$/.test(s)))]
}

export function ollamaUrl(env) {
  return (env.JARVIS_OLLAMA_URL ?? '').trim() || 'http://ollama:11434'
}

function ollamaBlock(env) {
  const models = ollamaModels(env)
  if (models.length === 0) return ''
  const ctx = Number.parseInt(env.JARVIS_OLLAMA_CONTEXT ?? '', 10) || 32768
  return [
    START,
    '      ollama:',
    '        displayName: Ollama (on the server)',
    '        api: openai-completions',
    `        baseURL: ${ollamaUrl(env)}/v1`,
    '        apiKeyEnv: OLLAMA_API_KEY',
    // Local models are slow on a CPU: give a long reply time before the stream counts as stalled.
    '        streamIdleTimeoutMs: 900000',
    '        compat:',
    '          supportsStore: false',
    '          supportsDeveloperRole: false',
    '          supportsStrictMode: false',
    '          maxTokensField: max_tokens',
    '        models:',
    ...models.flatMap(id => [
      `          - id: ${JSON.stringify(id)}`,
      `            contextWindow: ${ctx}`,
      '            maxTokens: 4096',
      '            reasoningEfforts: false',
    ]),
    END,
    '',
  ].join('\n')
}

/**
 * Merge the routes into a cordis.patch.yml text. Returns the new text and what changed;
 * `text` is unchanged (and `problem` says why) when the llm-pi-ai providers block is missing.
 */
export function mergeRoutes(text, env) {
  const changes = []
  // Drop the Ollama block this script wrote last time; it is rebuilt below.
  const startAt = text.indexOf(START)
  const endAt = text.indexOf(END)
  let next = text
  let hadOllama = false
  if (startAt >= 0 && endAt > startAt) {
    next = text.slice(0, startAt) + text.slice(endAt + END.length).replace(/^\n/, '')
    hadOllama = true
  }
  const head = /^- id: llm-pi-ai\n  config:\n    providers:\n/m.exec(next)
  if (head === null) return { text, changes, problem: 'no "- id: llm-pi-ai / config / providers" block in cordis.patch.yml' }
  const at = head.index + head[0].length
  let insert = ''
  for (const [route, key] of Object.entries(CATALOG_ROUTES)) {
    if ((env[key] ?? '').trim() === '') continue
    if (new RegExp(`^      ${route}:`, 'm').test(next)) continue
    insert += `      ${route}:\n        apiKeyEnv: ${key}\n`
    changes.push(`added ${route}`)
  }
  const block = ollamaBlock(env)
  if (block !== '' && /^      ollama:/m.test(next)) {
    changes.push('ollama left as is (an ollama route not written by this script is already there)')
  } else if (block !== '') {
    insert += block
    changes.push(`ollama: ${ollamaModels(env).join(', ')}`)
  } else if (hadOllama) {
    changes.push('removed ollama (JARVIS_OLLAMA_MODELS is empty)')
  }
  next = next.slice(0, at) + insert + next.slice(at)
  return { text: next, changes: next === text ? [] : changes }
}

async function pull(env) {
  const base = ollamaUrl(env)
  const models = ollamaModels(env)
  if (models.length === 0) return
  let have = new Set()
  try {
    const r = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(10_000) })
    have = new Set(((await r.json()).models ?? []).flatMap(m => [m.name, m.model]))
  } catch (err) {
    console.log(`brains: ollama not reachable at ${base} (${err instanceof Error ? err.message : err})`)
    return
  }
  for (const m of models) {
    const tagged = m.includes(':') ? m : `${m}:latest`
    if (have.has(m) || have.has(tagged)) { console.log(`brains: ollama has ${m}`); continue }
    console.log(`brains: ollama is downloading ${m}...`)
    try {
      const r = await fetch(`${base}/api/pull`, { method: 'POST', body: JSON.stringify({ model: m, stream: false }), signal: AbortSignal.timeout(3_600_000) })
      const body = await r.json().catch(() => ({}))
      console.log(`brains: ollama ${m}: ${r.ok ? (body.status ?? 'done') : `failed (${body.error ?? r.status})`}`)
    } catch (err) {
      console.log(`brains: ollama ${m}: failed (${err instanceof Error ? err.message : err})`)
    }
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const [cmd, file] = process.argv.slice(2)
  if (cmd === 'merge' && file) {
    const old = readFileSync(file, 'utf8')
    const { text, changes, problem } = mergeRoutes(old, process.env)
    if (problem) console.log(`brains: ${problem}; extra routes not added`)
    if (text !== old) {
      copyFileSync(file, `${file}.before-brains`)
      writeFileSync(file, text)
    }
    console.log(`brains: ${changes.length > 0 ? changes.join('; ') : 'routes unchanged'}`)
  } else if (cmd === 'pull') {
    await pull(process.env)
  } else {
    console.error('usage: model-routes.mjs merge <cordis.patch.yml> | pull')
    process.exit(2)
  }
}
