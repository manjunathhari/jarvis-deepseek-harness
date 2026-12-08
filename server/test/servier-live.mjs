// Dan's Servier Medical Art tools against the real Wikimedia Commons. Needs internet.
// Run with Node 24:  node server/test/servier-live.mjs
// Commons can change or refuse a cloud machine, so CI reports these without blocking the image.
import assert from 'node:assert/strict'
import { createServier, PAGE_BUDGET, reusable } from '../relay/src/servier.ts'

const servier = createServier()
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

const picks = []
// Previews on the first two only, with a pause between searches: Commons' file servers rate
// limit a shared CI address, and Dan himself makes one search at a time.
for (const [k, words] of ['heart', 'neuron', 'kidney', 'lymphocyte', 'syringe'].entries()) {
  const previews = k < 2
  if (k > 0) await new Promise(resolve => setTimeout(resolve, 1500))
  await check(`servier_search("${words}") finds Servier drawings with reusable licences${previews ? ' and previews' : ''}`, async () => {
    const r = await servier.search(words, 12, previews)
    assert.equal(r.ok, true, r.message)
    const results = r.data.results
    assert.ok(results.length >= 1, r.message)
    assert.ok(results.every(x => /^File:.+\.(png|jpe?g)$/i.test(x.id) && reusable(x.licence)), JSON.stringify(results.slice(0, 3)))
    if (previews) assert.ok(r.shots.length >= 1, r.message)
    if (picks.length < 4) picks.push(results[0].id)
    return `${results.length} hits; first ${results[0].id} (${results[0].licence}); licences: ${[...new Set(results.map(x => x.licence))].join(', ')}`
  })
}

await check('servier_show builds one page with the chosen drawings embedded and credited', async () => {
  assert.ok(picks.length >= 2, 'not enough picks from the searches')
  const r = await servier.page(picks, 'Live check')
  assert.equal(r.ok, true, r.message)
  assert.equal(r.images.length, picks.length, r.skipped.join('; '))
  assert.ok(r.html.length < PAGE_BUDGET + 20_000, `page is ${r.html.length} chars`)
  assert.equal((r.html.match(/Image provided by/g) ?? []).length, picks.length)
  assert.doesNotMatch(r.html, /<img[^>]+src="https?:/)
  return `${picks.length} drawings, page ${Math.round(r.html.length / 1000)} k chars`
})

console.log(failed === 0 ? 'All Servier live checks passed.' : `${failed} Servier live check(s) failed.`)
process.exit(failed === 0 ? 0 : 1)
