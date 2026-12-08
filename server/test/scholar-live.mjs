// The scholar helper's paper tools against the real OpenAlex and Crossref. Needs internet.
// Run with Node 24:  node server/test/scholar-live.mjs
// The APIs can change or refuse a cloud machine, so CI reports these without blocking the image.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createScholar } from '../relay/src/scholar.ts'

const scholar = createScholar({ root: mkdtempSync(join(tmpdir(), 'ars-')) })
let failed = 0

async function check(name, fn) {
  const started = Date.now()
  try {
    const note = await fn()
    console.log(`PASS ${name}${note ? `  (${note})` : ''}  [${Date.now() - started} ms]`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

await check('scholar_search finds recent papers with DOIs and abstracts', async () => {
  const r = await scholar.search('retrieval augmented generation evaluation', 5, 2023)
  assert.equal(r.ok, true, r.message)
  assert.match(r.message, /^5 works on OpenAlex/)
  assert.match(r.message, /DOI: 10\.\d{4,9}\//)
  assert.match(r.message, /Abstract: /)
  const years = [...r.message.matchAll(/^\d+\. .* \((\d{4})\)/gm)].map(m => Number(m[1]))
  assert.ok(years.length > 0 && years.every(y => y >= 2023), `years ${years}`)
  return r.message.split('\n')[2]
})

await check('scholar_lookup checks a real DOI on OpenAlex', async () => {
  const r = await scholar.lookup('10.1038/nature14539', 'openalex')
  assert.equal(r.ok, true, r.message)
  assert.match(r.message, /Deep learning \(2015\)/i)
  assert.match(r.message, /LeCun/)
})

await check('scholar_lookup checks a real DOI on Crossref', async () => {
  const r = await scholar.lookup('https://doi.org/10.1038/nature14539', 'crossref')
  assert.equal(r.ok, true, r.message)
  assert.match(r.message, /Deep learning \(2015\)/i)
  assert.match(r.message, /Venue: Nature/)
})

await check('scholar_lookup calls a made-up DOI unverified', async () => {
  const r = await scholar.lookup('10.99999/jarvis-made-up-reference-2026', 'openalex')
  assert.equal(r.ok, false)
  assert.match(r.message, /unverified/)
})

console.log(failed === 0 ? 'scholar live: all passed' : `scholar live: ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
