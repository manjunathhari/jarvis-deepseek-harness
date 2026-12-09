// Unit tests for PubMed Ai evidence runs (docs/evidence.md): the link client, following a run in
// the background, the update lines Dan gets, and the answer as Markdown. No network: a fake fetch.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Evidence, EvidenceClient, answerMarkdown, statusText } from '../src/evidence.ts'

const TOKEN = 't'.repeat(40)
const KEY = 'AIzaSyFakeKeyForTests_0000'
const RID = '0f4c2d9e-1111-4222-8333-944455556666'

function summary(extra = {}) {
  return { run_id: RID, status: 'running', status_word: 'Running', finished: false, error_kind: null, step: 'Researcher: searching PubMed', steps: 3, searches: 2, selected: 0, has_answer: false, outcome: null, page: `/runs/${RID}`, ...extra }
}

function fakeFetch(routes) {
  const sent = []
  const impl = async (url, init) => {
    sent.push({ url, init })
    const path = new URL(url).pathname
    const route = routes[`${init.method} ${path}`]
    if (!route) return new Response(JSON.stringify({ error: 'not_found', message: 'not found' }), { status: 404 })
    const r = typeof route === 'function' ? route(init) : route
    const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body)
    return new Response(body, { status: r.status ?? 200 })
  }
  return { impl, sent }
}

const config = { url: 'http://danlink:8100/', token: TOKEN, geminiKey: KEY }

test('ask sends the token and the key, and returns the run', async () => {
  const f = fakeFetch({ 'POST /dan/v1/runs': { status: 202, body: { run_id: RID, status: 'queued', page: `/runs/${RID}` } } })
  const c = new EvidenceClient(config, f.impl)
  assert.deepEqual(await c.ask('Is mesh better than suture?'), { runId: RID, page: `/runs/${RID}` })
  const { url, init } = f.sent[0]
  assert.equal(url, 'http://danlink:8100/dan/v1/runs')
  assert.equal(init.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(init.headers['x-gemini-key'], KEY)
  assert.deepEqual(JSON.parse(init.body), { question: 'Is mesh better than suture?' })
})

test('status calls never carry the Gemini key', async () => {
  const f = fakeFetch({ [`GET /dan/v1/runs/${RID}`]: { body: summary() } })
  await new EvidenceClient(config, f.impl).status(RID)
  assert.equal(f.sent[0].init.headers['x-gemini-key'], undefined)
})

test('no token or no key: nothing is sent', async () => {
  for (const bad of [{ ...config, token: 'short' }, { ...config, geminiKey: 'bad key!' }]) {
    const f = fakeFetch({})
    const c = new EvidenceClient(bad, f.impl)
    assert.ok(c.problem)
    await assert.rejects(c.ask('q'), e => e.kind === 'setup')
    assert.equal(f.sent.length, 0)
  }
})

test('a refusal from PubMed Ai comes back in its own words', async () => {
  const blocked = 'PubMed Ai found details that could identify a patient. Please remove them and resend your question.'
  const f = fakeFetch({ 'POST /dan/v1/runs': { status: 400, body: { error: 'blocked', message: blocked, found: [{ label: 'a name', count: 1 }] } } })
  const ev = new Evidence({ client: new EvidenceClient(config, f.impl), notify: () => {} })
  const r = await ev.ask('Mr Kumar: mesh or suture?', 'pc')
  assert.equal(r.ok, false)
  assert.match(r.message, /could identify a patient/)
  assert.equal(ev.runs.length, 0)
})

test('an active run is named so Dan can follow it', async () => {
  const f = fakeFetch({ 'POST /dan/v1/runs': { status: 409, body: { error: 'active', message: 'A question is already running.', page: `/runs/${RID}` } } })
  const ev = new Evidence({ client: new EvidenceClient(config, f.impl), notify: () => {} })
  const r = await ev.ask('q', 'pc')
  assert.equal(r.ok, false)
  assert.match(r.message, new RegExp(RID))
})

test('PubMed Ai down: a plain message, no throw', async () => {
  const ev = new Evidence({ client: new EvidenceClient(config, async () => { throw new TypeError('fetch failed') }), notify: () => {} })
  const r = await ev.ask('q', 'pc')
  assert.equal(r.ok, false)
  assert.match(r.message, /not answering/)
})

test('a run is followed until it finishes, then Dan is told once, on the device that asked', async () => {
  let state = summary()
  const f = fakeFetch({
    'POST /dan/v1/runs': { status: 202, body: { run_id: RID, page: `/runs/${RID}` } },
    [`GET /dan/v1/runs/${RID}`]: () => ({ body: state }),
  })
  const told = []
  const ev = new Evidence({ client: new EvidenceClient(config, f.impl), notify: (line, owner) => told.push({ line, owner }), pollMs: 1e9 })
  const r = await ev.ask('Robotic vs laparoscopic ventral hernia repair?', 'phone')
  assert.equal(r.ok, true)
  await ev.poll()
  assert.equal(told.length, 0)
  state = summary({ status: 'done', status_word: 'Done', finished: true, has_answer: true, selected: 8 })
  await ev.poll()
  await ev.poll()
  assert.equal(told.length, 1)
  assert.equal(told[0].owner, 'phone')
  assert.match(told[0].line, /finished: Done, answer ready from 8 selected studies/)
  assert.match(told[0].line, /evidence_show/)
})

test('a failed run says why', async () => {
  const f = fakeFetch({
    'POST /dan/v1/runs': { status: 202, body: { run_id: RID, page: '' } },
    [`GET /dan/v1/runs/${RID}`]: { body: summary({ status: 'failed', status_word: 'Failed', finished: true, outcome: 'The free Gemini limit stayed busy, so the run could not finish.' }) },
  })
  const told = []
  const ev = new Evidence({ client: new EvidenceClient(config, f.impl), notify: line => told.push(line), pollMs: 1e9 })
  await ev.ask('q', 'pc')
  await ev.poll()
  assert.match(told[0], /no answer: The free Gemini limit stayed busy/)
})

test('a run that never finishes is given up after the wait, with one line', async () => {
  let now = 0
  const f = fakeFetch({
    'POST /dan/v1/runs': { status: 202, body: { run_id: RID, page: '' } },
    [`GET /dan/v1/runs/${RID}`]: { body: summary() },
  })
  const told = []
  const ev = new Evidence({ client: new EvidenceClient(config, f.impl), notify: line => told.push(line), now: () => now, pollMs: 1e9, maxWaitMs: 60_000 })
  await ev.ask('q', 'pc')
  now = 61_000
  await ev.poll()
  await ev.poll()
  assert.equal(told.length, 1)
  assert.match(told[0], /stopped watching/)
})

test('show turns the answer into Markdown with the PubMed Ai link', async () => {
  const text = [
    'Is robotic better than laparoscopic ventral hernia repair?', '',
    'No clear benefit; longer operations.', '',
    'Bottom line (Low certainty)', 'Robotic repair took longer [1] <b>.', '',
    'Hernia recurrence (Very low)', '4% vs 13% at 2 years [1].', '',
    'References', '1. Dhanani NH et al. Ann Surg 2023. PMID 37203558', '',
    'PubMed Ai · decision support from abstracts; the clinician decides.',
  ].join('\n')
  const f = fakeFetch({ [`GET /dan/v1/runs/${RID}/text`]: { body: text } })
  const ev = new Evidence({ client: new EvidenceClient(config, f.impl), notify: () => {}, webUrl: 'https://pubmedai.example.org/' })
  const r = await ev.show(RID)
  assert.equal(r.ok, true)
  assert.equal(r.link, `https://pubmedai.example.org/runs/${RID}`)
  assert.match(r.title, /^Evidence: Is robotic better/)
  const md = r.markdown
  assert.match(md, /^# Is robotic better/)
  assert.match(md, /^## Bottom line \(Low certainty\)$/m)
  assert.match(md, /^## Hernia recurrence \(Very low\)$/m)
  assert.match(md, /^## References$/m)
  assert.match(md, /&lt;b&gt;/)
  assert.doesNotMatch(md, /<b>/)
  assert.ok(md.endsWith(`https://pubmedai.example.org/runs/${RID}`))
})

test('show of an unknown or unfinished run says so', async () => {
  const ev = new Evidence({ client: new EvidenceClient(config, fakeFetch({}).impl), notify: () => {} })
  assert.equal((await ev.show()).ok, false)
  const r = await ev.show(RID)
  assert.equal(r.ok, false)
  assert.match(r.message, /not found/)
})

test('status text while running and when done', () => {
  assert.match(statusText(summary(), 'q'), /Running\. 2 searches so far, 0 studies selected\. Latest step: Researcher: searching PubMed/)
  assert.match(statusText(summary({ finished: true, status_word: 'Done', has_answer: true }), 'q'), /answer is ready/)
})

test('answerMarkdown without a link adds none', () => {
  assert.ok(!answerMarkdown('Q\n\nx').includes('PDF'))
})

test('evidence tools return only what their output schema allows', async () => {
  const { registerEvidenceTools } = await import('../src/evidence.ts')
  const tools = {}
  const ctx = { tools: { register: t => { tools[t.name] = t } } }
  const { impl } = fakeFetch({ 'POST /dan/v1/runs': { status: 202, body: { run_id: RID, status: 'queued', page: `/runs/${RID}` } } })
  const evidence = new Evidence({ client: new EvidenceClient(config, impl), notify: () => {}, pollMs: 60_000 })
  registerEvidenceTools(ctx, { evidence, isDan: () => true, asker: () => 'pc', showMarkdown: async () => undefined })
  const t = tools.evidence_ask
  const allowed = Object.keys(t.output.schema.properties)
  const r = await t.execute({ question: 'Robotic vs laparoscopic ventral hernia repair?' }, { agent: {} })
  assert.equal(r.ok, true)
  assert.match(r.message, new RegExp(RID))
  assert.deepEqual(Object.keys(r).filter(k => !allowed.includes(k)), [])

})

test('the PDF: fetched through the link, checked, saved under PubMed Ai with a plain name', async () => {
  const { registerEvidenceTools, pdfPath } = await import('../src/evidence.ts')
  const pdf = Buffer.from('%PDF-1.7 fake')
  const routes = {
    'POST /dan/v1/runs': { status: 202, body: { run_id: RID, status: 'queued', page: `/runs/${RID}` } },
  }
  const { impl, sent } = fakeFetch(routes)
  const withPdf = async (url, init) => new URL(url).pathname === `/dan/v1/runs/${RID}/pdf` ? new Response(pdf, { status: 200 }) : impl(url, init)
  const evidence = new Evidence({ client: new EvidenceClient(config, withPdf), notify: () => {}, pollMs: 60_000, now: () => Date.UTC(2026, 11, 9, 6) })
  await evidence.ask('Use the evidence tool: is robotic better than laparoscopic ventral hernia repair?', 'pc')
  const tools = {}
  const saved = []
  registerEvidenceTools({ tools: { register: t => { tools[t.name] = t } } }, {
    evidence, isDan: () => true, asker: () => 'pc', showMarkdown: async () => undefined,
    saveFile: async (target, path, bytes) => { saved.push({ target, path, bytes }); return { ok: true, message: `Saved ${path}.` } },
  })
  const r = await tools.evidence_save_pdf.execute({}, { agent: {} })
  assert.deepEqual(r, { ok: true, message: 'Saved PubMed Ai/2026-12-09 is robotic better than laparoscopic ventral hernia repair.pdf.' })
  assert.equal(saved[0].target, 'pc')
  assert.deepEqual(Buffer.from(saved[0].bytes), pdf)
  assert.equal(sent.length, 1) // the ask; the PDF went through the same link (no key sent on GETs)
  // Not a PDF: refused, nothing saved.
  const bad = new Evidence({ client: new EvidenceClient(config, async () => new Response('<html>', { status: 200 })), notify: () => {} })
  assert.match((await bad.pdf(RID)).message, /did not send a PDF/)
  // Names stay safe on Windows and Android.
  assert.equal(pdfPath('a/b:c*?"<>| d.', new Date(Date.UTC(2026, 0, 2))), 'PubMed Ai/2026-01-02 a b c d.pdf')
  assert.equal(pdfPath('   ', new Date(Date.UTC(2026, 0, 2))), 'PubMed Ai/2026-01-02 evidence.pdf')
})
