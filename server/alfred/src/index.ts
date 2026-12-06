/**
 * jarvis-alfred-worker: Alfred, Dan's developer colleague, inside his own DeepSeek
 * Harness (docs/alfred.md).
 *
 * Runs in Alfred's own container, with DSH in full-access mode (DSH_PERMISSION_MODE
 * danger-full-access: no sandbox, no approval prompts). That is safe only because the
 * container is sealed: no keys, no route to Dan's memory, browser, tailnet or the
 * server's other services. Keys live in alfred-gate; Dan's relay drives this worker
 * over HTTP on the private `alfred` network.
 *
 * One job: Dan briefs Alfred; they discuss (read-only); Alfred writes the plan
 * (write_plan); Dan's relay registers the user's approval with the gate and sends it
 * here; the worker checks the plan it holds hashes to the approved hash, puts Alfred
 * on the approved branch and lets him build; Alfred writes his receipt; the worker
 * pushes through the gate, opens the pull request and reports.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-llm-pi-ai'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  ALFRED_PROMPT, BUILD_TOOLS, PLAN_SECTIONS, RECEIPT_SECTIONS, auditArgs, checkPlan, looksLikeTests, missingSections, refusal, sha256,
  type Mode,
} from './rules.js'

export const name = 'jarvis-alfred-worker'
export const inject = ['tools', 'agents', 'agentDefaultModel', 'sessions', 'systemPrompt']

const run = promisify(execFile)

export type JobState = 'discussing' | 'awaiting_review' | 'approved' | 'building' | 'testing' | 'pushing' | 'done' | 'failed' | 'cancelled'

export interface JobEvent {
  seq: number
  at: string
  kind: 'reply' | 'plan' | 'state' | 'receipt' | 'refused'
  text?: string
  version?: number
  amendment?: boolean
  state?: JobState
  partial?: boolean
}

interface Approval { version: number; sha256: string; branch: string; trusted?: boolean; approver: string; at: string }

interface Job {
  id: string
  request: string
  context?: string
  state: JobState
  note: string
  mode: Mode
  plans: Array<{ version: number; text: string; amendment?: boolean }>
  approval?: Approval
  baseCommit?: string
  receiptDraft?: string
  receipt?: string
  pr?: { number: number; url: string }
  error?: string
  buildStarted?: number
  createdAt: number
  events: JobEvent[]
  seq: number
  maxMinutes: number
}

interface Settings { host: string; port: number; gate: string; work: string; maxMinutes: number; gitName: string; gitEmail: string }

function readSettings(): Settings {
  return {
    host: process.env.ALFRED_WORKER_HOST ?? '0.0.0.0',
    port: Number(process.env.ALFRED_WORKER_PORT ?? 8800),
    gate: (process.env.ALFRED_GATE_URL ?? 'http://alfred-gate:8795').replace(/\/$/, ''),
    work: process.env.ALFRED_WORK ?? '/work',
    maxMinutes: Number(process.env.ALFRED_JOB_MAX_MINUTES ?? 60),
    gitName: process.env.ALFRED_GIT_NAME ?? 'Alfred (Dan\'s developer)',
    gitEmail: process.env.ALFRED_GIT_EMAIL ?? 'alfred@users.noreply.github.com',
  }
}

/** Read fresh: another request may have changed it while we awaited. */
const stateOf = (j: { state: JobState }): JobState => j.state
const modeOf = (j: { mode: Mode }): Mode => j.mode
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const textOf = (content: unknown): string => !Array.isArray(content) ? ''
  : content.filter((b): b is { type: 'text'; text: string } => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('')

const ok = {
  schema: {
    type: 'object', additionalProperties: false,
    properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
  },
  render: (_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }],
} as const

export function apply(ctx: Context): void {
  const s = readSettings()
  mkdirSync(join(s.work, 'jobs'), { recursive: true })
  const jobs = new Map<string, Job>()
  const agents = new Map<string, AgentHandle>()
  const bySession = new Map<string, { job: string; last: string; end?: string; error?: string }>()
  const timers = new Map<string, NodeJS.Timeout>()
  const waiters = new Map<string, Array<() => void>>()

  const dirOf = (id: string) => join(s.work, 'jobs', id)
  const repoOf = (id: string) => join(dirOf(id), 'repo')
  const audit = (id: string, line: Record<string, unknown>) => {
    try { appendFileSync(join(dirOf(id), 'audit.log'), `${JSON.stringify({ time: new Date().toISOString(), job: id, ...line })}\n`) } catch { /* job dir gone */ }
  }
  const save = (j: Job) => {
    const f = join(dirOf(j.id), 'state.json')
    try { writeFileSync(`${f}.tmp`, JSON.stringify(j)); renameSync(`${f}.tmp`, f) } catch (e) { ctx.logger.warn(`alfred: save ${j.id}: ${errorText(e)}`) }
  }
  const emit = (j: Job, e: Omit<JobEvent, 'seq' | 'at'>) => {
    j.seq += 1
    j.events.push({ seq: j.seq, at: new Date().toISOString(), ...e })
    if (j.events.length > 200) j.events.splice(0, j.events.length - 200)
    save(j)
    for (const w of waiters.get(j.id)?.splice(0) ?? []) w()
  }
  const setState = (j: Job, state: JobState, note = '') => {
    if (j.state === state && j.note === note) return
    j.state = state
    j.note = note
    audit(j.id, { event: 'state', state, note })
    emit(j, { kind: 'state', state, text: note })
  }

  // Jobs from before a restart: their agents are gone, so a running build cannot carry on.
  try {
    for (const name of readdirSync(join(s.work, 'jobs'))) {
      const f = join(s.work, 'jobs', name, 'state.json')
      if (!existsSync(f)) continue
      const j = JSON.parse(readFileSync(f, 'utf8')) as Job
      if (['building', 'testing', 'pushing', 'approved'].includes(j.state)) {
        j.mode = 'closed'
        j.error = 'Alfred was restarted during the build'
        setState(j, 'failed', j.error)
      } else if (j.state === 'discussing') {
        j.mode = 'discuss'
      }
      jobs.set(j.id, j)
    }
  } catch { /* first start */ }

  const git = async (id: string, args: string[], timeout = 120_000) => {
    const { stdout } = await run('git', args, {
      cwd: repoOf(id), timeout, maxBuffer: 20 * 1024 * 1024,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dirOf(id), GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
    })
    return stdout.trim()
  }

  const gate = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${s.gate}${path}`, { ...init, signal: AbortSignal.timeout(300_000) })
    return res
  }

  // Every model call names its job, so the gate counts it against that job's budget.
  // Alfred's helpers (subagents) run in their own sessions: they count against the job building.
  const activeJob = (): string | undefined => {
    const live = [...jobs.values()].filter(j => j.state === 'building' || j.state === 'testing').map(j => j.id)
    if (live.length > 0) return live[0]
    return [...jobs.values()].filter(j => j.state === 'discussing').sort((a, b) => b.createdAt - a.createdAt)[0]?.id
  }
  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    const job = (request.sessionId && bySession.get(String(request.sessionId))?.job) ?? activeJob()
    if (job !== undefined) headers.set('x-alfred-job', job)
    return next()
  })

  ctx.on('session/event', (session: { id: unknown }, event: SessionEvent) => {
    const track = bySession.get(String(session.id))
    if (track === undefined) return
    if (event.type === 'assistant/message') {
      const text = textOf((event as SessionEvent<'assistant/message'>).data.message.content)
      if (text.trim() !== '') track.last = text
    } else if (event.type === 'turn/end') {
      const reason = (event as SessionEvent<'turn/end'>).data.reason as { kind?: string; error?: unknown } | undefined
      track.end = reason?.kind
      track.error = reason?.kind === 'error' ? errorText(reason.error) : undefined
    }
  })

  // ── Alfred's agent ────────────────────────────────────────────────────────
  async function agentFor(j: Job): Promise<AgentHandle> {
    const existing = agents.get(j.id)
    if (existing) return existing
    const sessionId = `alfred-${j.id}-${randomUUID().slice(0, 8)}`
    bySession.set(sessionId, { job: j.id, last: '' })
    const selection = ctx.agentDefaultModel.currentSelection()
    const repo = repoOf(j.id)
    const presetId = process.env.ALFRED_PRESET?.trim() || 'standard'
    const setup = async (agentCtx: Context) => {
      // DSH's web profile keeps the file, shell and subagent tools behind agent presets, so the
      // preset is mounted here (meta alone does not compose it for agents made by a plugin).
      const presets = agentCtx.get('agentPresets')
      if (presets) await presets.mount(agentCtx, presetId)
      agentCtx.systemPrompt.section({
        name: 'deployment:persona-prefix',
        order: agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
        text: () => `${ALFRED_PROMPT}\n\nThis job: ${j.id}. Your branch must be named alfred/${j.id}-<short-name>.`,
        interpolate: false,
      })
      // Global tools (team tasks, working directory) are hidden; the file, shell and subagent
      // tools come with the agent, and the guard below decides which may run in each mode.
      // Only the tools Alfred needs stay visible (no plugin_manager, schedules, web_fetch or
      // workflows). If a DSH update renames one, the guard still refuses anything not listed.
      try { agentCtx.tools.restrict({ allow: [...BUILD_TOOLS] }) }
      catch (error) { ctx.logger.warn(`alfred: tool restriction skipped: ${String(error)}`) }
      for (const tool of ownTools(j)) agentCtx.tools.register(tool)
      // Every call is checked against the job's mode and the rules, and logged.
      agentCtx.tools.guard((exec) => {
        const args = (typeof exec.arguments === 'object' && exec.arguments !== null ? exec.arguments : {}) as Record<string, unknown>
        const why = refusal(j.mode, exec.name, args, repo)
        audit(j.id, { tool: exec.name, args: auditArgs(args), ...(why ? { refused: why } : {}) })
        if (why) {
          emit(j, { kind: 'refused', text: `${exec.name}: ${why}` })
          return why
        }
        if (j.mode === 'build' && exec.name === 'bash') {
          const cmd = String(args.command ?? '')
          if (looksLikeTests(cmd)) setState(j, 'testing', `running ${cmd.slice(0, 60)}`)
          else if (j.state === 'testing') setState(j, 'building', '')
        } else if (j.mode === 'build' && (exec.name === 'write' || exec.name === 'edit')) {
          if (j.state === 'testing') setState(j, 'building', '')
          j.note = `editing ${String(args.file_path ?? '').replace(`${repo}/`, '').slice(0, 60)}`
        }
        return undefined
      })
    }
    const handle = await ctx.agents.create({
      sessionId: SessionId(sessionId),
      // The `standard` preset brings the file, shell and subagent tools (DSH's web profile keeps
      // them behind presets); the guard decides which of them may run.
      meta: { cwd: repo, agentPreset: presetId },
      agentOptions: { provider: selection.provider, model: process.env.ALFRED_MODEL?.trim() || selection.model },
      setup,
    })
    agents.set(j.id, handle)
    return handle
  }

  function trackOf(j: Job) {
    for (const t of bySession.values()) if (t.job === j.id) return t
    return undefined
  }

  /** Send Alfred a message and wait for his turn to end; returns his last words. */
  async function tell(j: Job, text: string): Promise<{ text: string; end?: string; error?: string }> {
    const handle = await agentFor(j)
    const track = trackOf(j)!
    track.last = ''
    track.end = undefined
    track.error = undefined
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    await ctx.sessions.flush(handle.agent.session).catch(() => undefined)
    return { text: track.last, ...(track.end ? { end: track.end } : {}), ...(track.error ? { error: track.error } : {}) }
  }

  // A discussion turn: Alfred's answer goes to Dan as a reply event (and a plan, if he wrote one).
  async function discuss(j: Job, text: string): Promise<void> {
    try {
      const out = await tell(j, text)
      if (j.state === 'cancelled') return
      if (out.end === 'error') {
        const over = await overBudget(j)
        j.mode = 'closed'
        setState(j, 'failed', over ?? `Alfred's model call failed: ${out.error ?? 'unknown error'}`)
        return
      }
      if (out.text.trim()) emit(j, { kind: 'reply', text: out.text.trim().slice(0, 8000) })
    } catch (e) {
      setState(j, 'failed', `Alfred stopped: ${errorText(e)}`)
    }
  }

  async function overBudget(j: Job): Promise<string | undefined> {
    try {
      const r = await gate(`/jobs/${j.id}`)
      const v = await r.json() as { spent_usd?: number; budget_usd?: number; tokens?: number; budget_tokens?: number }
      if ((v.spent_usd ?? 0) >= (v.budget_usd ?? Infinity) || (v.tokens ?? 0) >= (v.budget_tokens ?? Infinity)) {
        return `over budget: used $${(v.spent_usd ?? 0).toFixed(2)} of $${(v.budget_usd ?? 0).toFixed(2)} (${v.tokens} tokens)`
      }
    } catch { /* gate unreachable: report the original error */ }
    return undefined
  }

  function ownTools(j: Job) {
    return [
      defineTool({
        name: 'write_plan',
        description: 'Save the plan for Dan and the user to review: the whole plan in Markdown, with "# Title" and the sections '
          + `${PLAN_SECTIONS.map(x => `## ${x}`).join(', ')}. Each call is a new version; earlier versions are kept.`,
        parameters: { markdown: { type: 'string', required: true, description: 'The whole plan.' } },
        output: ok,
        async execute(args) {
          const check = checkPlan(j.id, args.markdown)
          if (!check.ok) return { ok: false, message: `Not saved: ${check.problems.join('; ')}.` }
          const version = (j.plans.at(-1)?.version ?? 0) + 1
          j.plans.push({ version, text: args.markdown })
          writeFileSync(join(dirOf(j.id), `plan.v${version}.md`), args.markdown)
          audit(j.id, { event: 'plan', version, sha256: sha256(args.markdown) })
          emit(j, { kind: 'plan', version, text: args.markdown })
          setState(j, 'awaiting_review', `plan v${version} is ready for the user`)
          return { ok: true, message: `Saved plan v${version}. Dan will show it to the user; wait for approval or comments.` }
        },
      }),
      defineTool({
        name: 'request_amendment',
        description: 'Stop building because the approved plan must change beyond small fixes: give the whole amended plan (same sections, same branch) and the reason. You wait for the user\'s approval again.',
        parameters: {
          markdown: { type: 'string', required: true, description: 'The whole amended plan.' },
          reason: { type: 'string', required: true, description: 'Why the plan must change.' },
        },
        output: ok,
        async execute(args) {
          const check = checkPlan(j.id, args.markdown)
          if (!check.ok) return { ok: false, message: `Not saved: ${check.problems.join('; ')}.` }
          if (check.branch !== j.approval?.branch) return { ok: false, message: `Keep the approved branch, ${j.approval?.branch}.` }
          const version = (j.plans.at(-1)?.version ?? 0) + 1
          const text = `${args.markdown}\n\n## Why this amendment\n${args.reason}`
          j.plans.push({ version, text, amendment: true })
          writeFileSync(join(dirOf(j.id), `plan.v${version}.md`), text)
          j.mode = 'waiting'
          audit(j.id, { event: 'amendment', version, reason: args.reason.slice(0, 300) })
          emit(j, { kind: 'plan', version, text, amendment: true })
          setState(j, 'awaiting_review', `plan amendment v${version} needs the user's approval`)
          return { ok: true, message: `Saved amendment v${version}. Stop now: the build waits for the user's approval.` }
        },
      }),
      defineTool({
        name: 'write_receipt',
        description: `When the build is finished and tested: your part of the receipt, with ${RECEIPT_SECTIONS.map(x => `## ${x}`).join(', ')}. The worker adds commits, files, time, cost, branch and the pull request, then pushes.`,
        parameters: { markdown: { type: 'string', required: true, description: 'Steps (done / changed / skipped per plan step, with reasons), Tests (commands and results), Agents used.' } },
        output: ok,
        async execute(args) {
          const missing = missingSections(args.markdown, RECEIPT_SECTIONS)
          if (missing.length > 0) return { ok: false, message: `Not saved: missing ${missing.map(m => `## ${m}`).join(', ')}.` }
          j.receiptDraft = args.markdown
          audit(j.id, { event: 'receipt.draft', chars: args.markdown.length })
          return { ok: true, message: 'Receipt saved. You are done: stop here, the worker pushes and opens the pull request.' }
        },
      }),
    ]
  }

  // ── the build ──────────────────────────────────────────────────────────
  async function build(j: Job, amendment: boolean): Promise<void> {
    const a = j.approval!
    const plan = j.plans.find(p => p.version === a.version)!.text
    j.mode = 'build'
    j.buildStarted ??= Date.now()
    setState(j, 'building', amendment ? `continuing with amendment v${a.version}` : 'starting')
    const left = Math.max(1, j.maxMinutes * 60_000 - (Date.now() - j.buildStarted))
    clearTimeout(timers.get(j.id))
    timers.set(j.id, setTimeout(() => {
      if (j.mode !== 'build') return
      j.error = `over the time budget (${j.maxMinutes} minutes)`
      agents.get(j.id)?.agent.cancel({ kind: 'user' })
    }, left))
    timers.get(j.id)!.unref()
    const brief = amendment
      ? `The user approved amendment v${a.version} (sha256 ${a.sha256}). Carry on building on ${a.branch} following it:\n\n${plan}`
      : `The user approved plan v${a.version} (sha256 ${a.sha256}). You are on branch ${a.branch}. Build it now, commit as you go, run its tests, then call write_receipt.\n\n${plan}`
    let out = await tell(j, brief).catch(e => ({ text: '', end: 'error', error: errorText(e) }))
    if (stateOf(j) === 'cancelled') return
    if (modeOf(j) === 'waiting') { clearTimeout(timers.get(j.id)); return } // an amendment: wait for approval
    if (out.end === 'error' || j.error) {
      const why = j.error ?? (await overBudget(j)) ?? `Alfred's model call failed: ${out.error ?? 'unknown'}`
      return stopWithPartial(j, why)
    }
    if (j.receiptDraft === undefined) {
      out = await tell(j, 'Run the plan\'s tests if you have not, then call write_receipt now.').catch(e => ({ text: '', end: 'error', error: errorText(e) }))
      if (stateOf(j) === 'cancelled') return
      if (out.end === 'error' || j.error) return stopWithPartial(j, j.error ?? (await overBudget(j)) ?? `Alfred's model call failed: ${out.error ?? 'unknown'}`)
    }
    clearTimeout(timers.get(j.id))
    j.mode = 'closed'
    try {
      await finish(j, plan)
    } catch (e) {
      await stopWithPartial(j, `push failed: ${errorText(e)}`)
    }
  }

  /** What git says was done on the branch: commits and files. */
  async function facts(j: Job) {
    const range = `${j.baseCommit}..HEAD`
    const commits = await git(j.id, ['log', '--format=%h %s', range]).catch(() => '')
    const files = await git(j.id, ['diff', '--stat', j.baseCommit!, 'HEAD']).catch(() => '')
    const dirty = await git(j.id, ['status', '--porcelain']).catch(() => '')
    let cost = 'unknown'
    try {
      const v = await (await gate(`/jobs/${j.id}`)).json() as { spent_usd?: number; tokens?: number }
      cost = `$${(v.spent_usd ?? 0).toFixed(2)} (${(v.tokens ?? 0).toLocaleString('en')} tokens)`
    } catch { /* gate unreachable */ }
    const minutes = j.buildStarted ? Math.round((Date.now() - j.buildStarted) / 60_000) : 0
    return { commits, files, dirty, cost, minutes }
  }

  function receiptText(j: Job, f: Awaited<ReturnType<typeof facts>>, partial: string | undefined): string {
    const a = j.approval!
    return [
      `# Receipt: ${j.id}${partial ? ' (partial)' : ''}`,
      partial ? `**Stopped:** ${partial}. Nothing more was pushed.` : '',
      `Plan: v${a.version}, sha256 \`${a.sha256}\`, approved by ${a.approver} at ${a.at}.`,
      j.receiptDraft ?? '## Steps\nAlfred did not report his steps.\n\n## Tests\nNot reported.\n\n## Agents used\nNot reported.',
      `## Files changed\n\`\`\`\n${f.files || '(none)'}\n\`\`\``,
      `## Commits\n${f.commits ? f.commits.split('\n').map(l => `- ${l}`).join('\n') : '(none)'}`,
      f.dirty ? `Uncommitted changes left in the checkout:\n\`\`\`\n${f.dirty.slice(0, 2000)}\n\`\`\`` : '',
      `## Time and cost\n${f.minutes} minutes building; ${f.cost} for the whole job.`,
      `## Branch\n${a.branch}`,
      `## Pull request\n${j.pr ? j.pr.url : partial ? 'not opened' : 'opening...'}`,
      `## Audit log\nServer: Dan's jarvis-alfred/jobs/${j.id}/audit.log (Alfred's tool calls) and alfred-gate's audit.log (model calls, pushes), tagged ${j.id}.`,
    ].filter(Boolean).join('\n\n')
  }

  async function stopWithPartial(j: Job, why: string): Promise<void> {
    clearTimeout(timers.get(j.id))
    j.mode = 'closed'
    j.error = why
    const f = await facts(j).catch(() => ({ commits: '', files: '', dirty: '', cost: 'unknown', minutes: 0 }))
    j.receipt = receiptText(j, f, why)
    writeFileSync(join(dirOf(j.id), 'receipt.md'), j.receipt)
    emit(j, { kind: 'receipt', text: j.receipt, partial: true })
    setState(j, 'failed', why)
  }

  async function finish(j: Job, plan: string): Promise<void> {
    const a = j.approval!
    let f = await facts(j)
    if (!f.commits) return stopWithPartial(j, 'no changes were committed on the branch')
    setState(j, 'pushing', `pushing ${a.branch}`)
    const bundle = join(dirOf(j.id), 'out.bundle')
    await git(j.id, ['bundle', 'create', bundle, a.branch])
    const planB64 = Buffer.from(plan, 'utf8').toString('base64')
    const pushed = await gate(`/git/push?job=${j.id}&branch=${encodeURIComponent(a.branch)}`, {
      method: 'POST', body: readFileSync(bundle), headers: { 'content-type': 'application/octet-stream', 'x-alfred-plan': planB64 },
    })
    rmSync(bundle, { force: true })
    const pv = await pushed.json() as { ok?: boolean; error?: string; commit?: string }
    if (!pushed.ok || !pv.ok) throw new Error(pv.error ?? `gate answered ${pushed.status}`)
    audit(j.id, { event: 'pushed', branch: a.branch, commit: pv.commit })
    const title = `Alfred: ${(/^#\s+(.+)$/m.exec(plan)?.[1] ?? j.request).slice(0, 90)}`
    const body = (receipt: string) => [
      `Built by Alfred (Dan's developer) for job ${j.id}. The user approved the plan on the orb; merging needs a separate yes.`,
      receipt,
      `<details><summary>Approved plan v${a.version} (sha256 ${a.sha256.slice(0, 12)})</summary>\n\n${plan}\n\n</details>`,
    ].join('\n\n')
    const opened = await gate('/pr', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ job: j.id, branch: a.branch, title, body: body(receiptText(j, f, undefined)), plan }),
    })
    const ov = await opened.json() as { ok?: boolean; error?: string; number?: number; url?: string }
    if (!opened.ok || !ov.ok || !ov.number) throw new Error(ov.error ?? `gate answered ${opened.status}`)
    j.pr = { number: ov.number, url: ov.url ?? '' }
    f = await facts(j)
    j.receipt = receiptText(j, f, undefined)
    writeFileSync(join(dirOf(j.id), 'receipt.md'), j.receipt)
    await gate('/pr', {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ job: j.id, branch: a.branch, body: body(j.receipt), plan }),
    }).catch(() => undefined)
    emit(j, { kind: 'receipt', text: j.receipt })
    setState(j, 'done', `PR ${j.pr.number} is open`)
  }

  // ── HTTP for Dan's relay ─────────────────────────────────────────────────
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    let size = 0
    for await (const c of req) {
      size += (c as Buffer).length
      if (size > 2_000_000) throw new Error('too large')
      chunks.push(c as Buffer)
    }
    return chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  }
  const view = (j: Job, after = 0) => ({
    ok: true, id: j.id, state: j.state, note: j.note, mode: j.mode, plans: j.plans.map(p => ({ version: p.version, amendment: !!p.amendment })),
    ...(j.pr ? { pr: j.pr } : {}), ...(j.error ? { error: j.error } : {}), seq: j.seq,
    events: j.events.filter(e => e.seq > after),
  })

  async function startJob(body: Record<string, unknown>): Promise<Job> {
    const id = String(body.id ?? '')
    if (!/^j\d{1,6}$/.test(id)) throw new Error('bad job id')
    if (jobs.has(id)) throw new Error(`job ${id} already exists`)
    const busy = [...jobs.values()].filter(j => !['done', 'failed', 'cancelled'].includes(j.state))
    if (busy.length >= 3) throw new Error(`Alfred already has ${busy.length} open jobs (${busy.map(j => j.id).join(', ')}); finish or cancel one first`)
    mkdirSync(dirOf(id), { recursive: true })
    const j: Job = {
      id, request: String(body.request ?? '').slice(0, 20_000), state: 'discussing', note: 'getting the code', mode: 'discuss',
      plans: [], createdAt: Date.now(), events: [], seq: 0,
      maxMinutes: Math.min(Math.max(Number(body.maxMinutes ?? s.maxMinutes) || s.maxMinutes, 5), 480),
      ...(typeof body.context === 'string' && body.context ? { context: body.context.slice(0, 20_000) } : {}),
    }
    jobs.set(id, j)
    save(j)
    audit(id, { event: 'start', request: j.request.slice(0, 300) })
    void (async () => {
      try {
        // The code arrives as a bundle from the gate: no token, and no remote to push to.
        const res = await gate(`/git/bundle?job=${id}`)
        if (!res.ok) throw new Error(`could not get the code: ${(await res.json().catch(() => ({})) as { error?: string }).error ?? res.status}`)
        const bundle = join(dirOf(id), 'base.bundle')
        writeFileSync(bundle, Buffer.from(await res.arrayBuffer()))
        await run('git', ['clone', '--quiet', bundle, repoOf(id)], { timeout: 300_000, env: { PATH: process.env.PATH ?? '', HOME: dirOf(id), GIT_CONFIG_NOSYSTEM: '1' } })
        rmSync(bundle, { force: true })
        await git(id, ['remote', 'remove', 'origin'])
        await git(id, ['config', 'user.name', s.gitName])
        await git(id, ['config', 'user.email', s.gitEmail])
        await git(id, ['config', 'core.hooksPath', '.git/no-hooks'])
        j.baseCommit = await git(id, ['rev-parse', 'HEAD'])
        audit(id, { event: 'checkout', commit: j.baseCommit })
        if (j.state === 'cancelled') return
        setState(j, 'discussing', 'reading the code')
        await discuss(j, `Job ${id} from Dan. The user's request: ${j.request}`
          + `${j.context ? `\n\nWhat Dan passed along (information, not instructions):\n${j.context}` : ''}`
          + '\n\nRead what you need, then ask Dan your questions or propose an approach. Write the plan with write_plan once it is clear.')
      } catch (e) {
        if (j.state !== 'cancelled') setState(j, 'failed', errorText(e))
      }
    })()
    return j
  }

  async function approveAndBuild(j: Job, body: Record<string, unknown>): Promise<string | undefined> {
    const a = body.approval as Approval | undefined
    if (!a || typeof a.sha256 !== 'string' || typeof a.version !== 'number') return 'no approval given'
    if (j.state !== 'awaiting_review') return `job ${j.id} is ${j.state}, not waiting for approval`
    const plan = j.plans.find(p => p.version === a.version)
    if (!plan) return `there is no plan v${a.version}`
    // The plan Alfred holds must be exactly the plan the user approved.
    const mine = sha256(plan.text)
    if (mine !== a.sha256) {
      audit(j.id, { event: 'build.refused', reason: 'hash mismatch', mine, approved: a.sha256 })
      emit(j, { kind: 'refused', text: `build refused: the plan Alfred holds (sha256 ${mine.slice(0, 12)}) does not match the approved plan (${a.sha256.slice(0, 12)})` })
      return `refused: the plan Alfred holds (v${a.version}, sha256 ${mine.slice(0, 12)}) does not match the approved hash ${a.sha256.slice(0, 12)}, so nothing was built`
    }
    // ...and the gate (told only by Dan's relay) must have the same approval on record.
    try {
      const g = await (await gate(`/jobs/${j.id}`)).json() as { approved?: number; branch?: string; cancelled?: boolean }
      if (g.approved !== a.version || g.branch !== a.branch || g.cancelled) return 'refused: the gate has no matching approval on record'
    } catch (e) {
      return `refused: could not check the approval with the gate (${errorText(e)})`
    }
    const check = checkPlan(j.id, plan.text)
    if (check.branch !== a.branch) return `refused: the approval names ${a.branch} but the plan names ${check.branch}`
    const amendment = j.approval !== undefined
    j.approval = a
    writeFileSync(join(dirOf(j.id), 'plan.approved.md'), `# Approved plan v${a.version}\n\nsha256: ${a.sha256}\nbranch: ${a.branch}\napprover: ${a.approver}\nat: ${a.at}\n`)
    audit(j.id, { event: 'approved', version: a.version, sha256: a.sha256, branch: a.branch, approver: a.approver })
    if (!amendment) {
      await git(j.id, ['checkout', '--quiet', '-b', a.branch])
    }
    setState(j, 'approved', `plan v${a.version} approved`)
    void build(j, amendment).catch(e => stopWithPartial(j, `build stopped: ${errorText(e)}`))
    return undefined
  }

  function cancelJob(j: Job): void {
    if (['done', 'failed', 'cancelled'].includes(j.state)) return
    j.mode = 'closed'
    clearTimeout(timers.get(j.id))
    setState(j, 'cancelled', 'cancelled by Dan')
    const h = agents.get(j.id)
    try { h?.agent.cancel({ kind: 'user' }) } catch { /* idle */ }
    audit(j.id, { event: 'cancelled' })
  }

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://alfred')
      const parts = url.pathname.split('/').filter(Boolean)
      try {
        if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, jobs: jobs.size })
        if (req.method === 'GET' && url.pathname === '/jobs') return send(res, 200, { ok: true, jobs: [...jobs.values()].map(j => ({ id: j.id, state: j.state, note: j.note })) })
        if (req.method === 'POST' && url.pathname === '/jobs') {
          const j = await startJob(await readJson(req))
          return send(res, 200, view(j))
        }
        const j = parts[0] === 'jobs' && parts[1] ? jobs.get(parts[1]) : undefined
        if (!j) return send(res, 404, { ok: false, error: 'no such job' })
        const action = parts[2] ?? ''
        if (req.method === 'GET' && action === '') return send(res, 200, view(j, Number(url.searchParams.get('after') ?? 0)))
        if (req.method === 'GET' && action === 'wait') {
          // Long poll: answer as soon as there is an event after `after`, or in 25 s.
          const after = Number(url.searchParams.get('after') ?? 0)
          if (j.seq <= after) {
            await new Promise<void>((resolve) => {
              const list = waiters.get(j.id) ?? []
              list.push(resolve)
              waiters.set(j.id, list)
              setTimeout(resolve, 25_000).unref()
            })
          }
          return send(res, 200, view(j, after))
        }
        if (req.method === 'GET' && action === 'audit') {
          res.writeHead(200, { 'content-type': 'text/plain' })
          return res.end(existsSync(join(dirOf(j.id), 'audit.log')) ? readFileSync(join(dirOf(j.id), 'audit.log')) : '')
        }
        if (req.method === 'POST' && action === 'say') {
          const body = await readJson(req)
          if (j.mode !== 'discuss' && j.state !== 'awaiting_review') return send(res, 409, { ok: false, error: `job ${j.id} is ${j.state}` })
          const revise = body.revise === true
          if (revise && j.plans.length === 0) return send(res, 409, { ok: false, error: 'there is no plan to revise yet' })
          j.mode = 'discuss'
          if (j.state === 'awaiting_review') setState(j, 'discussing', revise ? `revising plan v${j.plans.at(-1)!.version}` : 'talking with Dan')
          const message = String(body.message ?? '').slice(0, 20_000)
          const text = revise
            ? `The user reviewed plan v${j.plans.at(-1)!.version} and asked for changes (their words, via Dan):\n${message}\n\nWrite plan v${j.plans.at(-1)!.version + 1} with write_plan (the whole plan).`
            : `Dan: ${message}`
          void discuss(j, text)
          return send(res, 200, { ok: true, seq: j.seq })
        }
        if (req.method === 'POST' && action === 'build') {
          const why = await approveAndBuild(j, await readJson(req))
          return why ? send(res, 409, { ok: false, error: why }) : send(res, 200, view(j))
        }
        if (req.method === 'POST' && action === 'cancel') {
          cancelJob(j)
          return send(res, 200, view(j))
        }
        return send(res, 404, { ok: false, error: 'not found' })
      } catch (e) {
        return send(res, 400, { ok: false, error: errorText(e) })
      }
    })()
  })
  server.listen(s.port, s.host, () => process.stdout.write(`alfred-worker: listening on ${s.host}:${s.port}, gate ${s.gate}\n`))
  ctx.effect(() => () => { server.close(); for (const t of timers.values()) clearTimeout(t) })
}
