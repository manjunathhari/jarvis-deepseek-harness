// Unit tests for Dan's Archify tools (docs/archify.md): candidate checks, finalize results, what is shown.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ArtifactStore, MAX_FILE_ARTIFACT_CHARS, candidateFor, refuse, showArtifact } from '../src/artifacts.ts'
import { ARCHIFY_RULES, ARCHIFY_TYPES, MAX_SHOWN_CHARS, archifyEnv, failureText, findArchify, guideText, parseReceipt, prepareCandidate, registerArchifyTools, slug } from '../src/archify.ts'

const tmp = () => mkdtempSync(join(tmpdir(), 'dan-archify-'))

function fakeSkill() {
  const d = tmp()
  mkdirSync(join(d, 'bin')); mkdirSync(join(d, 'examples')); mkdirSync(join(d, 'schemas'))
  writeFileSync(join(d, 'bin', 'archify.mjs'), '')
  writeFileSync(join(d, 'examples', 'web-app.architecture.json'), '{"example":true}')
  writeFileSync(join(d, 'schemas', 'architecture.schema.json'), '{"schema":true}')
  writeFileSync(join(d, 'schemas', 'common.schema.json'), '{"common":true}')
  return d
}

test('the skill is found only where it is really installed', () => {
  const d = fakeSkill()
  assert.equal(findArchify(tmp(), { ARCHIFY_SKILL_DIR: d }), d)
  assert.equal(findArchify(tmp(), {}), undefined)
  assert.equal(findArchify(tmp(), { ARCHIFY_SKILL_DIR: tmp() }), undefined)
})

test('the guide gives the example and the schema for a type', () => {
  const d = fakeSkill()
  const g = guideText(d, 'architecture')
  assert.match(g, /"example":true/)
  assert.match(g, /"schema":true/)
  assert.match(g, /"mode": "auto"/)
  assert.match(guideText(d, 'architecture', 'common'), /"common":true/)
  assert.equal(ARCHIFY_TYPES.length, 10)
  assert.match(ARCHIFY_RULES, /archify_guide/)
  assert.match(ARCHIFY_RULES, /archify_draw/)
  assert.doesNotMatch(ARCHIFY_RULES, /\bbash\b|\bskill tool\b|finalize/)
})

test('a diagram is checked and pointed into its own .archify folder', () => {
  const ok = prepareCandidate('architecture', 'Voice path', '{"components":[],"meta":{"output":"../../etc/x.html"}}', '.archify/architecture-voice-1', 'voice')
  assert.equal(ok.candidate.diagram_type, 'architecture')
  assert.equal(ok.candidate.schema_version, 1)
  assert.equal(ok.candidate.meta.output, '.archify/architecture-voice-1/voice.html')
  assert.equal(ok.candidate.meta.title, 'Voice path')
  assert.equal(ok.quality, 'showcase')
  assert.equal(prepareCandidate('erd', 't', { meta: { quality_profile: 'standard' } }, 'd', 'n').quality, 'standard')
  assert.match(prepareCandidate('architecture', 't', '{nope', 'd', 'n').error, /not valid JSON/)
  assert.match(prepareCandidate('architecture', 't', '[1]', 'd', 'n').error, /one JSON object/)
  assert.match(prepareCandidate('architecture', 't', '{"diagram_type":"erd"}', 'd', 'n').error, /but type is/)
  assert.match(prepareCandidate('architecture', 't', 'x'.repeat(60_001), 'd', 'n').error, /more than/)
  assert.equal(slug('Dan\'s Voice: PC -> Server!'), 'dan-s-voice-pc-server')
})

test('a failed finalize gives Dan the errors to fix', () => {
  const stdout = 'noise\n{"ok":false,"status":"fail","failedStage":"validate","diagnostics":[{"code":"schema/required","severity":"error","message":"components[0].label is required","supportedFixes":["add a label"]}]}'
  const r = parseReceipt(stdout)
  assert.equal(r.failedStage, 'validate')
  const t = failureText(r, stdout)
  assert.match(t, /did not pass \(fail at validate\)\. Nothing was shown/)
  assert.match(t, /schema\/required: components\[0\]\.label is required \(fix: add a label\)/)
  assert.match(failureText(undefined, 'Error: boom'), /did not run properly: Error: boom/)
})

test('Archify runs without Dan\'s keys', () => {
  const env = archifyEnv({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'sk', JARVIS_PC_TOKENS: 't', ARCHIFY_CHROME: '/c' })
  assert.deepEqual(Object.keys(env).sort(), ['ARCHIFY_CHROME', 'ARCHIFY_UPDATE_CHECK_DISABLED', 'HOME', 'PATH'])
})

function harness(runResult, device = async () => ({ ok: true })) {
  const ws = tmp()
  const store = new ArtifactStore(tmp())
  const tools = {}
  const frames = []
  const ctx = { tools: { register: d => { tools[d.name] = d } }, logger: { info() {}, warn() {} } }
  const bridge = { openWindows: () => [], command: async f => { const r = await device(f); if (r.ok) frames.push(f); return r } }
  const calls = []
  const run = async (args, cwd) => {
    calls.push({ args, cwd })
    const out = args[4]
    const r = runResult(args)
    if (r.page) writeFileSync(join(cwd, out), r.page)
    return { code: r.code, stdout: r.stdout, stderr: '' }
  }
  registerArchifyTools(ctx, { store, show: r => showArtifact(bridge, store, r), refuse: c => refuse(c, 1_600_000) }, ws, fakeSkill(), run)
  return { ws, store, tools, frames, calls }
}

const PASS = page => () => ({ code: 0, page, stdout: '{"ok":true,"status":"pass"}' })

test('a passing diagram opens as an artifact, and a revision is its next version', async () => {
  const h = harness(PASS('<html>' + 'x'.repeat(400_000) + '</html>'))
  assert.deepEqual(Object.keys(h.tools).sort(), ['archify_draw', 'archify_guide'])
  const r1 = await h.tools.archify_draw.execute({ type: 'architecture', title: 'Voice path', diagram: '{"components":[{"id":"a"}]}' })
  assert.equal(r1.ok, true, r1.message)
  assert.equal(r1.version, 1)
  assert.match(r1.message, /all checks passed/)
  const [args] = h.calls
  assert.equal(args.cwd, h.ws)
  assert.deepEqual(args.args.slice(1, 4), ['finalize', 'architecture', args.args[3]])
  assert.match(args.args[3], /^\.archify\/architecture-voice-path-\d{8}-\d{6}\/candidate\.json$/)
  assert.equal(h.frames[0].kind, 'artifact')
  assert.ok(h.frames[0].content.length > 400_000)
  const rec = h.store.get(r1.artifactId)
  assert.match(candidateFor(h.ws, rec.source), /"components"/)
  const r2 = await h.tools.archify_draw.execute({ type: 'architecture', title: 'Voice path', diagram: '{"components":[{"id":"a"},{"id":"b"}]}', artifactId: r1.artifactId })
  assert.equal(r2.ok, true, r2.message)
  assert.equal(r2.artifactId, r1.artifactId)
  assert.equal(r2.version, 2)
  assert.match(candidateFor(h.ws, h.store.get(r1.artifactId).source), /"b"/)
})

test('a failing diagram shows nothing', async () => {
  const h = harness(() => ({ code: 1, stdout: '{"ok":false,"status":"fail","failedStage":"check","diagnostics":[{"code":"route/overlap","message":"two arrows overlap"}]}' }))
  const r = await h.tools.archify_draw.execute({ type: 'architecture', title: 'Bad', diagram: '{}' })
  assert.equal(r.ok, false)
  assert.match(r.message, /Nothing was shown[\s\S]*route\/overlap: two arrows overlap/)
  assert.equal(h.frames.length, 0)
  assert.equal(h.store.list().length, 0)
  const bad = await h.tools.archify_draw.execute({ type: 'architecture', title: 'Bad', diagram: '{', artifactId: 'art-nothere' })
  assert.match(bad.message, /No artifact/)
})

test('the result names the saved page and its size; v2 and v3 keep working', async () => {
  const page = '<html>' + 'x'.repeat(930_000) + '</html>'
  const h = harness(PASS(page))
  const r1 = await h.tools.archify_draw.execute({ type: 'architecture', title: 'Voice path', diagram: '{"components":[{"id":"a"}]}' })
  assert.equal(r1.ok, true, r1.message)
  assert.match(r1.file, /^\.archify\/architecture-voice-path-\d{8}-\d{6}\/voice-path\.html$/)
  assert.equal(readFileSync(join(h.ws, r1.file), 'utf8'), page)
  assert.equal(r1.sizeKB, Math.ceil(page.length / 1024))
  assert.ok(r1.message.includes(`${r1.file} (${r1.sizeKB} KB)`))
  for (const v of [2, 3]) {
    const r = await h.tools.archify_draw.execute({ type: 'architecture', title: 'Voice path', diagram: `{"components":[{"id":"v${v}"}]}`, artifactId: r1.artifactId })
    assert.equal(r.version, v, r.message)
    assert.match(candidateFor(h.ws, h.store.get(r1.artifactId).source), new RegExp(`"v${v}"`))
  }
  assert.equal(h.store.get(r1.artifactId).versions.length, 3)
})

test('a page too big for the panel says how big, keeps the file and makes no version', async () => {
  assert.equal(MAX_SHOWN_CHARS, MAX_FILE_ARTIFACT_CHARS)
  const h = harness(PASS('<html>' + 'x'.repeat(1_700_000) + '</html>'))
  const r = await h.tools.archify_draw.execute({ type: 'architecture', title: 'Huge', diagram: '{}' })
  assert.equal(r.ok, false)
  assert.match(r.message, /^Too big to show: 1661 KB \(limit 1600 KB\)\. Nothing was shown and no version was made\. The page is kept at \.archify\/.+\/huge\.html/)
  assert.ok(readFileSync(join(h.ws, r.file)).length > 1_700_000)
  assert.equal(h.store.list().length, 0)
  assert.equal(h.frames.length, 0)
})

test('an old Dan app that shows only 300 KB is named plainly, with the saved page', async () => {
  const h = harness(PASS('<html>' + 'x'.repeat(400_000) + '</html>'), async () => ({ ok: false, error: 'an artifact can be at most 300000 characters' }))
  const r = await h.tools.archify_draw.execute({ type: 'architecture', title: 'Voice path', diagram: '{}' })
  assert.equal(r.ok, false)
  assert.match(r.message, /Dan app on that device is too old: it shows pages up to 300 KB and this one is 391 KB\. Install the latest Dan app/)
  assert.ok(r.message.includes(r.file))
})

test('a failed check still says where the page is, when one was written', async () => {
  const h = harness(() => ({ code: 1, page: '<html>half</html>', stdout: '{"ok":false,"status":"fail","failedStage":"browser-check"}' }))
  const r = await h.tools.archify_draw.execute({ type: 'architecture', title: 'Half', diagram: '{}' })
  assert.equal(r.ok, false)
  assert.match(r.message, /Nothing was shown\.[\s\S]*The page is kept at \.archify\/.+\/half\.html \(1 KB\)/)
  assert.equal(h.store.list().length, 0)
})
