/**
 * Where Sightglass's later kinds get their facts (docs/sightglass.md), gathered from the relay's
 * live state: Alfred's jobs, helpers, approval cards, the worker's and gate's read-only board
 * routes, the environment's key names. Every function here only reads; index.ts hands them to
 * the board. Kept apart from sightglass-kinds.ts, which renders and must not fetch.
 */

import { cpus, totalmem } from 'node:os'
import type { AlfredJob } from './alfred.ts'
import type { CgroupUse } from './cgroup.ts'
import type { AlfredRun, CiRun, CodeAsk, CodeReply, NowLive, PrState, ResourceFacts, SecretRow, ServiceUse } from './sightglass-kinds.ts'

const ENDED_STATES = new Set(['done', 'failed', 'cancelled'])
const HOUR = 3_600_000

export interface LiveSources {
  now(): number
  jobs(): AlfredJob[]
  helpers(): Array<{ id: string; role: string; state: string; createdAt: number; startedAt?: number; endedAt?: number }>
  cards(): Array<{ tool: string; reason: string; device: string; kept: boolean }>
  /** Dan's replies of the last hour: first-word time (null when none came). */
  firstWords(): Array<number | null>
  budgetMs: number
}

const p95 = (xs: number[]) => {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]!
}

export function nowLive(src: LiveSources): NowLive {
  const now = src.now()
  const jobs = src.jobs().filter(j => !j.id.startsWith('q'))
  const recent = jobs.filter(j => !ENDED_STATES.has(j.state) || j.createdAt >= now - HOUR || j.updatedAt >= now - HOUR)
  const words = src.firstWords()
  const timed = words.filter((w): w is number => w !== null)
  return {
    jobs: recent.sort((a, b) => a.createdAt - b.createdAt).slice(0, 12).map(j => ({
      id: j.id, state: j.state, createdAt: j.createdAt, updatedAt: j.updatedAt, ended: ENDED_STATES.has(j.state),
      ...(j.board?.todos.find(t => t.status === 'in_progress')?.content ? { step: j.board.todos.find(t => t.status === 'in_progress')!.content } : {}),
      ...(j.board?.action ? { action: j.board.action } : {}),
    })),
    helpers: src.helpers().filter(h => h.state === 'running' || h.state === 'queued' || (h.endedAt !== undefined && h.endedAt >= now - HOUR)).slice(0, 12).map(h => ({
      id: h.id, role: h.role, state: h.state, elapsedS: Math.round((now - (h.startedAt ?? h.createdAt)) / 1000),
      ...(h.state === 'running' || h.state === 'queued' ? {} : h.endedAt !== undefined ? { endedAt: h.endedAt } : {}),
    })),
    cards: src.cards().slice(0, 12),
    plans: jobs.filter(j => j.state === 'awaiting_review').map(j => ({ id: j.id, version: j.plans.at(-1)?.version ?? 1 })),
    merges: jobs.filter(j => j.state === 'done' && j.pr !== undefined && j.merged !== true && j.updatedAt >= now - 7 * 24 * HOUR).map(j => ({ id: j.id, pr: j.pr!.number })),
    questions: jobs.filter(j => j.question && !ENDED_STATES.has(j.state)).map(j => ({ id: j.id, text: j.question! })),
    firstWord: { p95: p95(timed), replies: timed.length, budgetMs: src.budgetMs },
  }
}

export type AlfredRead = (which: 'worker' | 'gate', path: string, timeoutMs?: number) => Promise<{ status: number; body: Record<string, unknown> }>
const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 120)

function asUse(b: Record<string, unknown>): CgroupUse | undefined {
  if (b.ok !== true) return undefined
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const lim = (v: unknown) => (v === null ? null : n(v) ?? null)
  return {
    cpuLimit: lim(b.cpuLimit), memLimit: lim(b.memLimit), source: b.source === 'cgroup v1' ? 'cgroup v1' : 'cgroup v2',
    ...(n(b.cpuWeight) !== undefined ? { cpuWeight: n(b.cpuWeight)! } : {}),
    ...(n(b.cpuUsed) !== undefined ? { cpuUsed: n(b.cpuUsed)! } : {}),
    ...(n(b.memUsed) !== undefined ? { memUsed: n(b.memUsed)! } : {}),
  }
}

export async function resourceFacts(src: { own(): Promise<CgroupUse | undefined>; alfred?: AlfredRead; jobs(): AlfredJob[]; commit?: string }): Promise<ResourceFacts> {
  const use: ServiceUse[] = []
  const [own, worker, ci] = await Promise.all([
    src.own().catch(() => undefined),
    src.alfred?.('worker', '/resources', 5_000).catch((e: unknown) => ({ status: 0, body: { error: why(e) } as Record<string, unknown> })),
    src.alfred?.('gate', '/board/ci', 15_000).catch((e: unknown) => ({ status: 0, body: { error: why(e) } as Record<string, unknown> })),
  ])
  use.push(own ? { service: 'relay', use: own } : { service: 'relay', why: 'its cgroup could not be read' })
  if (src.alfred === undefined) use.push({ service: 'alfred', why: 'Alfred is off' })
  else {
    const u = worker && worker.status === 200 ? asUse(worker.body) : undefined
    use.push(u ? { service: 'alfred', use: u } : { service: 'alfred', why: `the worker did not say (${String(worker?.body.error ?? `status ${worker?.status}`).slice(0, 80)})` })
  }
  let ciFacts: ResourceFacts['ci']
  if (src.alfred !== undefined && ci !== undefined) {
    if (ci.status === 200 && Array.isArray(ci.body.runs)) {
      const runs: CiRun[] = (ci.body.runs as Array<Record<string, unknown>>).slice(0, 40).map(r => ({
        name: String(r.name ?? '?').slice(0, 80), status: String(r.status ?? '?').slice(0, 20), conclusion: typeof r.conclusion === 'string' ? r.conclusion.slice(0, 20) : null,
        ...(typeof r.started === 'string' ? { started: r.started } : {}), ...(typeof r.updated === 'string' ? { updated: r.updated } : {}),
        ...(typeof r.number === 'number' ? { number: r.number } : {}), ...(typeof r.sha === 'string' ? { sha: r.sha.slice(0, 7) } : {}),
      }))
      ciFacts = { runs }
    } else ciFacts = { error: String(ci.body.error ?? `the gate answered ${ci.status}`).slice(0, 160) }
  }
  const alfredRuns: AlfredRun[] = src.jobs().flatMap(j => (j.board?.runs ?? []).map(r => ({ job: j.id, cmd: r.cmd, pass: r.pass, by: r.by, at: r.at, ...(r.ms === undefined ? {} : { ms: r.ms }) })))
    .sort((a, b) => Date.parse(b.at || '0') - Date.parse(a.at || '0')).slice(0, 4)
  return { cores: cpus().length, memTotal: totalmem(), use, ...(ciFacts ? { ci: ciFacts } : {}), alfredRuns, ...(src.commit ? { commit: src.commit } : {}) }
}

/** Where Alfred's pull requests stand on GitHub, read by the gate (relay-only, reads only). */
export async function prStates(alfred: AlfredRead, numbers: number[]): Promise<Map<number, PrState>> {
  const out = new Map<number, PrState>()
  const list = [...new Set(numbers)].filter(n => Number.isInteger(n) && n > 0).slice(0, 10)
  if (list.length === 0) return out
  try {
    const r = await alfred('gate', `/board/prs?numbers=${list.join(',')}`, 20_000)
    if (r.status !== 200 || r.body.ok !== true || !Array.isArray(r.body.prs)) {
      for (const n of list) out.set(n, { error: String(r.body.error ?? `the gate answered ${r.status}`) })
      return out
    }
    for (const p of r.body.prs as Array<Record<string, unknown>>) {
      const n = Number(p.number)
      if (!list.includes(n)) continue
      out.set(n, typeof p.error === 'string'
        ? { error: p.error.slice(0, 200) }
        : { state: String(p.state ?? 'unknown').slice(0, 20), merged: p.merged === true, ...(typeof p.merged_at === 'string' ? { mergedAt: p.merged_at.slice(0, 40) } : {}) })
    }
  } catch (e) {
    for (const n of list) out.set(n, { error: why(e) })
  }
  return out
}

export async function readCode(alfred: AlfredRead, q: CodeAsk): Promise<CodeReply> {
  const qs = new URLSearchParams({ op: q.op })
  if (q.path) qs.set('path', q.path)
  if (q.text) qs.set('text', q.text)
  if (q.from) qs.set('from', String(q.from))
  if (q.to) qs.set('to', String(q.to))
  try {
    const r = await alfred('gate', `/board/code?${qs.toString()}`, 30_000)
    if (r.status !== 200 || r.body.ok !== true) return { ok: false, status: r.status, error: String(r.body.error ?? `the gate answered ${r.status}`) }
    const b = r.body
    const strs = (v: unknown, n: number) => (Array.isArray(v) ? v.slice(0, n).map(x => String(x)) : undefined)
    return {
      ok: true, commit: String(b.commit ?? '?').slice(0, 12), branch: String(b.branch ?? 'main').slice(0, 60), stale: b.stale === true,
      ...(strs(b.files, 80) ? { files: strs(b.files, 80)! } : {}),
      ...(typeof b.total === 'number' ? { total: b.total } : {}),
      ...(Array.isArray(b.hits) ? { hits: (b.hits as Array<Record<string, unknown>>).slice(0, 40).map(h => ({ path: String(h.path ?? ''), line: Number(h.line ?? 0), text: String(h.text ?? '') })) } : {}),
      ...(strs(b.lines, 60) ? { lines: strs(b.lines, 60)! } : {}),
      ...(typeof b.from === 'number' ? { from: b.from } : {}),
    }
  } catch (e) {
    return { ok: false, error: why(e) }
  }
}

const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|CREDENTIAL|AUTH)/i
/** Who each key belongs to, and whether it can expire: ours are shared secrets made for this server. */
const PROVIDERS: Array<[RegExp, string, 'never' | 'unknown']> = [
  [/^DEEPSEEK_/, 'DeepSeek (model key)', 'unknown'],
  [/^ANTHROPIC_/, 'Anthropic (model key)', 'unknown'],
  [/^OPENAI_/, 'OpenAI (model key)', 'unknown'],
  [/GEMINI/, 'Google Gemini (model key)', 'unknown'],
  [/^OLLAMA_/, 'Ollama (local, no account)', 'never'],
  [/^YOUTUBE_/, 'Google (YouTube Data API key)', 'unknown'],
  [/^JARVIS_DEVICE_TOKENS$/, "Dan's apps (device tokens)", 'never'],
  [/^JARVIS_MEMORY_TOKEN$/, "MemPalace (Dan's memory)", 'never'],
  [/^JARVIS_MORNING_TOKEN$/, 'the morning service', 'never'],
  [/^ALFRED_SECRET$/, "the relay and Alfred's gate", 'never'],
  [/^SEARXNG_SECRET$/, 'search (SearXNG)', 'never'],
  [/^JARVIS_EVIDENCE_TOKEN$/, 'PubMed Ai (DanLink)', 'never'],
  [/^SIGHTGLASS_TOKEN$/, 'the board page', 'never'],
  [/^TS_AUTHKEY$/, 'Tailscale (auth key)', 'unknown'],
]
/** GitHub's "2026-03-01 00:00:00 UTC" (or "... -0800") as ms, or NaN. */
export function githubExpiry(text: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*(UTC|Z|[+-]\d{2}:?\d{2})?$/.exec(text.trim())
  if (m === null) return NaN
  const zone = m[3] === undefined || m[3] === 'UTC' || m[3] === 'Z' ? 'Z' : m[3].includes(':') ? m[3] : `${m[3].slice(0, 3)}:${m[3].slice(3)}`
  return Date.parse(`${m[1]}T${m[2]}${zone}`)
}
const COOKIE_ENV = /^(JARVIS_YT_COOKIES|DSH_VIDEO_COOKIES)$/

/** The relay's own keys (names only) and the gate's report. Never a value. */
export async function secretRows(src: { env: Record<string, string | undefined>; cookies(): { set: boolean; youtube?: number; loginExpiresMs?: number; error?: string }; alfred?: AlfredRead; now(): number }): Promise<{ rows: SecretRow[]; gate: string }> {
  const rows: SecretRow[] = []
  for (const name of Object.keys(src.env).sort()) {
    const v = src.env[name]
    if (!SECRET_NAME.test(name) || COOKIE_ENV.test(name) || v === undefined) continue
    if (!/^[A-Z][A-Z0-9_]{1,60}$/.test(name)) continue
    const p = PROVIDERS.find(([re]) => re.test(name))
    rows.push({
      name, provider: p?.[1] ?? 'not known', where: 'the relay', set: v.trim() !== '',
      expires: p?.[2] === 'never' ? { kind: 'never' } : { kind: 'unknown', why: p ? 'the provider does not say' : 'not a key the board knows' },
    })
  }
  const c = src.cookies()
  rows.push({
    name: 'YouTube cookies', provider: 'Google (a signed-in YouTube session)', where: 'the relay', set: c.set && c.error === undefined,
    expires: c.loginExpiresMs !== undefined ? { kind: 'date', at: c.loginExpiresMs, note: 'YouTube can end the session sooner' } : { kind: 'unknown', why: c.error ?? (c.set ? 'no sign-in cookie in the file' : 'not set') },
  })
  let gate = 'off'
  if (src.alfred !== undefined) {
    try {
      const r = await src.alfred('gate', '/board/secrets', 15_000)
      if (r.status !== 200 || r.body.ok !== true) gate = String(r.body.error ?? `the gate answered ${r.status}`)
      else {
        gate = 'ok'
        const g = (r.body.github ?? {}) as Record<string, unknown>
        const set = g.set === true
        let expires: SecretRow['expires']
        if (!set) expires = { kind: 'unknown', why: 'not set' }
        else if (g.checked !== true) expires = { kind: 'unknown', why: typeof g.status === 'number' ? `GitHub refused it (${g.status}): expired or revoked` : 'GitHub did not answer' }
        else if (typeof g.expires === 'string') {
          const at = githubExpiry(g.expires)
          expires = Number.isFinite(at) ? { kind: 'date', at } : { kind: 'unknown', why: 'GitHub gave an expiry the board cannot read' }
        } else expires = { kind: 'never' }
        rows.push({ name: 'GitHub token', provider: 'GitHub (Alfred pushes and reads CI)', where: "Alfred's gate", set, expires })
        const m = (r.body.model ?? {}) as Record<string, unknown>
        rows.push({ name: "Alfred's model key", provider: `${String(m.provider ?? 'not known').slice(0, 40)} (model key)`, where: "Alfred's gate", set: m.set === true, expires: { kind: 'unknown', why: 'the provider does not say' } })
        rows.push({ name: 'ALFRED_SECRET', provider: "the relay and Alfred's gate", where: "Alfred's gate", set: (r.body.relay_secret as { set?: boolean } | undefined)?.set === true, expires: { kind: 'never' } })
        rows.push({ name: "Alfred's memory token", provider: "MemPalace (Alfred's work memory)", where: "Alfred's gate", set: (r.body.memory as { set?: boolean } | undefined)?.set === true, expires: { kind: 'never' } })
      }
    } catch (e) {
      gate = why(e)
    }
  }
  return { rows, gate }
}
