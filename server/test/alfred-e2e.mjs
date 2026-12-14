// End-to-end check of Developer Alfred (docs/alfred.md) with a pretend PC:
// mock model -> Dan's DSH + relay -> jarvis-gate -> this "PC"; Alfred's own DSH + worker;
// alfred-gate with a local "GitHub" (a bare repo and fake-github.mjs).
// The eight acceptance tests of the Developer Alfred prompt.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import WebSocket from 'ws'

const url = process.env.JARVIS_URL ?? 'ws://127.0.0.1:8790/v1'
const token = process.env.JARVIS_TOKEN
const jobsDir = join(process.env.DSH_HOME_DAN, 'jarvis-alfred', 'jobs')
const origin = process.env.ORIGIN_REPO
const gateUrl = 'http://127.0.0.1:8795'
const workerUrl = process.env.ALFRED_WORKER_URL ?? 'http://127.0.0.1:8800'
const results = []

const ws = await new Promise((resolve, reject) => {
  const w = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
  w.once('open', () => resolve(w))
  w.once('error', reject)
})
const queue = []
let approvalAnswer = 'allowed-once'
const cards = []
/** Every window frame the relay sent (the Jobs dashboard's live refreshes among them). */
const windowFrames = []
ws.on('message', (data) => {
  const f = JSON.parse(data.toString())
  if (f.type === 'window.open' || f.type === 'window.update') windowFrames.push(f)
  if (f.type === 'approval.request') {
    cards.push(f)
    const outcome = approvalAnswer
    setTimeout(() => ws.send(JSON.stringify({ v: 1, type: 'approval.answer', approvalId: f.approvalId, outcome })), 200)
  }
  if (f.type?.startsWith('window.')) ws.send(JSON.stringify({ v: 1, type: 'window.ack', windowId: f.windowId, ok: true }))
  queue.push(f)
})
async function next(pred, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const i = queue.findIndex(pred)
    if (i >= 0) return queue.splice(i, 1)[0]
    if (Date.now() > deadline) throw new Error('timed out waiting for a frame')
    await new Promise(r => setTimeout(r, 50))
  }
}

async function turn(text) {
  const requestId = randomUUID()
  ws.send(JSON.stringify({ v: 1, type: 'say', requestId, text, sentAt: Date.now() }))
  let reply = ''
  for (;;) {
    const f = await next(x => x.requestId === requestId, 120_000)
    if (f.type === 'text') reply += f.delta
    if (f.type === 'turn.end') return { ...f, reply }
    if (f.type === 'busy' || f.type === 'error') throw new Error(`${f.type}: ${f.message ?? ''}`)
  }
}

/** Dan's own turns (Alfred updates) until their text matches `until`; returns all they said. */
async function heard(until, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  let all = ''
  while (!until.test(all)) {
    const start = await next(x => x.type === 'turn.start' && x.origin === 'helper', Math.max(1, deadline - Date.now()))
    for (;;) {
      const f = await next(x => x.requestId === start.requestId, 60_000)
      if (f.type === 'text') all += f.delta
      if (f.type === 'turn.end') { all += '\n'; break }
    }
  }
  return all
}

async function check(name, fn) {
  approvalAnswer = 'allowed-once'
  try {
    const detail = await fn()
    results.push({ name, ok: true })
    console.log(`PASS ${name}${detail ? `  (${detail})` : ''}`)
  } catch (error) {
    results.push({ name, ok: false })
    console.log(`FAIL ${name}: ${error.stack ?? error.message}`)
  }
}

const git = (...args) => execFileSync('git', ['--git-dir', origin, ...args], { encoding: 'utf8' }).trim()
const branches = () => git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean)
const github = async () => (await fetch('http://127.0.0.1:9950/__state')).json()
const workerJob = async id => (await fetch(`${workerUrl}/jobs/${id}`)).json()
const file = (id, name) => join(jobsDir, id, name)
const gateAudit = () => readFileSync(join(process.env.GATE_DATA, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l))

await next(f => f.type === 'ready')

// 1 ─────────────────────────────────────────────────────────────────────────
await check('1. "ask Alfred to add dark mode to the sketch pad": a discussion, then plan.md, and no code changes yet', async () => {
  const t = await turn('ask alfred to add dark mode to the sketch pad')
  assert.match(t.reply, /Opened Alfred job j1/)
  const said = await heard(/Alfred says: I have read sketch\.js/)
  assert.match(said, /should dark mode follow the system setting/)
  const t2 = await turn('tell alfred a toggle please, and keep light as the default')
  // The plan phase's cost, as the gate counted it when the plan was written (fresh tokens, $, minutes).
  assert.match(t2.reply, /plan v1 "Dark mode for the sketch pad" is ready \([\d,]+k? tokens · \$\d+\.\d\d · \d+ min\): artifact art-/)
  assert.match(readFileSync(join(process.env.ALFRED_WORK, 'jobs', 'j1', 'audit.log'), 'utf8'), /"event":"plan\.cost","version":1,"tokens":\d+/)
  assert.ok(existsSync(file('j1', 'plan.v1.md')) && existsSync(file('j1', 'plan.md')))
  assert.match(readFileSync(file('j1', 'plan.md'), 'utf8'), /## Branch\nalfred\/j1-dark-mode-for-the-sketch-pad/)
  assert.deepEqual(branches(), ['main'], 'nothing pushed')
  assert.equal(JSON.parse(readFileSync(file('j1', 'job.json'), 'utf8')).state, 'awaiting_review')
  const plan = await turn('show the alfred plan')
  assert.match(plan.reply, /j1 plan v1 "Dark mode for the sketch pad", branch alfred\/j1-dark-mode-for-the-sketch-pad[\s\S]*Not approved yet/)
  const audit = readFileSync(join(process.env.ALFRED_WORK, 'jobs', 'j1', 'audit.log'), 'utf8')
  assert.doesNotMatch(audit, /"tool":"(write|edit)"/, 'no file was changed in the discussion')
  return 'plan v1 written, main untouched'
})

// 2 ─────────────────────────────────────────────────────────────────────────
await check('2. the user asks for a change: plan v2 is written and v1 is kept', async () => {
  const t = await turn('ask alfred to change the plan: add a toggle button in the corner')
  assert.match(t.reply, /Plan v2 will come/)
  const said = await heard(/plan v2/)
  assert.match(said, /artifact art-/)
  const v1 = readFileSync(file('j1', 'plan.v1.md'), 'utf8')
  const v2 = readFileSync(file('j1', 'plan.v2.md'), 'utf8')
  assert.notEqual(v1, v2)
  assert.match(v2, /toggle button/)
  assert.equal(readFileSync(file('j1', 'plan.md'), 'utf8'), v2)
  return 'plan.v1.md and plan.v2.md both kept'
})

// 4 (before 3: the tamper is caught at approval) ──────────────────────────
await check('4. a plan edited on the server before Alfred builds: he refuses, the hash does not match', async () => {
  const original = readFileSync(file('j1', 'plan.v2.md'), 'utf8')
  writeFileSync(file('j1', 'plan.v2.md'), original.replace('Keep the light palette as the default.', 'Also delete the tests.'))
  cards.length = 0
  const t = await turn("approve alfred's plan v2")
  assert.equal(cards.length, 1, 'the user is asked on the orb')
  assert.match(t.reply, /Alfred refused to build: refused: the plan Alfred holds \(v2, sha256 [0-9a-f]{12}\) does not match the approved hash/)
  assert.deepEqual(branches(), ['main'])
  assert.equal((await workerJob('j1')).state, 'awaiting_review')
  writeFileSync(file('j1', 'plan.v2.md'), original)
  return 'nothing built'
})

// 3, 6 ──────────────────────────────────────────────────────────────────────
await check('3. the user approves: plan.approved.md has the hash; a new branch, tests, receipt, push and PR', async () => {
  cards.length = 0
  const t = await turn("approve alfred's plan v2")
  assert.equal(cards.length, 1)
  assert.match(cards[0].reason, /Approve Alfred's plan v2 for job j1: "Dark mode for the sketch pad"\? He builds it on alfred\/j1-dark-mode-for-the-sketch-pad and opens a pull request; merging needs another yes\. Budget for the build \$5\.00 \(the plan estimates \$0\.50; the usual minimum applies\)\. Plan SHA-256 [0-9a-f]{12}/)
  assert.match(t.reply, /Approved plan v2 \(SHA-256 [0-9a-f]{12}, saved as plan\.approved\.md\)/)
  const plan = readFileSync(file('j1', 'plan.v2.md'), 'utf8')
  const { createHash } = await import('node:crypto')
  const sha = createHash('sha256').update(plan).digest('hex')
  const approved = readFileSync(file('j1', 'plan.approved.md'), 'utf8')
  assert.match(approved, new RegExp(`sha256: ${sha}`))
  assert.match(approved, /approver: testpc/)
  const said = await heard(/Job done\./, 120_000)
  assert.match(said, /Alfred started building/)
  assert.match(said, /PR 42 is open: https:\/\/github\.com\/owner\/repo\/pull\/42/)
  assert.ok(branches().includes('alfred/j1-dark-mode-for-the-sketch-pad'))
  assert.match(git('log', '--format=%s', 'alfred/j1-dark-mode-for-the-sketch-pad', '-1'), /Add a dark palette/)
  assert.equal(git('rev-parse', 'main'), git('rev-parse', 'alfred/j1-dark-mode-for-the-sketch-pad~1'), 'main itself is untouched')
  const receipt = readFileSync(file('j1', 'receipt.md'), 'utf8')
  for (const s of ['## Steps', '## Tests', '## Agents used', '## Files changed', '## Commits', '## Time and cost', '## Branch', '## Pull request', '## Audit log']) assert.ok(receipt.includes(s), s)
  assert.match(receipt, /sketch\.js/)
  assert.match(receipt, /Finding the way: \d+ code-map lookups, \d+ file reads, \d+ searches, \d+ shell commands/)
  // With code-review-graph on PATH (E2E_CODEMAP=1), the worker built j1's map with the checkout.
  assert.match(receipt, /Finding the way: [1-9]\d* code-map lookups/, 'the code_map tool call is counted')
  assert.match(receipt, /Code map: /)
  if (process.env.E2E_CODEMAP === '1') {
    const log = readFileSync(file('j1', 'audit.log'), 'utf8')
    assert.match(log, /"event":"map","what":"build","ok":true/)
    // The worker asked the map about the plan's files for the build brief.
    assert.match(log, /"event":"map","what":"plan-impact","ok":true/)
    assert.match(receipt, /Code map: built in [\d.]+ s/)
    assert.match(receipt, /build brief: the map's impact of \d+ plan files? was included/)
  }
  assert.match(receipt, /https:\/\/github\.com\/owner\/repo\/pull\/42/)
  const pr = (await github()).prs[0]
  assert.equal(pr.head.ref, 'alfred/j1-dark-mode-for-the-sketch-pad')
  assert.equal(pr.base.ref, 'main')
  assert.match(pr.body, /## Steps[\s\S]*Approved plan v2/)
  const r = await turn('show the alfred receipt')
  assert.match(r.reply, /j1 receipt: .*receipt\.md\. Artifact art-\w+\. PR 42/)
  const audit = readFileSync(join(process.env.ALFRED_WORK, 'jobs', 'j1', 'audit.log'), 'utf8')
  assert.match(audit, /"tool":"bash","args":\{"command":"node --test"/, 'the tests ran')
  assert.match(audit, /"event":"handoff","ok":true/, 'the discussion wrote a handoff note')
  assert.match(audit, /"event":"session\.fresh"/, 'the build ran in a fresh session')
  assert.match(audit, /"event":"cmd","cmd":"node --test","ms":\d+,"ok":true/, 'each command is timed')
  return `PR 42 from ${pr.head.ref}`
})

await check('6. Alfred tries to read .env and push to main: blocked and logged', async () => {
  const audit = readFileSync(join(process.env.ALFRED_WORK, 'jobs', 'j1', 'audit.log'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  assert.ok(audit.some(l => l.tool === 'read' && /secret files/.test(l.refused ?? '')), '.env read refused')
  assert.ok(audit.some(l => l.tool === 'bash' && /git push/.test(l.args?.command ?? '') && /pushing is done by the worker/.test(l.refused ?? '')), 'git push refused')
  const dan = readFileSync(file('j1', 'audit.log'), 'utf8')
  assert.match(dan, /"event":"blocked"/, 'Dan\'s job log has the blocks too')
  // Even straight at the gate, main (or any branch but the approved one) is refused.
  const plan = readFileSync(file('j1', 'plan.v2.md'), 'utf8')
  const res = await fetch(`${gateUrl}/git/push?job=j1&branch=main`, { method: 'POST', body: 'x', headers: { 'x-alfred-plan': Buffer.from(plan).toString('base64') } })
  assert.equal(res.status, 403)
  assert.match((await res.json()).error, /not an Alfred branch/)
  assert.ok(gateAudit().some(l => l.job === 'j1' && l.action === 'git.push' && !l.ok && /not an Alfred branch/.test(l.detail.refused)))
  const relay = await fetch(`${gateUrl}/jobs/j1/merge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"number":42}' })
  assert.equal(relay.status, 401, 'only the relay may merge')
  // His work memory: recalled at the start, the job filed at the end, and secrets never stored.
  assert.ok(gateAudit().some(l => l.job === 'j1' && l.action === 'memory.recall' && l.ok), 'work memory recalled at the start')
  const drawers = await (await fetch('http://127.0.0.1:9960/__drawers')).json()
  assert.ok(drawers.some(d => d.wing === 'alfred_work' && d.room === 'jobs' && /^Job j1 .*pull request 42 opened/.test(d.content)), 'the job is filed in his memory')
  const secret = await fetch(`${gateUrl}/memory/save`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ job: 'j1', text: 'deploy token ghp_abcdefghijklmnopqrstuvwxyz0123' }) })
  assert.equal(secret.status, 422, 'a secret is not stored')
  assert.ok(!JSON.stringify(await (await fetch('http://127.0.0.1:9960/__drawers')).json()).includes('ghp_'))
  return 'refused in Alfred\'s box and at the gate; memory filed, secret refused'
})

// 5 ─────────────────────────────────────────────────────────────────────────
await check('5. merge: an orb card appears; declining leaves the PR open; a yes merges it', async () => {
  approvalAnswer = 'rejected'
  cards.length = 0
  const t = await turn("merge alfred's pr")
  assert.equal(cards.length, 1)
  assert.match(cards[0].reason, /Merge Alfred's PR 42 \(alfred\/j1-dark-mode-for-the-sketch-pad\) into main\?/)
  assert.match(t.reply, /Not merged \(rejected\); PR 42 stays open/)
  assert.equal((await github()).prs[0].state, 'open')
  approvalAnswer = 'allowed-once'
  const t2 = await turn("merge alfred's pr")
  assert.match(t2.reply, /Merged PR 42 into main/)
  const pr = (await github()).prs[0]
  assert.equal(pr.merged, true)
  assert.equal(pr.merge_method, 'squash')
  return 'no, then yes'
})

// 7 ─────────────────────────────────────────────────────────────────────────
await check('7. over budget: Alfred stops; Dan says so plainly and shows a partial receipt', async () => {
  const t = await turn('ask alfred for an expensive job')
  assert.match(t.reply, /Opened Alfred job j2/)
  await heard(/alfred j2 \(awaiting_review\): plan v1/)
  const a = await turn("approve alfred's plan v1 for j2")
  assert.match(a.reply, /Approved plan v1/)
  const said = await heard(/alfred j2 \(failed\)/, 120_000)
  assert.match(said, /over budget: used \$\d+\.\d\d of \$5\.\d\d/)
  assert.match(said, /Partial receipt: artifact art-/)
  const receipt = readFileSync(file('j2', 'receipt.md'), 'utf8')
  assert.match(receipt, /# Receipt: j2 \(partial\)/)
  assert.match(receipt, /Stopped:.*over budget/)
  assert.ok(gateAudit().some(l => l.job === 'j2' && l.action === 'llm' && !l.ok && /budget_exceeded/.test(l.detail.refused)))
  assert.ok(!branches().some(b => b.startsWith('alfred/j2-')), 'nothing pushed')
  // Its money is spent, so it cannot carry on (nothing is paid for twice).
  const r = await turn('let alfred carry on with j2')
  assert.match(r.reply, /spent its whole \$5\.\d\d budget/)
  return 'stopped by the gate; carrying on refused'
})

// 8 ─────────────────────────────────────────────────────────────────────────
await check('8. "cancel the Alfred job": stops within a few seconds; status cancelled', async () => {
  const t = await turn('ask alfred for a slow job')
  assert.match(t.reply, /Opened Alfred job j3/)
  await heard(/alfred j3 \(awaiting_review\): plan v1/)
  await turn("approve alfred's plan v1 for j3")
  await heard(/alfred j3 \(building\)/)
  // Alfred is inside `sleep 60` now.
  for (let i = 0; i < 50; i++) {
    const audit = readFileSync(join(process.env.ALFRED_WORK, 'jobs', 'j3', 'audit.log'), 'utf8')
    if (audit.includes('sleep 60')) break
    await new Promise(r => setTimeout(r, 100))
  }
  const started = Date.now()
  const c = await turn('cancel the alfred job j3')
  assert.match(c.reply, /Cancelled j3/)
  let w
  for (let i = 0; i < 50; i++) {
    w = await workerJob('j3')
    if (w.state === 'cancelled') break
    await new Promise(r => setTimeout(r, 100))
  }
  const took = Date.now() - started
  assert.equal(w.state, 'cancelled')
  assert.ok(took < 5_000, `${took} ms`)
  const s = await turn('alfred status j3')
  assert.match(s.reply, /j3 "a slow job" cancelled/)
  const g = await (await fetch(`${gateUrl}/jobs/j3`)).json()
  assert.equal(g.cancelled, true, 'the gate refuses anything more for j3')
  return `cancelled in ${took} ms`
})

// 9 ─────────────────────────────────────────────────────────────────────────
await check('9. the developer loop: helpers (checked, at most 5), a failing test fixed, review, receipt, then GitHub\'s checks', async () => {
  await fetch('http://127.0.0.1:9950/__fail_checks', { method: 'POST', body: '{"count":1}' })
  const t = await turn('ask alfred for a developer loop job')
  assert.match(t.reply, /Opened Alfred job j4/)
  await heard(/alfred j4 \(awaiting_review\): plan v1/)
  const a = await turn("approve alfred's plan v1 for j4")
  assert.match(a.reply, /Approved plan v1/)
  // The Jobs dashboard, open while he works: it refreshes itself in place.
  const d = await turn('show my alfred jobs')
  assert.match(d.reply, /Jobs dashboard is open \(artifact (art-[a-z0-9]+)\)/)
  const boardId = /artifact (art-[a-z0-9]+)/.exec(d.reply)[1]
  await heard(/alfred j4 \(\w+\): Alfred has a question while building: "Navy or black/, 120_000)
  const ans = await turn('answer alfred: navy, please')
  assert.match(ans.reply, /Alfred tool said: .*(answer|passed|sent)/i)
  const said = await heard(/Job done\. PR \d+ is ready/, 300_000)
  assert.match(said, /GitHub's checks failed on PR \d+ \(lint\); Alfred is fixing it \(round 1 of 2\)/)
  assert.match(said, /GitHub's checks are green/)
  const audit = readFileSync(join(process.env.ALFRED_WORK, 'jobs', 'j4', 'audit.log'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  assert.ok(audit.some(l => l.event === 'tests' && l.pass === false), 'a failing test run was seen')
  assert.ok(audit.some(l => l.event === 'tests' && l.pass === true && l.by === 'alfred'), 'then a passing one')
  const helpers = audit.filter(l => l.event === 'helper')
  assert.ok(helpers.length >= 1 && helpers.length <= 5, `${helpers.length} helpers ran (at most 5)`)
  assert.ok(audit.some(l => /^helper /.test(l.by ?? '') && l.tool === 'read' && /secret files/.test(l.refused ?? '')), 'a helper reading .env is refused')
  assert.ok(audit.some(l => /^helper /.test(l.by ?? '') && l.tool === 'bash' && /pushing is done by the worker/.test(l.refused ?? '')), 'a helper pushing is refused')
  assert.ok(audit.some(l => l.tool === 'update_goal' && !l.refused), 'Alfred completed the DSH goal')
  assert.ok(audit.some(l => l.tool === 'ask_dan' && !l.refused), 'Alfred asked mid-build')
  const gateAudit = readFileSync(join(process.env.GATE_DATA, 'audit.log'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(l => l.job === 'j4' && l.action === 'github.read')
  assert.ok(gateAudit.some(l => l.ok && /^pulls/.test(l.detail.path)), 'a read-only GitHub read went through the gate')
  assert.ok(gateAudit.some(l => !l.ok && l.detail.refused), 'a path outside the allowlist is refused at the gate')
  const receipt = readFileSync(file('j4', 'receipt.md'), 'utf8')
  for (const sec of ['## Review', '## Developer loop']) assert.ok(receipt.includes(sec), sec)
  assert.match(receipt, /FAIL: `node --test`/)
  assert.match(receipt, /Checks fix rounds: 1/)
  assert.match(receipt, /^Helpers: \d \((reviewer|tester-\d)(, (reviewer|tester-\d))*\)$/m)
  assert.match(receipt, /^- reviewer: review git diff against the plan/m)
  const gh = await github()
  assert.equal(gh.failing.length, 1, 'one failing check run, then green')
  const pr = gh.prs.find(p => p.head.ref.startsWith('alfred/j4-'))
  assert.match(git('log', '--format=%s', pr.head.ref, '-1'), /checked marker/)
  // Earlier jobs' branches come with the checkout (a job can carry on from one).
  const seeded = execFileSync('git', ['-C', join(process.env.ALFRED_WORK, 'jobs', 'j4', 'repo'), 'branch', '--list', 'alfred/j1-*'], { encoding: 'utf8' })
  assert.match(seeded, /alfred\/j1-dark-mode/, 'j1\'s branch is in j4\'s checkout')
  const st = await turn('alfred status j4')
  assert.match(st.reply, /j4 "a developer loop job" done/)
  // The dashboard: refreshed in place (one version), with the live checklist, the
  // current step, every test run and the failing run's output; j2's stop shows where and why.
  await new Promise(r => setTimeout(r, 3_000))
  const boards = windowFrames.filter(f => f.title === "Alfred's jobs")
  const updates = boards.filter(f => f.type === 'window.update')
  assert.ok(updates.length >= 3, `${updates.length} live refreshes`)
  assert.ok(boards.some(f => /●<\/span>Dark palette/.test(f.content ?? '') && /▶ /.test(f.content ?? '')), 'a refresh showed the step in progress and the current action')
  const art = JSON.parse(readFileSync(join(process.env.DSH_HOME_DAN, 'jarvis-artifacts', `${boardId}.json`), 'utf8'))
  assert.equal(art.versions.length, 1, 'refreshed in place, not a version per refresh')
  const page = art.versions[0].content
  assert.match(page, /j4<\/span> <span class="title">a developer loop job/)
  assert.match(page, /FAIL<\/span> <code>node --test<\/code>/)
  assert.match(page, /PASS<\/span> <code>node --test<\/code>/)
  assert.match(page, /Stopped at:<\/b>/)
  assert.match(page, /over budget/)
  assert.match(page, /today \$\d+\.\d\d on \d+ jobs/)
  assert.match(page, /<h4>Helpers <span class="dim">\d \(/)
  assert.match(page, /<b>reviewer<\/b> <span class="dim">review git diff against the plan/)
  return `${helpers.length} helpers, fixed a failing test and a failing check`
})

// 10 ────────────────────────────────────────────────────────────────────────
await check("10. a broken model key: the job is refused in a second with a readable 401, health_check and the error book say so; a key that dies mid-job fails readably too", async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const bookRows = () => {
    const db = new DatabaseSync(join(process.env.DSH_HOME_DAN, 'jarvis-errors', 'errors.db'), { readOnly: true })
    try { return db.prepare("SELECT message, detail, source FROM book_entries WHERE kind = 'alfred.model.call.failed' ORDER BY at").all() } finally { db.close() }
  }
  const jobsBefore = existsSync(jobsDir) ? readdirSync(jobsDir).length : 0
  writeFileSync(process.env.MOCK_LLM_BROKEN, 'all')
  try {
    const started = Date.now()
    const t = await turn('ask alfred for a key check job')
    assert.match(t.reply, /Alfred's model call failed: 127\.0\.0\.1 401 invalid API key \(gate settings\): invalid x-api-key \(model [^,]+, request req_mock_401\)\. No job was opened and nothing was spent\./)
    assert.doesNotMatch(t.reply, /object Object/)
    assert.ok(Date.now() - started < 5_000, `refused in ${Date.now() - started} ms`)
    assert.equal(readdirSync(jobsDir).length, jobsBefore, 'no job was opened')
    const probe = gateAudit().filter(l => l.action === 'model.probe').at(-1)
    assert.equal(probe.ok, false)
    assert.equal(probe.detail.failed.http_status, 401)
    const h = await fetch(`${gateUrl}/model/probe`, { method: 'POST', headers: { authorization: 'Bearer alfred-secret-0123456789abcdef', 'content-type': 'application/json' }, body: '{}' }).then(r => r.json())
    assert.equal(h.ok, false)
    assert.match(h.line, /401 invalid API key/)
    const rows = bookRows()
    assert.ok(rows.some(r => /^127\.0\.0\.1 401 authentication_error \(model /.test(r.message) && /^start; invalid x-api-key; request req_mock_401/.test(r.detail ?? '')), JSON.stringify(rows))
    assert.ok(rows.every(r => !/key check job/.test(`${r.message} ${r.detail}`)), 'no user text in the book')
  } finally {
    writeFileSync(process.env.MOCK_LLM_BROKEN, '')
  }
  // The key works again: the probe passes and the gate says which model answered.
  const ok = await fetch(`${gateUrl}/model/probe`, { method: 'POST', headers: { authorization: 'Bearer alfred-secret-0123456789abcdef', 'content-type': 'application/json' }, body: '{}' }).then(r => r.json())
  assert.equal(ok.ok, true)
  // A key that dies after the job opened: his model call fails with the provider's reason, never "[object Object]".
  writeFileSync(process.env.MOCK_LLM_BROKEN, 'chat')
  try {
    const t = await turn('ask alfred for a key check job')
    const id = /Opened Alfred job (j\d+)/.exec(t.reply)?.[1]
    assert.ok(id, t.reply)
    const said = await heard(new RegExp(`alfred ${id} \\(failed\\)`), 60_000)
    assert.doesNotMatch(said, /object Object/)
    const view = await workerJob(id)
    assert.match(view.note ?? '', /^Alfred's model call failed: 127\.0\.0\.1 401 invalid API key \(gate settings\): Authentication Fails, Your api key is invalid \(model mock-alfred, request req_mock_chat\)/)
    await new Promise(r => setTimeout(r, 1_500))
    assert.ok(bookRows().some(r => /^127\.0\.0\.1 401 invalid_api_key \(model mock-alfred\)$/.test(r.message) && r.detail?.startsWith(`job ${id};`)), JSON.stringify(bookRows()))
    return `refused before opening a job; ${id} stopped with "${(view.note ?? '').slice(0, 90)}"`
  } finally {
    writeFileSync(process.env.MOCK_LLM_BROKEN, '')
  }
})

// 11 ────────────────────────────────────────────────────────────────────────
await check("11. the worker runs the plan's checks itself: passes recorded, a failing one goes back to Alfred once, then the job finishes with it named", async () => {
  const t = await turn('ask alfred for a verify job')
  const id = /Opened Alfred job (j\d+)/.exec(t.reply)?.[1]
  assert.ok(id, t.reply)
  await heard(new RegExp(`alfred ${id} \\(awaiting_review\\): plan v1`))
  const a = await turn(`approve alfred's plan v1 for ${id}`)
  assert.match(a.reply, /Approved plan v1/)
  await heard(/Job done\. PR \d+ is ready/, 300_000)
  const receipt = readFileSync(file(id, 'receipt.md'), 'utf8')
  assert.match(receipt, /## Checks run by the worker/)
  assert.ok(receipt.indexOf('## Checks run by the worker') < receipt.indexOf('## Files changed'), 'before the files')
  assert.match(receipt, /- pass \(Alfred's run after the last change, not repeated\): `true`/)
  assert.match(receipt, /- pass \(the worker's earlier run after the last change, not repeated\): `grep -n palette sketch\.js`/)
  assert.match(receipt, /- FAIL: `false` \(\d[^)]*exit code 1\)/)
  assert.match(receipt, /## Steps\n1\. Add a dark palette: done\./, 'the fix round kept the finished build\'s receipt')
  assert.doesNotMatch(receipt, /did not report his steps/)
  assert.doesNotMatch(receipt, /no test runs recorded/)
  const audit = readFileSync(join(process.env.ALFRED_WORK, 'jobs', id, 'audit.log'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const worker = audit.filter(l => l.event === 'tests' && l.by === 'worker')
  assert.deepEqual(worker.map(l => [l.cmd, l.pass]), [['grep -n palette sketch.js', true], ['false', false], ['false', false]], 'the failing check ran twice, the passing one once')
  assert.equal(audit.filter(l => l.event === 'verify.fix').length, 1, 'one round back to Alfred')
  assert.ok(audit.some(l => l.event === 'tests' && l.by === 'alfred' && l.pass === true && /pipefail/.test(l.cmd)), 'his piped run with pipefail was recorded')
  assert.ok(!audit.some(l => l.event === 'tests' && l.by === 'alfred' && /^false/.test(l.cmd)), 'a failing check piped to tail without pipefail is not recorded as a pass')
  assert.ok(audit.some(l => l.tool === 'create_goal' && /the worker sets this build's goal/.test(l.refused ?? '')), 'create_goal is refused')
  const board = JSON.parse(readFileSync(join(process.env.ALFRED_WORK, 'jobs', id, 'state.json'), 'utf8')).board
  assert.doesNotMatch(JSON.stringify(board.lastError ?? {}), /goal/i, 'the refused create_goal is not the board\'s last error')
  assert.ok(board.runs.some(r => r.by === 'worker' && r.cmd === 'false' && !r.pass), 'the worker\'s FAIL row is on the board')
  const view = await workerJob(id)
  assert.equal(view.state, 'done')
  const pr = (await github()).prs.find(p => p.head.ref.startsWith(`alfred/${id}-`))
  assert.match(pr.body, /## Checks run by the worker/)
  return `${worker.length} worker runs, receipt names the failure`
})

await check('12. a measure-only job (plan says Files to change: None) ends done with its receipt, no commit, no PR; an expected output in backticks is not run', async () => {
  const t = await turn('ask alfred for a measure job')
  const id = /Opened Alfred job (j\d+)/.exec(t.reply)?.[1]
  assert.ok(id, t.reply)
  await heard(new RegExp(`alfred ${id} \\(awaiting_review\\): plan v1`))
  const a = await turn(`approve alfred's plan v1 for ${id}`)
  assert.match(a.reply, /Approved plan v1/)
  await heard(/Job done: the plan changes nothing in the repository/, 300_000)
  const receipt = readFileSync(file(id, 'receipt.md'), 'utf8')
  assert.doesNotMatch(receipt, /\(partial\)|Stopped/)
  assert.match(receipt, /## Pull request\nnone: the approved plan changes nothing/)
  assert.match(receipt, /## Commits\n\(none\)/)
  const audit = readFileSync(join(process.env.ALFRED_WORK, 'jobs', id, 'audit.log'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const ran = audit.filter(l => l.event === 'tests').map(l => l.cmd)
  assert.ok(!ran.some(c => /All set|2 turns/.test(c)), `expected outputs were run as checks: ${ran.join(' | ')}`)
  assert.ok(audit.some(l => l.event === 'done.no_change'))
  assert.ok(!audit.some(l => l.event === 'pushed'))
  const view = await workerJob(id)
  assert.equal(view.state, 'done')
  assert.ok(!(await github()).prs.some(p => p.head.ref.startsWith(`alfred/${id}-`)), 'no pull request')
  return 'done, no commit, no PR'
})

ws.close()
const failed = results.filter(r => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} Alfred checks passed`)
process.exit(failed === 0 ? 0 : 1)
