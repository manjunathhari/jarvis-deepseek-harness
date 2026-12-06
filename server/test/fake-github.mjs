// A pretend GitHub API for the Alfred e2e: pull requests, merge and check runs for one repo.
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'

const port = Number(process.env.FAKE_GITHUB_PORT ?? 9950)
const repo = process.env.FAKE_GITHUB_REPO ?? 'owner/repo'
const token = process.env.FAKE_GITHUB_TOKEN ?? 'fake-token'
const prs = new Map()
const calls = []
// The PR head is the branch's real commit in the bare "GitHub" repo, when we know where it is.
const origin = process.env.FAKE_GITHUB_ORIGIN
const headSha = (pr) => {
  if (!origin) return pr.head.sha
  try { return execFileSync('git', ['--git-dir', origin, 'rev-parse', `refs/heads/${pr.head.ref}`], { encoding: 'utf8' }).trim() } catch { return pr.head.sha }
}
// POST /__fail_checks {count}: the next `count` head commits asked about get a failing check.
let failNext = 0
const failing = new Set()
const seen = new Set()

createServer((req, res) => {
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    const url = new URL(req.url, 'http://x')
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (url.pathname === '/__state') return send(200, { prs: [...prs.values()], calls, failing: [...failing] })
    if (url.pathname === '/__fail_checks') { failNext = Number(JSON.parse(body || '{}').count ?? 1); return send(200, { ok: true }) }
    calls.push(`${req.method} ${url.pathname}`)
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { message: 'Bad credentials' })
    const base = `/repos/${repo}`
    const json = body ? JSON.parse(body) : {}
    if (req.method === 'POST' && url.pathname === `${base}/pulls`) {
      if ([...prs.values()].some(p => p.head.ref === json.head && p.state === 'open')) return send(422, { message: 'A pull request already exists' })
      const number = 42 + prs.size
      const pr = { number, html_url: `https://github.com/${repo}/pull/${number}`, title: json.title, body: json.body, state: 'open', merged: false, head: { ref: json.head, sha: `sha-${number}` }, base: { ref: json.base } }
      prs.set(number, pr)
      return send(201, pr)
    }
    if (req.method === 'GET' && url.pathname === `${base}/pulls`) {
      const head = (url.searchParams.get('head') ?? '').split(':')[1]
      return send(200, [...prs.values()].filter(p => p.head.ref === head && p.state === 'open'))
    }
    const m = new RegExp(`^${base}/pulls/(\\d+)(/merge)?$`).exec(url.pathname)
    if (m) {
      const pr = prs.get(Number(m[1]))
      if (!pr) return send(404, { message: 'Not Found' })
      if (req.method === 'GET' && !m[2]) { pr.head.sha = headSha(pr); return send(200, pr) }
      if (req.method === 'PATCH' && !m[2]) { if (json.body !== undefined) pr.body = json.body; return send(200, pr) }
      if (req.method === 'PUT' && m[2]) { pr.state = 'closed'; pr.merged = true; pr.merge_method = json.merge_method; return send(200, { sha: 'merged-sha', merged: true }) }
    }
    if (req.method === 'GET' && /\/commits\/[^/]+\/check-runs$/.test(url.pathname)) {
      const sha = url.pathname.split('/').at(-2)
      if (!seen.has(sha)) { seen.add(sha); if (failNext > 0) { failNext -= 1; failing.add(sha) } }
      if (failing.has(sha)) {
        return send(200, { total_count: 1, check_runs: [{ name: 'lint', status: 'completed', conclusion: 'failure', output: { title: 'lint: 1 problem', summary: 'sketch.js: missing "// checked" marker at the end of the file' } }] })
      }
      return send(200, { total_count: 1, check_runs: [{ name: 'lint', status: 'completed', conclusion: 'success' }] })
    }
    send(404, { message: 'Not Found' })
  })
}).listen(port, '127.0.0.1', () => console.log(`fake-github on ${port}`))
