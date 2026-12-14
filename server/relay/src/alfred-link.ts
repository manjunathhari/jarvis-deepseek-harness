/**
 * Dan's side of Alfred (docs/alfred.md): the alfred_* tools, the orb cards for
 * approving a plan and for merging, and the watcher that turns Alfred's progress
 * into "[alfred update]" lines for Dan.
 *
 * Alfred himself runs in his own container (server/alfred) and is reached over the
 * private `alfred` network: the worker (ALFRED_URL) for the job itself, and
 * alfred-gate (ALFRED_GATE_URL) for budgets, approvals, cancels and merges, which
 * the gate accepts only from here (ALFRED_SECRET; Alfred's container never has it).
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import {
  ENDED, JobStore, alfredOff, askKey, isLiveCheck, noticeLine, openDuplicate, planBranch, planBudgetUsd, planModelName, planTitle, readAlfredSettings, sha256, statusLine,
  type AlfredJob, type AlfredSettings, type JobState, type PlanCost,
} from './alfred.ts'
import type { ArtifactStore } from './artifacts.js'
import { BOARD_TITLE, cleanBoard, planCostLabel, renderJobsBoard } from './alfred-board.ts'
import { auditAnswer, type GateAnswer } from './alfred-audit.ts'
import { failureEntry, isLasting, readFailure, readProbe, type ModelFailure, type ProbeResult } from './alfred-model.ts'
import type { ErrorInput } from './errors.js'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface AlfredHost {
  ctx: Context
  dshHome: string
  artifacts: ArtifactStore
  /** True for Dan's own agent: only Dan may drive Alfred. */
  isDan(agent: unknown): boolean
  /** The device that asked for the current turn: the approver's name, and where updates go. */
  asker(): { device: string } | undefined
  /** The user's request running now, and the conversation (docs/conversations.md). */
  requestId?(): string | undefined
  conversation?(): string
  /** A line for Dan's next turn (or a turn of his own when idle). */
  notify(line: string, owner: unknown): void
  /**
   * Something the user should hear about on the phone even with the app in the background
   * (docs/notifications.md): a question, a plan, a failure, a pull request. `ref` makes the
   * event repeat exactly, so the same thing is only ever sent once.
   */
  phone(event: { id: string; what: 'question' | 'plan' | 'failed' | 'pr' | 'done'; ref: string; line: string }): void
  /** Show an artifact (update its window, or open one); with onlyIfOpen a closed one stays closed. */
  show?(artifactId: string, onlyIfOpen: boolean): Promise<{ ok: boolean; error?: string }>
  /** The user's time zone, for the Jobs dashboard's clock and "today". */
  timeZone?(): string
  /** File an entry in the error book (absent or a no-op when the book is off). */
  reportError?(entry: ErrorInput): void
}

export interface AlfredRuntime {
  store: JobStore
  settings: AlfredSettings
  /** Open a job (what alfred_start does), e.g. for an idea of Jeeves's the user approved. */
  open(request: string, context: string | undefined, owner: unknown): Promise<{ ok: boolean; message: string; jobId?: string }>
  /**
   * A read-only question to Alfred (Jeeves's alfred_ask): one answer, never a plan or a
   * build. With plugin (github:owner/repo#<commit>), Alfred reads that exact commit's source.
   */
  ask(question: string, opts: { plugin?: string; context?: string; budgetUsd: number; timeoutMs?: number }): Promise<{ ok: boolean; id: string; answer: string }>
  /** One minimal model call through the gate (health_check's alfred.model). */
  probeModel(): Promise<ProbeResult>
  /** A GET for the board (Sightglass): the worker's /resources, the gate's /board/* reads. */
  read(which: 'worker' | 'gate', path: string, timeoutMs?: number): Promise<{ status: number; body: Record<string, unknown> }>
}

interface WorkerEvent {
  seq: number
  kind: 'reply' | 'plan' | 'state' | 'receipt' | 'refused' | 'question' | 'progress'
  board?: unknown
  text?: string
  version?: number
  amendment?: boolean
  state?: JobState
  partial?: boolean
  /** With kind receipt: the approved plan changed nothing in the repository; the job is done, with no pull request. */
  noChange?: boolean
  /** With kind plan: what the discussion had cost when the plan was written (the gate's count). */
  cost?: PlanCost
}

interface WorkerView {
  ok: boolean; state?: JobState; note?: string; seq?: number; events?: WorkerEvent[]; error?: string; pr?: { number: number; url: string }
  planCost?: PlanCost
}

const ok = {
  schema: {
    type: 'object', additionalProperties: false,
    properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
  },
  render: (_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }],
} as const

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

export function startAlfred(host: AlfredHost): AlfredRuntime | undefined {
  const { ctx } = host
  const s = readAlfredSettings(host.dshHome)
  const off = alfredOff(s)
  if (off !== undefined) {
    ctx.logger.info(`jarvis-relay: Alfred is off (${off})`)
    return undefined
  }
  const store = new JobStore(s.dir)
  const owners = new Map<string, unknown>()
  /** alfred_say waits here for Alfred's answer, so it is not announced twice. */
  const sayWaiters = new Map<string, (e: WorkerEvent) => void>()
  const watching = new Set<string>()

  const call = async (base: string, path: string, init: RequestInit & { relay?: boolean } = {}, timeoutMs = 30_000): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (init.relay) headers.authorization = `Bearer ${s.secret}`
    const res = await fetch(`${base}${path}`, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) })
    const body = await res.json().catch(() => ({})) as Record<string, unknown>
    return { status: res.status, body }
  }
  const worker = (path: string, init: RequestInit = {}, timeoutMs?: number) => call(s.workerUrl, path, init, timeoutMs)
  const gate = (path: string, init: RequestInit = {}, timeoutMs?: number) => call(s.gateUrl, path, { ...init, relay: true }, timeoutMs)

  const say = (j: AlfredJob, what: string) => host.notify(noticeLine(j, what), owners.get(j.id))

  // ── Alfred's model: probed before any job opens, and every failure filed in the error book ──
  const book = (f: ModelFailure, where: 'start' | 'job' | 'ask' | 'health', job?: string) => {
    try { host.reportError?.(failureEntry(f, where, job)) } catch (e) { ctx.logger.warn(`jarvis-relay: error book: ${errorText(e)}`) }
  }
  async function probeModel(where: 'start' | 'ask' | 'health'): Promise<ProbeResult> {
    let r: ProbeResult
    try {
      const g = await gate('/model/probe', { method: 'POST', body: '{}' }, 25_000)
      r = readProbe(g.status, g.body)
    } catch (e) {
      r = { ok: false, line: `cannot reach Alfred's gate (${errorText(e)})` }
    }
    if (!r.ok) {
      ctx.logger.warn(`jarvis-relay: Alfred's model probe failed: ${r.line}`)
      if (r.failure) book(r.failure, where)
    }
    return r
  }
  /** After a job or ask stops: if the gate saw its model call fail, file that (once per job). */
  const booked = new Set<string>()
  async function bookJobFailure(id: string, where: 'job' | 'ask'): Promise<string | undefined> {
    if (booked.has(id)) return undefined
    const g = await gate(`/jobs/${id}`, {}, 5_000).catch(() => undefined)
    const f = g?.status === 200 ? readFailure(g.body.model_failure) : undefined
    if (f === undefined) return undefined
    booked.add(id)
    book(f, where, id)
    return `${f.provider} ${f.http_status || 'unreachable'}`
  }

  /**
   * A job that ended failed goes into the error book once: as the model's failure when the
   * gate has one (bookJobFailure), else as alfred.job.failed with why it stopped (tests,
   * checks, Alfred unreachable), so every failed job is in the book.
   */
  async function noteFailed(j: AlfredJob): Promise<void> {
    if (booked.has(j.id)) return
    const model = await bookJobFailure(j.id, 'job').catch(() => undefined)
    if (model !== undefined || booked.has(j.id)) return
    // The request stays in the detail (the panel shows only the message).
    const what = j.request.replace(/\s+/g, ' ').slice(0, 200)
    try {
      host.reportError?.({ source: 'alfred', device: 'server', severity: 'error', kind: 'alfred.job.failed', message: `${j.id} stopped: ${j.note || 'no reason given'}`, detail: `request: ${what}` })
      booked.add(j.id) // only once it is kept: a failed write does not count as booked
    } catch (e) { ctx.logger.warn(`jarvis-relay: error book: ${errorText(e)}`) }
  }

  const setState = (j: AlfredJob, state: JobState, note: string) => {
    const before = j.state
    j.state = state
    j.note = note
    store.save(j)
    if (state === 'failed' && before !== 'failed') {
      void noteFailed(j)
      // A job that died is one of the Alfred moments worth a buzz (docs/notifications.md);
      // every path to 'failed' comes through here, so none is missed and none is sent twice.
      // An ask (q<N>, a read-only source check for Jeeves) is not a job the user is waiting on.
      if (!j.id.startsWith('q')) host.phone({ id: j.id, what: 'failed', ref: 'failed', line: `Stopped: ${note || 'see the receipt'}.` })
    }
  }

  /** The job's plan artifact: one per job, a version per plan version. */
  const showPlan = (j: AlfredJob, version: number, text: string): string => {
    const title = `Alfred plan ${j.id} v${version}: ${planTitle(text)}`.slice(0, 60)
    if (j.planArtifact && host.artifacts.get(j.planArtifact)) host.artifacts.update(j.planArtifact, text, title, undefined, j.askedIn ?? null)
    else j.planArtifact = host.artifacts.create('markdown', title, text, undefined, undefined, undefined, j.conversationId, j.askedIn ?? '').artifactId
    store.save(j)
    return j.planArtifact
  }

  // ── the Jobs dashboard: one html artifact, refreshed in place while it is open ──
  const boardFile = join(s.dir, 'board.json')
  let boardId: string | undefined = (() => { try { return String(JSON.parse(readFileSync(boardFile, 'utf8')).artifactId ?? '') || undefined } catch { return undefined } })()
  let boardTimer: NodeJS.Timeout | undefined
  const spendChecked = new Set<string>()
  /** Money per job from the gate: every refresh while a job runs, once after it ends. */
  async function refreshSpend(): Promise<void> {
    await Promise.all(store.all().filter(j => !j.id.startsWith('q')).slice(0, 40).map(async j => {
      if (ENDED.has(j.state) && spendChecked.has(j.id)) return
      const g = await gate(`/jobs/${j.id}`, {}, 5_000).catch(() => undefined)
      if (g?.status !== 200) return
      j.spentUsd = Number(g.body.spent_usd ?? 0)
      j.budgetUsd = Number(g.body.budget_usd ?? 0)
      store.saveQuiet(j)
      if (ENDED.has(j.state)) spendChecked.add(j.id)
    }))
  }
  async function renderBoard(open: boolean): Promise<{ ok: boolean; error?: string }> {
    await refreshSpend()
    const html = renderJobsBoard(store.all(), { now: Date.now(), timeZone: host.timeZone?.() ?? 'Asia/Kolkata' })
    if (boardId === undefined || !host.artifacts.get(boardId)) {
      if (!open) return { ok: false, error: 'no dashboard yet' }
      // One board for every job: it belongs to no single request.
      boardId = host.artifacts.create('html', BOARD_TITLE, html, undefined, undefined, undefined, undefined, '').artifactId
      try { writeFileSync(boardFile, JSON.stringify({ artifactId: boardId })) } catch { /* shown anyway */ }
    } else {
      host.artifacts.replace(boardId, html, BOARD_TITLE)
    }
    return host.show ? host.show(boardId, !open) : { ok: false, error: 'no screen' }
  }
  /** A job changed: refresh the dashboard soon (at most every 2 s), only if it is open. */
  function boardChanged(): void {
    if (boardId === undefined || boardTimer !== undefined) return
    boardTimer = setTimeout(() => {
      boardTimer = undefined
      renderBoard(false).catch(err => ctx.logger.warn(`jarvis-relay: Alfred dashboard: ${errorText(err)}`))
    }, 2_000)
    boardTimer.unref?.()
  }
  store.onSave(boardChanged)

  async function take(j: AlfredJob, e: WorkerEvent): Promise<void> {
    if (e.seq <= j.seq) return
    j.seq = e.seq
    switch (e.kind) {
      case 'reply': {
        const waiter = sayWaiters.get(j.id)
        if (waiter) { sayWaiters.delete(j.id); waiter(e) } else say(j, `Alfred says: ${(e.text ?? '').slice(0, 1500)}`)
        break
      }
      case 'plan': {
        const version = e.version ?? 0
        store.savePlan(j, version, e.text ?? '', !!e.amendment)
        const art = showPlan(j, version, e.text ?? '')
        if (e.cost) j.planCost = e.cost
        setState(j, 'awaiting_review', `plan v${version}${e.amendment ? ' (amendment)' : ''} is ready for the user`)
        store.audit(j, { event: 'plan', version, sha256: sha256(e.text ?? ''), amendment: !!e.amendment, ...(e.cost ? { planTokens: e.cost.tokens, planUsd: e.cost.usd, planMinutes: e.cost.minutes } : {}) })
        const cost = e.cost ? ` (${planCostLabel(e.cost)})` : ''
        const line = e.amendment
          ? `Alfred stopped the build: the plan must change. Amendment v${version} is artifact ${art}; show it (get_artifact show true), explain why, and ask the user to approve it (alfred_approve version ${version}) or cancel.`
          : `plan v${version} "${planTitle(e.text ?? '')}" is ready${cost}: artifact ${art}. Show it (get_artifact show true) and ask the user to approve, change or reject it.`
        const waiter = sayWaiters.get(j.id)
        if (waiter) { sayWaiters.delete(j.id); waiter({ ...e, text: line }) } else say(j, line)
        // A plan waiting for the user's OK is one of the few things worth a buzz.
        host.phone({
          id: j.id, what: 'plan', ref: `v${version}`,
          line: `Plan v${version} "${planTitle(e.text ?? '')}" is waiting for your OK.`,
        })
        break
      }
      case 'state': {
        const state = e.state ?? j.state
        const before = j.state
        // A plan's own event sets awaiting_review; a done comes with its receipt.
        // ... and a "checking" (PR open, checks running) comes with its receipt too.
        if (state === 'awaiting_review' || state === 'checking' || (state === 'done' && j.state !== 'done')) { j.note = e.text ?? j.note; store.save(j); break }
        setState(j, state, e.text ?? '')
        store.audit(j, { event: 'state', state, note: e.text })
        if (state !== before && (state === 'building' || state === 'failed' || state === 'cancelled')) {
          say(j, state === 'building' ? `Alfred started building (${e.text || 'on the approved branch'}).`
            : state === 'failed' ? `the job stopped: ${e.text}.${j.receiptArtifact ? ` Partial receipt: artifact ${j.receiptArtifact}.` : ''}`
              : 'the job is cancelled.')
          // A job that died with a reason is one of the three Alfred states worth a buzz.
        }
        if (state === 'testing' && before !== 'testing') say(j, `Alfred is running the tests (${e.text}).`)
        break
      }
      case 'receipt': {
        store.saveReceipt(j, e.text ?? '')
        const title = `Alfred receipt ${j.id}${e.partial ? ' (partial)' : ''}`
        if (j.receiptArtifact && host.artifacts.get(j.receiptArtifact)) host.artifacts.update(j.receiptArtifact, e.text ?? '', title, undefined, j.askedIn ?? null)
        else j.receiptArtifact = host.artifacts.create('markdown', title, e.text ?? '', undefined, undefined, undefined, j.conversationId, j.askedIn ?? '').artifactId
        j.receiptPartial = !!e.partial
        store.save(j)
        if (!e.partial && e.noChange) {
          // A measurement or investigation: the receipt is the result. Nothing to push, no checks to wait for.
          setState(j, 'done', 'finished with no repository changes, as the plan said')
          store.audit(j, { event: 'state', state: 'done', note: 'no repository changes' })
          say(j, `Job done: the plan changes nothing in the repository, so there is no pull request and nothing to merge. The result is in the receipt: artifact ${j.receiptArtifact}; show it (get_artifact show true).`)
          host.phone({ id: j.id, what: 'done', ref: 'receipt', line: `Alfred finished ${j.id}: the result is in his receipt.` })
        } else if (!e.partial) {
          const view = await worker(`/jobs/${j.id}`).catch(() => undefined)
          const pr = view?.body.pr as { number: number; url: string } | undefined
          if (pr) j.pr = pr
          setState(j, 'checking', pr ? `PR ${pr.number} is open; waiting for GitHub's checks` : 'waiting for checks')
          const tests = /##\s*Tests\s*\n([\s\S]*?)(\n##|$)/.exec(e.text ?? '')?.[1]?.trim().split('\n')[0]?.slice(0, 160) ?? ''
          j.testsLine = tests
          say(j, `${(j.ciRounds ?? 0) > 0 ? 'Alfred pushed a fix for the checks.' : `PR ${pr?.number} is open: ${pr?.url}.`} Tests: ${tests || 'see the receipt'}; review done. Waiting for GitHub's checks before calling it done. Receipt: artifact ${j.receiptArtifact}.`)
          // The pull request the user was waiting for: worth one buzz, not a running commentary.
          if (pr) host.phone({ id: j.id, what: 'pr', ref: String(pr.number), line: `PR ${pr.number} is open: ${pr.url}. Tests: ${tests || 'see the receipt'}.` })
          void checkLoop(j)
        }
        break
      }
      case 'question': {
        j.question = (e.text ?? '').slice(0, 2000)
        store.audit(j, { event: 'question', chars: j.question.length })
        say(j, `Alfred has a question while building: "${j.question}" Answer it from what you know, or ask the user (in one plain line) and pass on their words; then send the answer with alfred_answer. He waits up to 20 minutes.`)
        host.phone({ id: j.id, what: 'question', ref: String(e.seq), line: j.question })
        break
      }
      case 'progress': {
        const b = cleanBoard(e.board)
        if (b) { j.board = b; store.save(j) }
        break
      }
      case 'refused': {
        store.audit(j, { event: 'blocked', detail: e.text })
        if (/secret|push|outside|gate|refused/i.test(e.text ?? '')) say(j, `blocked and logged: ${(e.text ?? '').slice(0, 300)}`)
        break
      }
    }
    store.save(j)
  }

  /** Follow one job until it ends: long polls on the worker. */
  async function watch(j: AlfredJob): Promise<void> {
    if (watching.has(j.id)) return
    watching.add(j.id)
    let failures = 0
    try {
      while (!ENDED.has(j.state) || j.seq === 0) {
        const res = await worker(`/jobs/${j.id}/wait?after=${j.seq}`, {}, 35_000).catch(e => ({ status: 0, body: { error: errorText(e) } }))
        if (res.status !== 200) {
          failures += 1
          if (res.status === 404 || failures > 60) {
            setState(j, 'failed', res.status === 404 ? 'Alfred has no record of this job (his box was reset)' : 'Alfred cannot be reached')
            say(j, `the job stopped: ${j.note}.`)
            break
          }
          await sleep(Math.min(30_000, 1000 * failures))
          continue
        }
        failures = 0
        const v = res.body as WorkerView
        // The worker's own record of the plan phase, for a relay that missed the plan event.
        if (v.planCost && !j.planCost) { j.planCost = v.planCost; store.save(j) }
        for (const e of v.events ?? []) await take(j, e)
        if (v.state && ENDED.has(v.state) && j.state !== v.state && v.state !== 'done') {
          setState(j, v.state, v.note ?? '')
        }
        if (ENDED.has(j.state)) break
      }
    } finally {
      watching.delete(j.id)
      // Alfred's own tool log joins the relay's, so the job's audit.log holds everything.
      try {
        const r = await fetch(`${s.workerUrl}/jobs/${j.id}/audit`, { signal: AbortSignal.timeout(15_000) })
        if (r.ok) for (const line of (await r.text()).split('\n').filter(Boolean)) store.audit(j, { alfred: JSON.parse(line) as unknown })
      } catch { /* worker gone */ }
    }
  }

  /** After the PR opens: wait for GitHub's checks; a failure goes back to Alfred, up to the fix-round limit. */
  const checking = new Set<string>()
  async function checkLoop(j: AlfredJob): Promise<void> {
    if (checking.has(j.id)) return
    checking.add(j.id)
    const close = async (state: 'done' | 'failed', note: string, line: string) => {
      setState(j, state, note)
      store.audit(j, { event: 'checks', state, note })
      await worker(`/jobs/${j.id}/close`, { method: 'POST', body: JSON.stringify({ state, note }) }).catch(() => undefined)
      say(j, line)
    }
    try {
      const started = Date.now()
      let failedSha = ''
      for (;;) {
        if (j.state !== 'checking') return
        const r = await gate(`/jobs/${j.id}/checks`).catch(() => undefined)
        const checks = String(r?.body.checks ?? '')
        const sha = String(r?.body.sha ?? '')
        const ready = `Tests: ${j.testsLine || 'see the receipt'}; review done; `
        const merge = 'Merging needs the user\'s yes (alfred_merge).'
        if (checks === 'passed') {
          await close('done', `PR ${j.pr?.number} is ready: checks green`, `Job done. PR ${j.pr?.number} is ready: ${j.pr?.url}. ${ready}GitHub's checks are green. Receipt: artifact ${j.receiptArtifact}; show it (get_artifact show true). ${merge}`)
          if (j.trusted && s.autoMerge && j.pr) await autoMerge(j)
          return
        }
        if (checks === 'none' && Date.now() - started > s.noChecksMs) {
          await close('done', `PR ${j.pr?.number} is ready: no checks on this repository`, `Job done. PR ${j.pr?.number} is ready: ${j.pr?.url}. ${ready}the repository runs no GitHub checks, so there was nothing more to wait for. Receipt: artifact ${j.receiptArtifact}. ${merge}`)
          return
        }
        if (checks === 'failed' && sha !== failedSha) {
          const allFailed = (r?.body.failed as Array<{ name?: string; conclusion?: string; title?: string; summary?: string }> | undefined) ?? []
          // A live-website check (lookout-live...) fails for outside reasons: never a fix round for it.
          const live = allFailed.filter(f => isLiveCheck(f.name, s.liveChecks))
          const failed = allFailed.filter(f => !isLiveCheck(f.name, s.liveChecks))
          if (allFailed.length > 0 && failed.length === 0) {
            const names = live.map(f => f.name).join(', ')
            // Only live checks are red: wait for the rest before calling it done.
            if (Number(r?.body.pending ?? 0) > 0) {
              if (Date.now() - started <= s.checkWaitMs) { await sleep(s.checkPollMs); continue }
              // Out of time with checks still running: say so, never "done" over checks nobody saw finish.
              await close('done', `PR ${j.pr?.number}: checks still running`, `PR ${j.pr?.number} is open (${j.pr?.url}), but GitHub's checks were still running after ${Math.round(s.checkWaitMs / 60_000)} minutes (so far only ${names} failed, a live-website check): look at them before merging. ${merge}`)
              return
            }
            failedSha = sha
            store.audit(j, { event: 'checks.live_only', failed: live.map(f => f.name) })
            await close('done', `PR ${j.pr?.number} is ready: only live-site checks are red (${names})`, `Job done. PR ${j.pr?.number} is ready: ${j.pr?.url}. ${ready}Only ${names} failed: ${live.length === 1 ? 'it tests' : 'they test'} live websites and can fail for reasons outside the code, so Alfred was not sent to fix it. Look at it before merging. Receipt: artifact ${j.receiptArtifact}. ${merge}`)
            return
          }
          failedSha = sha
          const rounds = j.ciRounds ?? 0
          if (rounds >= s.checkFixRounds) {
            await close('failed', `GitHub's checks still fail after ${rounds} fix rounds`, `the job stopped: GitHub's checks on PR ${j.pr?.number} still fail after ${rounds} fix round${rounds === 1 ? '' : 's'}. The PR stays open for a look. Receipt: artifact ${j.receiptArtifact}.`)
            return
          }
          const report = failed.map(f => `- ${f.name} (${f.conclusion}): ${f.title ?? ''}\n${f.summary ?? ''}`).join('\n') || 'A check failed (no details given).'
          j.ciRounds = rounds + 1
          store.save(j)
          store.audit(j, { event: 'checks.failed', round: j.ciRounds, failed: failed.map(f => f.name) })
          const w = await worker(`/jobs/${j.id}/fix`, { method: 'POST', body: JSON.stringify({ round: j.ciRounds, report }) }).catch(e => ({ status: 0, body: { error: errorText(e) } }))
          if (w.status !== 200) {
            await close('failed', 'could not hand the failed checks to Alfred', `the job stopped: GitHub's checks failed on PR ${j.pr?.number} and Alfred could not take the fix (${String(w.body.error ?? w.status)}).`)
            return
          }
          say(j, `GitHub's checks failed on PR ${j.pr?.number} (${failed.map(f => f.name).join(', ') || 'a check'}); Alfred is fixing it (round ${j.ciRounds} of ${s.checkFixRounds}).`)
          return // his next receipt starts a new check loop
        }
        if (Date.now() - started > s.checkWaitMs) {
          await close('done', `PR ${j.pr?.number}: checks still running`, `PR ${j.pr?.number} is open (${j.pr?.url}), but GitHub's checks were still running after ${Math.round(s.checkWaitMs / 60_000)} minutes: look at them before merging. ${merge}`)
          return
        }
        await sleep(s.checkPollMs)
      }
    } finally {
      checking.delete(j.id)
    }
  }

  /** A trusted job after its checks passed: merge without asking (only if the server allows it). */
  async function autoMerge(j: AlfredJob): Promise<void> {
    if (!store.approvedPlanIntact(j)) { say(j, 'not auto-merged: the approved plan file changed after approval.'); return }
    const m = await gate(`/jobs/${j.id}/merge`, { method: 'POST', body: JSON.stringify({ number: j.pr!.number }) }).catch(e => ({ status: 0, body: { error: errorText(e) } }))
    if (m.status === 200) {
      j.merged = true
      store.save(j)
      store.audit(j, { event: 'merged', auto: true, pr: j.pr?.number })
      say(j, `PR ${j.pr?.number} was merged automatically (trusted job, all checks passed).`)
    } else say(j, `auto-merge of PR ${j.pr?.number} failed: ${String(m.body.error ?? m.status)}.`)
  }

  for (const j of store.open()) if (j.state === 'checking') void checkLoop(j)
  for (const j of store.open()) void watch(j)

  /** Asks being opened now (J-18), by askKey. */
  const opening = new Set<string>()
  /** What to tell Dan about a twin: what he can do with it in its state. */
  const duplicateMessage = (twin: AlfredJob): string => {
    const next = twin.state === 'discussing' || twin.state === 'awaiting_review'
      ? `add to it with alfred_say, or ask the user whether to cancel it and start again`
      : `wait for it (answer any question he asks there with alfred_answer), or ask the user whether to cancel it (alfred_cancel) and start again`
    return `Alfred already has this exact request open as ${twin.id} (${statusLine(twin)}). No second job was opened. Follow it with alfred_status; ${next}.`
  }

  async function openJob(request: string, context: string | undefined, trusted: boolean, owner: unknown): Promise<{ ok: boolean; message: string; jobId?: string }> {
    // The same ask already open (J-18): say which job has it instead of opening a second copy.
    // `opening` holds asks between this check and the job being created (the model probe waits),
    // so two calls at once cannot both pass it.
    const req = request.slice(0, 20_000)
    const ctxText = context?.slice(0, 20_000)
    const twin = openDuplicate(store.open(), req, ctxText)
    if (twin !== undefined) return { ok: false, jobId: twin.id, message: duplicateMessage(twin) }
    const key = askKey(req, ctxText)
    if (key !== '' && opening.has(key)) return { ok: false, message: 'Alfred is opening a job for this exact request right now. No second job was opened; its id comes in a moment.' }
    if (key !== '') opening.add(key)
    let j: AlfredJob
    try {
      // Fail fast and free: no job number, no budget and no checkout until his model answers.
      const probe = await probeModel('start')
      if (isLasting(probe)) return { ok: false, message: `Alfred's model call failed: ${probe.line}. No job was opened and nothing was spent.` }
      j = store.create(req, ctxText, trusted)
    } finally {
      if (key !== '') opening.delete(key)
    }
    owners.set(j.id, owner)
    // The plan and receipt arrive later, while other requests run: file them under this one.
    const askedIn = host.requestId?.(), conversationId = host.conversation?.()
    if (askedIn !== undefined) j.askedIn = askedIn
    if (conversationId !== undefined) j.conversationId = conversationId
    store.save(j)
    store.audit(j, { event: 'start', request: j.request.slice(0, 300), trusted: j.trusted, by: (owner as { device?: string } | undefined)?.device })
    try {
      const b = await gate(`/jobs/${j.id}`, { method: 'POST', body: JSON.stringify({ budget_usd: s.budgetUsd }) })
      if (b.status !== 200) throw new Error(`alfred-gate: ${String(b.body.error ?? b.status)}`)
      const w = await worker('/jobs', { method: 'POST', body: JSON.stringify({ id: j.id, request: j.request, context: j.context, maxMinutes: s.maxMinutes }) })
      if (w.status !== 200) throw new Error(String(w.body.error ?? `worker answered ${w.status}`))
    } catch (e) {
      setState(j, 'failed', errorText(e))
      return { ok: false, message: `Could not start Alfred: ${errorText(e)}.` }
    }
    void watch(j)
    return { ok: true, jobId: j.id, message: `Opened Alfred job ${j.id}. He is reading the code; his answer comes as an [alfred update]. Budget $${s.budgetUsd}, ${s.maxMinutes} minutes of building.` }
  }

  // Read-only questions: q1, q2... (never approvable at the gate; the worker answers once and deletes its copy).
  const askFile = join(s.dir, 'asks.json')
  let askCount = (() => { try { return Number((JSON.parse(readFileSync(askFile, 'utf8')) as { count?: number }).count) || 0 } catch { return 0 } })()
  async function askAlfred(question: string, opts: { plugin?: string; context?: string; budgetUsd: number; timeoutMs?: number }): Promise<{ ok: boolean; id: string; answer: string }> {
    const probe = await probeModel('ask')
    if (isLasting(probe)) return { ok: false, id: '', answer: `Alfred's model call failed: ${probe.line}` }
    askCount += 1
    const id = `q${askCount}`
    try { mkdirSync(s.dir, { recursive: true }); writeFileSync(askFile, JSON.stringify({ count: askCount })) } catch { /* counted in memory */ }
    const log = (line: Record<string, unknown>) => { try { appendFileSync(join(s.dir, 'asks.log'), `${JSON.stringify({ time: new Date().toISOString(), ask: id, ...line })}\n`) } catch { /* best effort */ } }
    log({ event: 'ask', question: question.slice(0, 300), plugin: opts.plugin })
    try {
      const b = await gate(`/jobs/${id}`, { method: 'POST', body: JSON.stringify({ budget_usd: opts.budgetUsd }) })
      if (b.status !== 200) throw new Error(`alfred-gate: ${String(b.body.error ?? b.status)}`)
      const w = await worker('/jobs', { method: 'POST', body: JSON.stringify({ id, ask: true, request: question.slice(0, 8_000), ...(opts.context ? { context: opts.context.slice(0, 8_000) } : {}), ...(opts.plugin ? { plugin: opts.plugin } : {}), maxMinutes: 5 }) })
      if (w.status !== 200) throw new Error(String(w.body.error ?? `worker answered ${w.status}`))
      const until = Date.now() + (opts.timeoutMs ?? 240_000)
      let after = 0
      while (Date.now() < until) {
        const r = await worker(`/jobs/${id}/wait?after=${after}`, {}, 35_000)
        const v = r.body as unknown as WorkerView
        for (const e of v.events ?? []) {
          after = Math.max(after, e.seq)
          if (e.kind === 'reply' && e.text) { log({ event: 'answered', chars: e.text.length }); return { ok: true, id, answer: e.text } }
        }
        if (v.state === 'failed' || v.state === 'cancelled') throw new Error(v.note ?? v.state)
      }
      await worker(`/jobs/${id}/cancel`, { method: 'POST' }).catch(() => undefined)
      throw new Error('Alfred did not answer in time')
    } catch (e) {
      log({ event: 'failed', error: errorText(e) })
      await bookJobFailure(id, 'ask').catch(() => undefined)
      return { ok: false, id, answer: errorText(e) }
    }
  }

  // ── Dan's tools ──────────────────────────────────────────────────────────
  const onlyDan = { ok: false, message: 'Only Dan can work with Alfred.' }
  const find = (id: string) => store.get(String(id ?? ''))
  const noJob = (id: string) => ({ ok: false, message: `There is no Alfred job ${id}. ${store.all().length ? `Jobs: ${store.all().slice(0, 5).map(j => j.id).join(', ')}.` : ''}` })
  type ApprovalRequest = Parameters<typeof ctx.approval.request>[0]
  const ask = async (exec: { agent?: ApprovalRequest['agent']; callId: ApprovalRequest['callId']; signal?: AbortSignal }, toolName: string, reason: string) => {
    if (exec.agent === undefined) throw new ToolContextUnavailableError(`${toolName} needs an agent session`)
    return ctx.approval.request({ agent: exec.agent, toolName, callId: exec.callId, reason, signal: exec.signal })
  }

  ctx.tools.register(defineTool({
    name: 'alfred_start',
    description: 'Open a job with Alfred, your developer colleague, for a change to the user\'s code. Returns the job id at once; '
      + 'Alfred reads the code and his first answer (questions or an approach) arrives as an "[alfred update]". Nothing is built until the user approves his plan.',
    parameters: {
      request: { type: 'string', required: true, description: 'What the user wants, in their words, e.g. "add a dark mode to the sketch pad".' },
      context: { type: 'string', description: 'What Alfred needs from the conversation: details, preferences, constraints.' },
      trusted: { type: 'boolean', description: 'Only if the user asked: merge automatically when all checks pass.' },
    },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      const r = await openJob(args.request, args.context, args.trusted === true, host.asker())
      return { ok: r.ok, message: r.message }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_say',
    description: 'Say something to Alfred in a job\'s discussion (answers to his questions, decisions, the user\'s preferences) and get his reply. '
      + 'Up to 6 messages per job before a plan.',
    parameters: {
      jobId: { type: 'string', required: true, description: 'e.g. j3.' },
      message: { type: 'string', required: true, description: 'Your message to Alfred.' },
    },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      const j = find(args.jobId)
      if (!j) return noJob(args.jobId)
      if (j.state !== 'discussing' && j.state !== 'awaiting_review') return { ok: false, message: `${j.id} is ${j.state}; there is no discussion now.` }
      if (j.rounds >= s.maxRounds) return { ok: false, message: `${j.id} has had ${s.maxRounds} rounds of discussion: ask Alfred to write the plan now (or the user can cancel).` }
      j.rounds += 1
      store.save(j)
      const answer = new Promise<WorkerEvent | undefined>((resolve) => {
        sayWaiters.set(j.id, resolve)
        setTimeout(() => { if (sayWaiters.get(j.id) === resolve) { sayWaiters.delete(j.id); resolve(undefined) } }, s.sayWaitMs).unref()
      })
      const r = await worker(`/jobs/${j.id}/say`, { method: 'POST', body: JSON.stringify({ message: args.message }) })
      if (r.status !== 200) { sayWaiters.delete(j.id); return { ok: false, message: `Alfred did not take it: ${String(r.body.error ?? r.status)}.` } }
      store.audit(j, { event: 'say', round: j.rounds, chars: args.message.length })
      const e = await answer
      if (!e) return { ok: true, message: `Alfred is still working on it; his answer will come as an [alfred update]. (Round ${j.rounds} of ${s.maxRounds}.)` }
      return { ok: true, message: `${e.kind === 'plan' ? e.text : `Alfred: ${e.text}`}\n(Round ${j.rounds} of ${s.maxRounds}.)` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_answer',
    description: 'Answer the question Alfred asked while building (from an "[alfred update]"). Use the user\'s own words when it was theirs to decide.',
    parameters: {
      jobId: { type: 'string', required: true, description: 'e.g. j3.' },
      answer: { type: 'string', required: true, description: 'The answer.' },
    },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      const j = find(args.jobId)
      if (!j) return noJob(args.jobId)
      if (!j.question) return { ok: false, message: `Alfred has no open question on ${j.id}.` }
      const r = await worker(`/jobs/${j.id}/answer`, { method: 'POST', body: JSON.stringify({ answer: args.answer }) }).catch(e => ({ status: 0, body: { error: errorText(e) } }))
      if (r.status !== 200) return { ok: false, message: `Alfred did not take it: ${String(r.body.error ?? r.status)}.` }
      store.audit(j, { event: 'answer', chars: args.answer.length })
      j.question = undefined
      store.save(j)
      return { ok: true, message: `Answered; Alfred carries on with ${j.id}.` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_plan',
    description: 'The latest plan of a job: its version, file path on the server and artifact id (show it with get_artifact show true).',
    parameters: { jobId: { type: 'string', required: true, description: 'e.g. j3.' } },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      const j = find(args.jobId)
      if (!j) return noJob(args.jobId)
      const v = store.latestPlan(j)
      if (v === undefined) return { ok: false, message: `${j.id} has no plan yet (${j.state}).` }
      const text = store.readPlan(j, v) ?? ''
      return {
        ok: true,
        message: `${j.id} plan v${v}${j.plans.at(-1)?.amendment ? ' (amendment)' : ''} "${planTitle(text)}", branch ${planBranch(j.id, text) ?? '?'}. `
          + `File: ${store.path(j.id, `plan.v${v}.md`)}. Artifact: ${j.planArtifact ?? 'none'} (versions = plan versions).`
          + `${j.approved ? ` Approved: v${j.approved.version} by ${j.approved.approver} at ${j.approved.at}.` : ' Not approved yet.'}`,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_revise',
    description: 'Send the user\'s comments on the plan back to Alfred; he writes the next version (earlier versions are kept).',
    parameters: {
      jobId: { type: 'string', required: true, description: 'e.g. j3.' },
      comments: { type: 'string', required: true, description: 'The user\'s requested changes, in their words.' },
    },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      const j = find(args.jobId)
      if (!j) return noJob(args.jobId)
      if (j.state !== 'awaiting_review') return { ok: false, message: `${j.id} is ${j.state}, not waiting for review.` }
      const r = await worker(`/jobs/${j.id}/say`, { method: 'POST', body: JSON.stringify({ message: args.comments, revise: true }) })
      if (r.status !== 200) return { ok: false, message: `Alfred did not take it: ${String(r.body.error ?? r.status)}.` }
      setState(j, 'discussing', `revising plan v${store.latestPlan(j)}`)
      store.audit(j, { event: 'revise', after: store.latestPlan(j), chars: args.comments.length })
      return { ok: true, message: `Sent to Alfred. Plan v${(store.latestPlan(j) ?? 0) + 1} will come as an [alfred update].` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_approve',
    description: 'Approve a plan version so Alfred builds it. Only when the user said to approve: they confirm on the orb. '
      + 'The plan\'s SHA-256 is recorded; Alfred refuses to build anything else.',
    parameters: {
      jobId: { type: 'string', required: true, description: 'e.g. j3.' },
      version: { type: 'integer', required: true, description: 'The plan version the user approved.' },
    },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      const j = find(args.jobId)
      if (!j) return noJob(args.jobId)
      if (j.state !== 'awaiting_review') return { ok: false, message: `${j.id} is ${j.state}, not waiting for approval.` }
      const latest = store.latestPlan(j)
      if (args.version !== latest) return { ok: false, message: `Only the latest plan (v${latest}) can be approved.` }
      const text = store.readPlan(j, args.version)
      if (text === undefined) return { ok: false, message: `Plan v${args.version} is missing on the server.` }
      const branch = planBranch(j.id, text)
      if (!branch) return { ok: false, message: `Plan v${args.version} names no valid branch.` }
      const hash = sha256(text)
      const amendment = j.plans.find(p => p.version === args.version)?.amendment === true
      // The plan's own estimate is the build's budget (never below the usual job budget), on top of
      // what the job has spent so far. Over the ceiling, the plan is refused before any card.
      const estimate = planBudgetUsd(text)
      if (estimate !== undefined && estimate > s.maxBudgetUsd) {
        return { ok: false, message: `Plan v${args.version} estimates $${estimate.toFixed(2)}, over the $${s.maxBudgetUsd} one plan may cost. Ask Alfred (alfred_revise) to split the work into smaller jobs.` }
      }
      const buildUsd = Math.max(estimate ?? 0, s.budgetUsd)
      const before = await gate(`/jobs/${j.id}`).catch(() => undefined)
      const spent = before?.status === 200 ? Number(before.body.spent_usd ?? 0) : 0
      const budget = Math.round((spent + buildUsd) * 100) / 100
      const outcome = await ask(exec, 'alfred_approve',
        `Approve Alfred's ${amendment ? 'amended ' : ''}plan v${args.version} for job ${j.id}: "${planTitle(text)}"? `
        + `He builds it on ${branch} and opens a pull request${j.trusted && s.autoMerge ? ', merged automatically when all checks pass' : '; merging needs another yes'}. `
        + `${planModelName(text) ? `Model: ${planModelName(text)}. ` : ''}Budget for the build $${buildUsd.toFixed(2)}${estimate === undefined ? '' : estimate < buildUsd ? ` (the plan estimates $${estimate.toFixed(2)}; the usual minimum applies)` : ' (the plan\'s estimate)'}. `
        + `Plan SHA-256 ${hash.slice(0, 12)}.`)
      if (outcome !== 'allowed-once') {
        store.audit(j, { event: 'approve.declined', version: args.version, outcome })
        return { ok: false, message: `Not approved (${outcome}). Nothing is built; the plan waits for the user.` }
      }
      const record = {
        version: args.version, sha256: hash, branch, trusted: j.trusted && s.autoMerge,
        approver: host.asker()?.device ?? 'the user', at: new Date().toISOString(),
      }
      store.saveApproval(j, record)
      store.audit(j, { event: 'approved', ...record, budgetUsd: budget })
      // The money budget first, so the gate never lets the build spend past what the user approved.
      const b = await gate(`/jobs/${j.id}`, { method: 'POST', body: JSON.stringify({ budget_usd: budget, budget_tokens: Math.round(buildUsd * 800_000), extend_tokens: true }) }).catch(e => ({ status: 0, body: { error: errorText(e) } }))
      if (b.status !== 200) return { ok: false, message: `Approved, but the gate did not take the budget (${String(b.body.error ?? b.status)}); nothing is built.` }
      const g = await gate(`/jobs/${j.id}/approval`, { method: 'POST', body: JSON.stringify(record) }).catch(e => ({ status: 0, body: { error: errorText(e) } }))
      if (g.status !== 200) return { ok: false, message: `Approved, but the gate did not take it (${String(g.body.error ?? g.status)}); nothing is built.` }
      const w = await worker(`/jobs/${j.id}/build`, { method: 'POST', body: JSON.stringify({ approval: record }) }, 60_000).catch(e => ({ status: 0, body: { error: errorText(e) } }))
      if (w.status !== 200) {
        store.audit(j, { event: 'build.refused', reason: w.body.error })
        say(j, `Alfred refused to build: ${String(w.body.error ?? w.status)}`)
        return { ok: false, message: `Alfred refused to build: ${String(w.body.error ?? w.status)}.` }
      }
      setState(j, 'approved', `plan v${args.version} approved`)
      void watch(j)
      return { ok: true, message: `Approved plan v${args.version} (SHA-256 ${hash.slice(0, 12)}, saved as plan.approved.md). Alfred is building on ${branch} with a budget of $${buildUsd.toFixed(2)}; updates will follow.` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_status',
    description: 'How Alfred\'s jobs are going: state (discussing, awaiting_review, approved, building, testing, pushing, done, failed, cancelled) and a progress note. Without jobId, lists recent jobs.',
    parameters: { jobId: { type: 'string', description: 'e.g. j3. Default: recent jobs.' } },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      if (args.jobId) {
        const j = find(args.jobId)
        if (!j) return noJob(args.jobId)
        let usage = ''
        const g = await gate(`/jobs/${j.id}`).catch(() => undefined)
        if (g?.status === 200) usage = `, spent $${Number(g.body.spent_usd ?? 0).toFixed(2)} of $${Number(g.body.budget_usd ?? 0).toFixed(2)}`
        return { ok: true, message: `${statusLine(j)}${usage}.${j.error ? ` ${j.error}.` : ''}` }
      }
      const all = store.all().slice(0, 8)
      return { ok: true, message: all.length === 0 ? 'No Alfred jobs yet.' : all.map(statusLine).join('\n') }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_audit',
    description: 'Read Alfred\'s own audit logs (read-only, no card): what he actually did, one line per entry, newest first. "job" lines are his tool calls '
      + 'and test runs (and Dan\'s relay), "gate" lines are alfred-gate\'s model calls, pushes and pull requests. Use it to check a claim ("did he run the tests?", '
      + '"did he push?") instead of the receipt. If the answer says entries were left out, call again with a smaller limit or a tool.',
    parameters: {
      job: { type: 'string', description: 'A job id, e.g. j19. Default: every job written to in the window.' },
      last: { type: 'number', description: 'Hours back from now. Default 24, at most 240.' },
      tool: { type: 'string', description: 'A tool or event name, or part of one: "bash", "write", "code_map", "tests", "push", "llm".' },
      limit: { type: 'number', description: 'Lines. Default 40, at most 200.' },
      tail: { type: 'boolean', description: 'Newest first (default true); false lists oldest first from the start of the window.' },
    },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      return auditAnswer(args, {
        jobsDir: join(s.dir, 'jobs'),
        now: () => Date.now(),
        running: id => { const j = store.get(id); return j !== undefined && !ENDED.has(j.state) },
        live: async (id, bytes) => {
          const r = await fetch(`${s.workerUrl}/jobs/${id}/audit?bytes=${bytes}`, { signal: AbortSignal.timeout(10_000) })
          if (!r.ok) return undefined
          const text = await r.text()
          return { text, size: Number(r.headers.get('x-audit-size') ?? Buffer.byteLength(text)) }
        },
        gate: async q => {
          const qs = new URLSearchParams({ since: q.since, limit: String(q.limit), ...(q.job ? { job: q.job } : {}), ...(q.tool ? { tool: q.tool } : {}) })
          const r = await gate(`/board/audit?${qs}`, { method: 'GET' }, 10_000)
          if (r.status !== 200) return { ok: false, error: String(r.body.error ?? `status ${r.status}`) }
          return r.body as unknown as GateAnswer
        },
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_receipt',
    description: 'A finished (or stopped) job\'s receipt: file path, pull request link, artifact id (show it with get_artifact show true) and a summary.',
    parameters: { jobId: { type: 'string', required: true, description: 'e.g. j3.' } },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      const j = find(args.jobId)
      if (!j) return noJob(args.jobId)
      if (!j.receiptArtifact) return { ok: false, message: `${j.id} has no receipt yet (${j.state}).` }
      const text = host.artifacts.get(j.receiptArtifact)?.versions.at(-1)?.content ?? ''
      const steps = /##\s*Steps\s*\n([\s\S]*?)(\n##|$)/.exec(text)?.[1]?.trim().slice(0, 600) ?? ''
      return {
        ok: true,
        message: `${j.id} receipt${j.receiptPartial ? ' (partial)' : ''}: ${store.path(j.id, 'receipt.md')}. Artifact ${j.receiptArtifact}. `
          + `${j.pr ? `PR ${j.pr.number}: ${j.pr.url}${j.merged ? ' (merged)' : ''}.` : 'No pull request.'}\nSteps:\n${steps}`,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_cancel',
    description: 'Stop an Alfred job: all work stops within seconds; his branch is kept but nothing more is pushed.',
    parameters: { jobId: { type: 'string', required: true, description: 'e.g. j3.' } },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      const j = find(args.jobId)
      if (!j) return noJob(args.jobId)
      if (ENDED.has(j.state)) return { ok: true, message: `${j.id} is already ${j.state}.` }
      // The gate first: from this moment nothing more can be pushed or spent.
      await gate(`/jobs/${j.id}/cancel`, { method: 'POST' }).catch(() => undefined)
      await worker(`/jobs/${j.id}/cancel`, { method: 'POST' }).catch(() => undefined)
      setState(j, 'cancelled', 'cancelled')
      store.audit(j, { event: 'cancelled', by: host.asker()?.device })
      return { ok: true, message: `Cancelled ${j.id}. ${j.approved ? `Branch ${j.approved.branch} is kept as it is.` : 'Nothing was built.'}` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_resume',
    description: 'Let Alfred carry on a build that stopped (over budget, over time, or a restart) from where he left off: same approved plan, same branch. Only when the user asks; they confirm on the orb. The job keeps its original money budget.',
    parameters: { jobId: { type: 'string', required: true, description: 'e.g. j5.' } },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      const j = find(args.jobId)
      if (!j) return noJob(args.jobId)
      if (j.state !== 'failed' || !j.approved || j.pr) return { ok: false, message: `${j.id} is not a stopped build (${j.state}${j.pr ? `, PR ${j.pr.number}` : ''}).` }
      const g: { status: number; body: Record<string, unknown> } = await gate(`/jobs/${j.id}`).catch(e => ({ status: 0, body: { error: errorText(e) } }))
      if (g.status !== 200) return { ok: false, message: `Cannot reach Alfred's gate: ${String(g.body.error ?? g.status)}.` }
      const spent = Number(g.body.spent_usd ?? 0)
      const budget = Number(g.body.budget_usd ?? 0)
      if (g.body.cancelled === true) return { ok: false, message: `${j.id} was cancelled; start a new job instead.` }
      if (spent >= budget) return { ok: false, message: `${j.id} has spent its whole $${budget.toFixed(2)} budget, so it cannot carry on. Start a new job for what is left.` }
      const outcome = await ask(exec, 'alfred_resume', `Let Alfred carry on ${j.id} (${j.approved.branch}) from where he stopped? It stopped: ${j.note}. $${(budget - spent).toFixed(2)} of its $${budget.toFixed(2)} budget is left.`)
      if (outcome !== 'allowed-once') {
        store.audit(j, { event: 'resume.declined', outcome })
        return { ok: true, message: `Not resumed (${outcome}); ${j.id} stays stopped.` }
      }
      const b = await gate(`/jobs/${j.id}`, { method: 'POST', body: JSON.stringify({ budget_usd: budget, extend_tokens: true }) }).catch(e => ({ status: 0, body: { error: errorText(e) } }))
      if (b.status !== 200) return { ok: false, message: `Alfred's gate refused: ${String(b.body.error ?? b.status)}.` }
      const w = await worker(`/jobs/${j.id}/resume`, { method: 'POST' }).catch(e => ({ status: 0, body: { error: errorText(e) } }))
      if (w.status !== 200) return { ok: false, message: `Alfred cannot carry on: ${String(w.body.error ?? w.status)}.` }
      setState(j, 'building', 'carrying on where he stopped')
      store.audit(j, { event: 'resumed', by: host.asker()?.device })
      void watch(j)
      return { ok: true, message: `Alfred is carrying on with ${j.id} from his commits on ${j.approved.branch}. $${(budget - spent).toFixed(2)} of the budget is left. Updates come as [alfred update] lines.` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_jobs',
    description: 'Show the Jobs dashboard in the artifact panel: every Alfred job, what is waiting for the user, what is running (his live checklist, '
      + 'current step and test runs), recent jobs with where a stopped one stopped, and today\'s spend. It keeps itself up to date while open.',
    parameters: {},
    output: ok,
    async execute(_args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      const shown = await renderBoard(true)
      const jobs = store.all().filter(j => !j.id.startsWith('q'))
      const running = jobs.filter(j => !ENDED.has(j.state) && j.state !== 'awaiting_review').length
      const waiting = jobs.filter(j => j.state === 'awaiting_review' || j.question || (j.pr && !j.merged && j.state === 'done')).length
      const summary = `${running} running, ${waiting} waiting for the user, ${jobs.length} in all.`
      return shown.ok
        ? { ok: true, message: `The Jobs dashboard is open (artifact ${boardId}): ${summary}` }
        : { ok: false, message: `Could not show the dashboard: ${shown.error ?? 'no device is connected'}. ${summary}` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'alfred_merge',
    description: 'Merge a finished job\'s pull request into main. Only when the user asks: they confirm on the orb. A no leaves the pull request open.',
    parameters: { jobId: { type: 'string', required: true, description: 'e.g. j3.' } },
    output: ok,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return onlyDan
      const j = find(args.jobId)
      if (!j) return noJob(args.jobId)
      if (j.state !== 'done' || !j.pr) return { ok: false, message: `${j.id} has no finished pull request (${j.state}).` }
      if (j.merged) return { ok: true, message: `PR ${j.pr.number} is already merged.` }
      if (!store.approvedPlanIntact(j)) return { ok: false, message: 'The approved plan file changed after approval, so the merge is refused. Look at the job\'s files on the server.' }
      const outcome = await ask(exec, 'alfred_merge', `Merge Alfred's PR ${j.pr.number} (${j.approved?.branch}) into main? ${j.pr.url}`)
      if (outcome !== 'allowed-once') {
        store.audit(j, { event: 'merge.declined', pr: j.pr.number, outcome })
        return { ok: true, message: `Not merged (${outcome}); PR ${j.pr.number} stays open.` }
      }
      const m = await gate(`/jobs/${j.id}/merge`, { method: 'POST', body: JSON.stringify({ number: j.pr.number }) }, 60_000).catch(e => ({ status: 0, body: { error: errorText(e) } }))
      if (m.status !== 200) return { ok: false, message: `GitHub did not merge it: ${String(m.body.error ?? m.status)}. PR ${j.pr.number} stays open.` }
      j.merged = true
      store.save(j)
      store.audit(j, { event: 'merged', pr: j.pr.number, by: host.asker()?.device })
      return { ok: true, message: `Merged PR ${j.pr.number} into main.` }
    },
  }))

  ctx.logger.info(`jarvis-relay: Alfred is on (worker ${s.workerUrl}, ${store.all().length} jobs on record)`)
  return {
    store, settings: s, open: (request, context, owner) => openJob(request, context, false, owner), ask: askAlfred, probeModel: () => probeModel('health'),
    read: (which, path, timeoutMs = 15_000) => (which === 'gate' ? gate(path, { method: 'GET' }, timeoutMs) : worker(path, { method: 'GET' }, timeoutMs)),
  }
}

