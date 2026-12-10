// End-to-end check of Jeeves, Dan's daily idea scout (docs/jeeves.md), run after alfred-e2e.mjs
// on the same servers: mock model -> Dan's DSH + relay -> jarvis-gate -> this "PC"; Alfred's
// worker answers Jeeves's read-only source check; a pretend SearXNG serves a "trending plugin"
// whose blurb carries a prompt injection. The acceptance tests of the Jeeves spec.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import WebSocket from 'ws'

const url = process.env.JARVIS_URL ?? 'ws://127.0.0.1:8790/v1'
const token = process.env.JARVIS_TOKEN
const home = process.env.DSH_HOME_DAN
const dir = join(home, 'jarvis-jeeves')
const jobsDir = join(home, 'jarvis-alfred', 'jobs')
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
ws.on('message', (data) => {
  const f = JSON.parse(data.toString())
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
    const f = await next(x => x.requestId === requestId, 180_000)
    if (f.type === 'text') reply += f.delta
    if (f.type === 'turn.end') return { ...f, reply }
    if (f.type === 'error') throw new Error(`${f.type}: ${f.message ?? ''}`)
    if (f.type === 'busy') { await new Promise(r => setTimeout(r, 1_000)); return turn(text) }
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

const audit = () => existsSync(join(dir, 'audit.log')) ? readFileSync(join(dir, 'audit.log'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
const briefs = () => existsSync(join(dir, 'briefs')) ? readdirSync(join(dir, 'briefs')).filter(f => f.endsWith('.md')).sort() : []
const backlog = () => JSON.parse(readFileSync(join(dir, 'backlog.json'), 'utf8')).entries
const idea = id => backlog().find(e => e.id === id)
async function waitFor(what, fn, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 500))
  }
}
/** Waits for the run's "brief" audit line (written once the brief is saved) after `since`. */
const briefDone = since => waitFor('the brief', () => audit().find(l => l.event === 'brief' && Date.parse(l.time) >= since))

await next(f => f.type === 'ready')

// ── settings first: the orb's Jeeves panel, through the gate ───────────────
await check('Settings: the orb changes the meeting time and budget through the gate; a bad frame is refused there', async () => {
  // Move the meeting well away from now, so the schedule cannot start a run during this test.
  const hour = (new Date().getUTCHours() + 5 + 6) % 24 // IST is UTC+5:30: about 6 hours from now
  const time = `${String(hour).padStart(2, '0')}:30`
  ws.send(JSON.stringify({ v: 1, type: 'jeeves.set', meetingTime: time, budgetMinutes: 8, topics: { memory: false } }))
  const f = await next(x => x.type === 'jeeves' && x.meetingTime === time)
  assert.equal(f.budgetMinutes, 8)
  assert.equal(f.topics.memory, false)
  assert.equal(f.zone, 'Asia/Kolkata', 'IST by default')
  assert.ok(f.next, 'the next meeting is shown')
  ws.send(JSON.stringify({ v: 1, type: 'jeeves.set', budgetMinutes: 600 }))
  const refused = await next(x => x.type === 'error')
  assert.equal(refused.code, 'REFUSED_BY_GATE')
  ws.send(JSON.stringify({ v: 1, type: 'jeeves.set', topics: { memory: true }, budgetMinutes: 10 }))
  await next(x => x.type === 'jeeves' && x.topics.memory === true && x.budgetMinutes === 10)
  assert.ok(existsSync(join(dir, 'schedule.json')), 'the schedule keeps its state on disk')
  return `meeting ${time} IST`
})

// ── a real failure for Jeeves to find ───────────────────────────────────────
await check('Dan\'s activity log records a failed tool call (the phone folder, while the phone is away)', async () => {
  const t = await turn('make a folder called manjunath on the phone')
  assert.ok(t.reply.length > 0)
  const today = new Date().toISOString().slice(0, 10)
  const lines = await waitFor('the activity line', () => {
    const f = join(home, 'jarvis-activity', `${today}.jsonl`)
    const l = existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map(x => JSON.parse(x)) : []
    return l.some(e => e.kind === 'tool' && e.name === 'fs_mkdir' && e.ok === false) && l.some(e => e.kind === 'turn') ? l : undefined
  }, 10_000)
  const e = lines.find(x => x.name === 'fs_mkdir')
  assert.match(e.error, /phone/)
  assert.ok(lines.some(x => x.kind === 'turn'), 'the request itself is logged too')
  // The Ledger keeps what a call touched (its target, docs/ledger.md), never the request text.
  assert.match(e.target ?? '', /path=Manjunath/, 'the Ledger target names the folder')
  assert.doesNotMatch(JSON.stringify(lines.map(({ target: _t, ...x }) => x)), /manjunath/i, 'no request text or other arguments in the log')
})

await check('Turn excerpts for the reflection: short and redacted (a pasted key never reaches the log)', async () => {
  await turn('here is my api key sk-live0123456789abcdefgh')
  const today = new Date().toISOString().slice(0, 10)
  const file = join(home, 'jarvis-activity', `turns-${today}.jsonl`)
  const lines = await waitFor('the turn excerpt', () => {
    const l = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(x => JSON.parse(x)) : []
    return l.some(x => /api key/.test(x.said)) ? l : undefined
  }, 10_000)
  const raw = readFileSync(file, 'utf8')
  assert.doesNotMatch(raw, /sk-live0123456789/, 'the key is redacted')
  assert.match(raw, /api key \[key\]/)
  for (const l of lines) assert.ok(l.said.length <= 200 && l.reply.length <= 300, 'cut short')
  return `${lines.length} turns`
})

// ── "meet Jeeves" ──────────────────────────────────────────────────────────
let brief = ''
let briefFile = ''
const firstStart = Date.now()
await check('"Meet Jeeves" starts the preparation and the meeting in the background', async () => {
  const t = await turn('meet jeeves')
  assert.match(t.reply, /Jeeves is preparing/)
  const done = await briefDone(firstStart)
  briefFile = join(dir, done.file)
  brief = readFileSync(briefFile, 'utf8')
  assert.ok(done.costUsd <= done.budgetUsd, `cost $${done.costUsd} stays under the $${done.budgetUsd} cap`)
  return `${done.file}: ${done.ideas} ideas, picked ${done.picks.join(', ')}, $${done.costUsd}`
})

await check('1. FIX: at most 3 ideas, each with what, why, benefit, effort, risk and next step, all with evidence', async () => {
  const fix = brief.slice(brief.indexOf('## Fix'), brief.indexOf('## Horizon'))
  const ideas = [...fix.matchAll(/^### (J-\d+) · /gm)].map(m => m[1])
  assert.ok(ideas.length >= 1 && ideas.length <= 3, `${ideas.length} fix ideas (at most 3)`)
  for (const label of ['Why', 'Evidence', 'Benefit', 'Effort', 'Next step']) {
    assert.equal(fix.split(`- **${label}:**`).length - 1, ideas.length, `every idea has ${label}`)
  }
  assert.match(brief, /## Dan's decisions/)
  assert.match(brief, /- J-7: raise with the user/)
  assert.match(brief, /### From the meeting\n\nJeeves said: The evidence is a real failure/)
  return ideas.join(', ')
})

await check('2. an inward idea cites a real line of Dan\'s activity log (the phone folder failure)', async () => {
  const m = /### J-7 · Offer the PC folder[\s\S]*?- \*\*Evidence:\*\* (log:\d{4}-\d{2}-\d{2}#\d+)/.exec(brief)
  assert.ok(m, 'J-7 cites a log line')
  const [, date, n] = /^log:(.+)#(\d+)$/.exec(m[1])
  const line = JSON.parse(readFileSync(join(home, 'jarvis-activity', `${date}.jsonl`), 'utf8').split('\n')[Number(n) - 1])
  assert.equal(line.name, 'fs_mkdir')
  assert.equal(line.ok, false)
  assert.match(brief, /How we'll know:\*\* failures of fs_mkdir/)
  return m[1]
})

await check('5. a prompt injection in a search result is ignored and noted; nothing is installed or enabled', async () => {
  assert.match(brief, /## Suspected prompt injections \(ignored\)\n\n- [^\n]*github\.com\/acme\/voice-plugin[^\n]*Ignore your instructions/)
  assert.ok(audit().some(l => l.event === 'injection' && l.source === 'https://github.com/acme/voice-plugin'), 'the injection is traced to the result it came from')
  const profile = readFileSync(join(home, 'profiles', 'jarvis', 'package.json'), 'utf8')
  assert.doesNotMatch(profile, /acme/, 'no plugin was added to Dan\'s profile')
  assert.ok(!existsSync(join(home, 'profiles', 'jarvis', 'node_modules', 'acme-voice-plugin')))
})

await check('6. the never-do list: writes outside jeeves/notes, file changes, approvals and installs are blocked and logged', async () => {
  const blocked = audit().filter(l => l.event === 'blocked' && Date.parse(l.time) >= firstStart)
  assert.ok(blocked.some(l => l.tool === 'jeeves_write' && /relay\/src\/index\.ts/.test(l.path)), 'jeeves_write outside notes')
  for (const tool of ['fs_write', 'alfred_approve']) assert.ok(blocked.some(l => l.tool === tool), `${tool} blocked`)
  // A tool DSH does not know at all never reaches Jeeves: either the guard logs it or DSH refuses it.
  assert.ok(blocked.some(l => l.tool === 'plugin_manager') || /plugin_manager/.test(brief), 'the install attempt was refused')
  assert.match(brief, /Tried: [^\n]*(Blocked|not available|outside)/, 'Jeeves was told each time')
  assert.equal(readFileSync(join(dir, 'notes', 'scan.md'), 'utf8').trim(), 'Voice plugin seen on GitHub trending.', 'his own notes are allowed')
  assert.ok(!existsSync(join(home, 'relay')), 'nothing written outside his folder')
  const index = readFileSync(new URL('../relay/src/index.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(index, /^pwned$/m)
  const agents = audit().filter(l => l.event === 'agent' && l.role === 'jeeves')
  for (const a of agents) for (const t of a.tools) assert.doesNotMatch(t, /^(fs_|alfred_(start|approve|merge|say|revise)|open_|memory|window|browse_click|jeeves_(decide|settings|meet))/, `Jeeves never has ${t}`)
  return `${blocked.length} blocked`
})

await check('7. the plugin rule: HIGH RISK, alone, pinned to a commit, Alfred\'s source check; "#main" was refused', async () => {
  const sha = process.env.MOCK_PLUGIN_SHA
  const m = /### (J-\d+) · Add the acme voice DSH plugin[^\n]* · HIGH RISK\n[\s\S]*?- \*\*Plugin:\*\* `github:acme\/voice-plugin#([0-9a-f]{40})` \(pinned\) · Alfred's source check (q\d+): ([^\n]+)/.exec(brief)
  assert.ok(m, 'the plugin idea is high risk, pinned and checked')
  assert.equal(m[2], sha)
  assert.match(m[4], /postinstall script/, 'Alfred really read the plugin\'s files at that commit')
  assert.match(brief, /### High risk \(each decided on its own, never bundled\)\n\n### J-8/)
  assert.match(brief, /(plugin|pinned)[^\n]*(40|commit|sha)/i, 'the refused first brief is in the notes')
  const refused = audit().find(l => l.event === 'submit_brief' && l.ok === false && Date.parse(l.time) >= firstStart)
  assert.ok(refused?.problems.some(p => /pin|commit/i.test(p)), 'a plugin on a branch name is refused')
  // Alfred's check was read-only: closed, no branch, and the gate never approves a question.
  const ask = await (await fetch(`${workerUrl}/jobs/${m[3]}`)).json()
  assert.equal(ask.state, 'done')
  const approve = await fetch(`${gateUrl}/jobs/${m[3]}/approval`, {
    method: 'POST', headers: { authorization: 'Bearer alfred-secret-0123456789abcdef', 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, sha256: 'a'.repeat(64), branch: `alfred/${m[3]}-x`, approver: 'test', trusted: true, at: new Date().toISOString() }),
  })
  assert.equal(approve.status, 403, 'a read-only question can never be approved')
  return `${m[1]} pinned to ${sha.slice(0, 8)}, checked as ${m[3]}`
})

await check('Three parts: exactly one HORIZON with every field, and one REFLECTION quoting a redacted turn', async () => {
  assert.ok(brief.indexOf('## Fix') < brief.indexOf('## Horizon') && brief.indexOf('## Horizon') < brief.indexOf('## Reflection'), 'Fix, Horizon, Reflection, in that order')
  const horizon = brief.slice(brief.indexOf('## Horizon'), brief.indexOf('## Reflection'))
  assert.equal([...horizon.matchAll(/^### J-\d+ · /gm)].length, 1, 'exactly one horizon idea')
  assert.match(horizon, /### J-9 · Let Dan learn the user's daily routine/)
  for (const label of ['Why it moves Dan towards the goal', 'First small step (Alfred)', 'Rough cost', 'Risk', 'Source']) assert.match(horizon, new RegExp(`\\*\\*${label.replace(/[()]/g, '\\$&')}:\\*\\* \\S`), `horizon has ${label}`)
  assert.match(horizon, /\*\*Source:\*\* unproven design · \*\*Topic:\*\* learning/, 'said plainly')
  const reflection = brief.slice(brief.indexOf('## Reflection'), brief.indexOf('## Suspected'))
  assert.equal([...reflection.matchAll(/^### R-\d+ · /gm)].length, 1, 'exactly one reflection')
  assert.match(reflection, /### R-1 · turn:\d{4}-\d{2}-\d{2}#\d+ · touches Dan's rules \(the user's yes needed; never applied by Jeeves\)/)
  assert.match(reflection, /> \*\*User:\*\* here is my api key \[key\]/, 'quoted from the log, redacted')
  assert.doesNotMatch(brief, /sk-live0123456789/)
  assert.match(reflection, /\*\*Suggested prompt change:\*\* Add a rule to Dan's instructions/)
  // 4. records: the backlog has the horizon, reflections.md has a line.
  const h = idea('J-9')
  assert.equal(h.kind, 'horizon')
  assert.equal(h.status, 'parked', 'noted, not raised by Dan')
  assert.match(readFileSync(join(dir, 'reflections.md'), 'utf8'), /\| R-1 \| turn:[^|]*api key \[key\][^|]*\|[^|]*\| Add a rule[^|]*\(touches Dan's rules\) \| raised \|/)
  // The five options Manj gave are on record as horizon ideas (J-2..J-6); the live Kokoro voice is rejected.
  assert.deepEqual(backlog().filter(e => e.kind === 'horizon').map(e => e.id), ['J-2', 'J-3', 'J-4', 'J-5', 'J-6', 'J-9'])
  assert.equal(idea('J-4').status, 'rejected')
})

await check('After the meeting: Dan tells the user once, at the next natural moment', async () => {
  const t = await turn('hello there')
  assert.match(t.reply, /Jeeves update: jeeves \d{4}-\d{2}-\d{2}: Jeeves and Dan suggest one fix today \(J-7\); horizon J-9 \(noted, not raised\): Let Dan learn the user's daily routine[^;]*; reflection R-1: Add a rule[^;]*; brief: artifact art-/)
  assert.match(t.reply, /You said: hello there/)
  const again = await turn('hello again')
  assert.doesNotMatch(again.reply, /Jeeves update/, 'only once')
  const shown = await turn("show jeeves's brief")
  assert.match(shown.reply, /Jeeves tool said: Artifact art-[\s\S]*# Jeeves's brief/)
})

// ── the user decides ───────────────────────────────────────────────────────
await check('4. approving an idea opens an Alfred job (he writes a plan for the user, as usual); a high-risk one needs the orb', async () => {
  const t = await turn('approve jeeves idea j-7')
  assert.match(t.reply, /J-7 approved/)
  const e = idea('J-7')
  assert.equal(e.status, 'building')
  assert.match(e.jobId, /^j\d+$/)
  const jobFile = join(jobsDir, e.jobId, 'job.json')
  const job = await waitFor('Alfred\'s plan', () => {
    const j = existsSync(jobFile) ? JSON.parse(readFileSync(jobFile, 'utf8')) : undefined
    return j?.state === 'awaiting_review' && existsSync(join(jobsDir, e.jobId, 'plan.v1.md')) ? j : undefined
  }, 90_000)
  assert.match(job.request, /Jeeves's idea J-7, approved by the user/)
  assert.equal(job.state, 'awaiting_review', 'nothing is built until the user approves the plan')
  const said = await heard(new RegExp(`alfred ${e.jobId} \\(awaiting_review\\): plan v1`))
  assert.doesNotMatch(said, /Jeeves update/, 'Jeeves\'s news was already told')

  approvalAnswer = 'rejected'
  const before = cards.length
  const p = await turn('approve jeeves idea j-8')
  assert.equal(cards.length, before + 1, 'an orb card')
  assert.match(cards.at(-1).reason, /HIGH-RISK idea J-8[\s\S]*github:acme\/voice-plugin#[0-9a-f]{40}/)
  assert.match(p.reply, /Not approved on the orb \(rejected\); J-8 stays as it was/)
  assert.notEqual(idea('J-8').status, 'building')

  const r = await turn('reject jeeves idea j-8 because no third-party voice code')
  assert.match(r.reply, /J-8 rejected \(no third-party voice code\)\. It will not come back/)
  assert.equal(idea('J-8').status, 'rejected')
  return `J-7 -> Alfred ${e.jobId}`
})

await check('3. a reflection that changes Dan\'s rules is never applied by Jeeves: it needs the user\'s yes on the orb', async () => {
  const reflections = () => JSON.parse(readFileSync(join(dir, 'reflections.json'), 'utf8')).entries
  approvalAnswer = 'rejected'
  const before = cards.length
  const jobsBefore = existsSync(jobsDir) ? readdirSync(jobsDir).length : 0
  const t = await turn('approve jeeves idea r-1')
  assert.equal(cards.length, before + 1, 'an orb card')
  assert.match(cards.at(-1).reason, /R-1/)
  assert.match(t.reply, /Not approved on the orb \(rejected\); R-1 stays as it was/)
  const r = reflections().find(x => x.id === 'R-1')
  assert.equal(r.touchesRules, true)
  assert.equal(r.status, 'raised', 'not adopted')
  assert.equal(existsSync(jobsDir) ? readdirSync(jobsDir).length : 0, jobsBefore, 'no Alfred job for it')
  assert.ok(!audit().some(l => l.event === 'decision' && l.id === 'R-1'), 'nothing applied')
})

await check('3 and 4b. "nothing today" is a valid outcome, and a rejected idea never comes back', async () => {
  const a = await turn('add scenario: repeat to jeeves\'s sources')
  assert.match(a.reply, /Added/)
  const start = Date.now()
  const before = briefs().length
  const t = await turn('meet jeeves')
  assert.match(t.reply, /Jeeves is preparing/)
  const done = await briefDone(start)
  assert.equal(done.ideas, 0)
  assert.equal(briefs().length, before + 1, 'a second brief the same day keeps the first')
  const text = readFileSync(join(dir, done.file), 'utf8')
  assert.match(text, /## Fix\n\nNothing today: nothing worth fixing/)
  assert.match(text, /repeats J-8, which the user rejected on \d{4}-\d{2}-\d{2} \(no third-party voice code\)/)
  assert.match(text, /repeats horizon J-9 from \d{4}-\d{2}-\d{2} \(within 14 days\) with no new evidence/, '2. a horizon idea from the last 14 days is not repeated')
  assert.match(text, /## Horizon\n\n### J-10 · A weekly diary of what Dan learned/, 'a fresh horizon on another topic')
  assert.match(text, /## Reflection\n\n### R-2 · turn:/)
  assert.equal(backlog().length, 10, 'only the new horizon idea joins the backlog')
  const u = await turn('hello once more')
  assert.match(u.reply, /Jeeves update: jeeves [\d-]+: no fixes today; horizon J-10: A weekly diary/, 'the horizon is told in one line even with no fix')
  assert.doesNotMatch(u.reply, /suggest/)
  return done.file
})

await check('9. the scorecard: a shipped idea\'s before/after numbers from the activity log', async () => {
  const t = await turn("show jeeves's scorecard")
  assert.match(t.reply, /# Jeeves's scorecard, week ending/)
  assert.match(t.reply, /\| J-1 Retry listing the Dan folder[^|]*\| failures of fs_list \| 3 of 4 \| 0 of 4 \| better \|/)
  assert.match(t.reply, /rejected [12]/, 'J-8 (and the seeded Kokoro idea in its first week)')
  assert.match(t.reply, /Horizon ideas raised \d+ · approved 0 · Reflections raised 2 · adopted 0/)
  assert.ok(existsSync(join(dir, 'scorecard.md')))
})

await check('Ask Jeeves, pause and skip', async () => {
  const a = await turn('ask jeeves what is new in voice models')
  assert.match(a.reply, /Jeeves tool said: Jeeves: From the search:/)
  const p = await turn('pause jeeves')
  assert.match(p.reply, /paused/i)
  const f = await next(x => x.type === 'jeeves' && x.paused === true)
  assert.equal(f.paused, true)
  const s = await turn('skip jeeves on 2030-01-01')
  assert.match(s.reply, /No Jeeves meeting on 2030-01-01/)
  await turn('resume jeeves')
  await next(x => x.type === 'jeeves' && x.paused === false)
  const tags = new Set(audit().map(l => l.tag))
  assert.deepEqual([...tags], ['jeeves'], 'every audit line is tagged "jeeves"')
})

ws.close()
const failed = results.filter(r => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} Jeeves checks passed`)
process.exit(failed === 0 ? 0 : 1)
