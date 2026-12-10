/**
 * The Jobs dashboard: one html artifact that shows all of Alfred's jobs, kept up to
 * date in place while it is open (docs/alfred.md, "Jobs dashboard"). For each job:
 * the checklist Alfred keeps himself (todo_write), what he is doing now, every test
 * run with its result, and where a stopped job stopped (the step, the error and the
 * last log lines). Pure: no DSH imports, so it is unit-tested directly.
 */

import type { AlfredJob, JobState } from './alfred.js'
import type { JobRow } from './work.js'

/** As alfred.ts (kept here as a value so the tests run straight from the source). */
const ENDED: ReadonlySet<JobState> = new Set(['done', 'failed', 'cancelled'])

export type TodoStatus = 'pending' | 'in_progress' | 'completed'
/** The worker's view of a job (alfred/src/board.ts). */
export interface JobBoard {
  todos: Array<{ content: string; status: TodoStatus }>
  action?: string
  actionAt?: string
  runs: Array<{ cmd: string; pass: boolean; by: string; at: string; tail?: string[]; ms?: number }>
  /** The latest shell commands with their durations, and the totals over the build. */
  cmds?: Array<{ cmd: string; ms: number; ok: boolean; by: string; at: string }>
  cmdTotal?: { count: number; ms: number }
  lastError?: { what: string; at: string; lines: string[] }
  failure?: { step: string; error: string; log: string[] }
  /** Alfred's helpers (subagents): name, task, last action, finished or not. */
  helpers?: Array<{ name: string; task?: string; action?: string; at?: string; done: boolean }>
}

/** "2 (survey, reviewer)" for a job's helpers, or undefined when he has none. */
export function helpersSummary(b: JobBoard | undefined): string | undefined {
  if (!b?.helpers?.length) return undefined
  return `${b.helpers.length} (${b.helpers.map(h => h.name).join(', ')})`
}

export const BOARD_TITLE = "Alfred's jobs"
const RECENT = 20

const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

/**
 * The plan phase in a few words for the dashboard: "183k tokens · $0.41 · 9 min".
 * Measured by the worker when the plan is written, so the discussion's cost can be seen
 * beside what the build goes on to spend.
 */
export function planCostLabel(c: { tokens: number; usd: number; minutes: number } | undefined): string {
  if (c === undefined) return ''
  const tokens = c.tokens >= 10_000 ? `${Math.round(c.tokens / 1000)}k` : c.tokens.toLocaleString('en')
  return `${tokens} tokens · $${c.usd.toFixed(2)} · ${c.minutes} min`
}

/** A worker board from an event, checked field by field (it crosses a process boundary). */
export function cleanBoard(raw: unknown): JobBoard | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const o = raw as Record<string, unknown>
  const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : undefined)
  const lines = (v: unknown, n: number) => (Array.isArray(v) ? v.slice(-n).map(l => String(l).slice(0, 400)) : [])
  const todos = (Array.isArray(o.todos) ? o.todos : []).slice(0, 40).flatMap(t => {
    const x = t as Record<string, unknown>
    const content = str(x?.content, 200)
    const status = x?.status === 'completed' || x?.status === 'in_progress' ? x.status : 'pending'
    return content ? [{ content, status: status as TodoStatus }] : []
  })
  const runs = (Array.isArray(o.runs) ? o.runs : []).slice(-30).flatMap(r => {
    const x = r as Record<string, unknown>
    const cmd = str(x?.cmd, 200)
    if (!cmd) return []
    const tail = lines(x.tail, 30)
    const ms = msOf(x.ms)
    return [{ cmd, pass: x.pass === true, by: str(x.by, 60) ?? 'alfred', at: str(x.at, 40) ?? '', ...(tail.length ? { tail } : {}), ...(ms !== undefined ? { ms } : {}) }]
  })
  const b: JobBoard = { todos, runs }
  const cmds = (Array.isArray(o.cmds) ? o.cmds : []).slice(-25).flatMap(c => {
    const x = c as Record<string, unknown>
    const cmd = str(x?.cmd, 200)
    const ms = msOf(x?.ms)
    return cmd && ms !== undefined ? [{ cmd, ms, ok: x.ok === true, by: str(x.by, 60) ?? 'alfred', at: str(x.at, 40) ?? '' }] : []
  })
  if (cmds.length) b.cmds = cmds
  const ct = o.cmdTotal as Record<string, unknown> | undefined
  if (ct && typeof ct === 'object') {
    const count = msOf(ct.count)
    const ms = msOf(ct.ms)
    if (count !== undefined && ms !== undefined) b.cmdTotal = { count, ms }
  }
  const helpers = (Array.isArray(o.helpers) ? o.helpers : []).slice(-12).flatMap(h => {
    const x = h as Record<string, unknown>
    const name = str(x?.name, 40)
    if (!name) return []
    const task = str(x.task, 120)
    const act = str(x.action, 160)
    const at = str(x.at, 40)
    return [{ name, ...(task ? { task } : {}), ...(act ? { action: act } : {}), ...(at ? { at } : {}), done: x.done === true }]
  })
  if (helpers.length) b.helpers = helpers
  const action = str(o.action, 200)
  if (action) { b.action = action; b.actionAt = str(o.actionAt, 40) ?? '' }
  const le = o.lastError as Record<string, unknown> | undefined
  if (le && typeof le === 'object') b.lastError = { what: str(le.what, 200) ?? '', at: str(le.at, 40) ?? '', lines: lines(le.lines, 20) }
  const f = o.failure as Record<string, unknown> | undefined
  if (f && typeof f === 'object') b.failure = { step: str(f.step, 200) ?? '', error: str(f.error, 500) ?? '', log: lines(f.log, 30) }
  return b
}

/** A non-negative whole number (milliseconds or a count) from the worker, or undefined. */
function msOf(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined
}

/** "850 ms", "42 s", "3 min 05 s" (as alfred/src/board.ts). */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} s`
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`
}

/** Commands that took this long are marked slow on the board. */
const SLOW_MS = 60_000

export type BoardJob = AlfredJob

/** Which section a job belongs in. */
export function sectionOf(j: BoardJob): 'waiting' | 'running' | 'recent' {
  if (j.state === 'awaiting_review' || j.question) return 'waiting'
  if (j.pr && !j.merged && (j.state === 'done' || j.state === 'checking')) return 'waiting'
  if (ENDED.has(j.state)) return 'recent'
  return 'running'
}

function waitingFor(j: BoardJob): string {
  if (j.question) return `Alfred asks: ${j.question}`
  if (j.state === 'awaiting_review') return `Plan v${j.plans.at(-1)?.version ?? '?'} is ready for your yes, changes or no.`
  if (j.pr && !j.merged && j.state === 'done') return `PR ${j.pr.number} is ready: merging needs your yes.`
  if (j.pr && j.state === 'checking') return `PR ${j.pr.number} is open; GitHub's checks are running.`
  return ''
}

/** A job as the Work window's Jobs panel shows it: the same board, flattened and short. */
export function jobRow(j: BoardJob): JobRow {
  const b = j.board
  const row: JobRow = {
    id: j.id, what: j.request.replace(/\s+/g, ' ').slice(0, 90), state: j.state, section: sectionOf(j),
    steps: (b?.todos ?? []).slice(0, 30).map(t => t.content.slice(0, 120)),
    stepState: (b?.todos ?? []).slice(0, 30).map(t => t.status === 'completed' ? 'd' : t.status === 'in_progress' ? 'r' : 'p'),
    at: j.updatedAt,
  }
  const ask = waitingFor(j)
  if (ask) row.ask = ask.slice(0, 200)
  if (b?.action && !ENDED.has(j.state)) row.action = b.action.slice(0, 160)
  if (b?.runs.length) {
    const last = b.runs.at(-1)!
    row.tests = { passed: b.runs.filter(r => r.pass).length, failed: b.runs.filter(r => !r.pass).length, last: last.cmd.slice(0, 120), lastPass: last.pass }
  }
  const helpers = helpersSummary(b)
  if (helpers) row.helpers = helpers
  if (b?.failure) row.failure = { step: b.failure.step.slice(0, 160), error: b.failure.error.slice(0, 300), log: b.failure.log.slice(-4).map(l => l.slice(0, 200)).join('\n') }
  else if (j.state === 'failed' && j.error) row.failure = { step: '', error: j.error.slice(0, 300), log: '' }
  if (typeof j.spentUsd === 'number') row.spent = Math.round(j.spentUsd * 100) / 100
  if (typeof j.budgetUsd === 'number') row.budget = j.budgetUsd
  if (j.pr) row.pr = j.pr.number
  return row
}

/** Day key (YYYY-MM-DD) in the user's time zone. */
export function dayOf(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms)
}

function clock(iso: string | number | undefined, timeZone: string): string {
  if (iso === undefined || iso === '') return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(d)
}

const MARK: Record<TodoStatus, string> = { completed: '✓', in_progress: '●', pending: '○' }

function jobCard(j: BoardJob, open: boolean, tz: string): string {
  const b = j.board
  const money = j.spentUsd !== undefined ? `$${j.spentUsd.toFixed(2)}${j.budgetUsd ? ` of $${j.budgetUsd.toFixed(2)}` : ''}` : ''
  const branch = j.approved?.branch ?? ''
  const head = `<summary><span class="id">${esc(j.id)}</span> <span class="title">${esc(j.request.slice(0, 90))}</span>`
    + ` <span class="pill s-${esc(j.state)}">${esc(j.state.replace('_', ' '))}</span>${money ? ` <span class="money">${esc(money)}</span>` : ''}</summary>`
  const parts: string[] = []
  const meta = [branch && `branch ${branch}`, j.pr && `PR ${j.pr.number}${j.merged ? ' (merged)' : ''}`, `opened ${clock(j.createdAt, tz)}`, j.planCost && `plan: ${planCostLabel(j.planCost)}`].filter(Boolean)
  parts.push(`<div class="meta">${esc(meta.join(' · '))}</div>`)
  const w = waitingFor(j)
  if (w) parts.push(`<div class="wait">${esc(w)}</div>`)
  if (b?.action && !ENDED.has(j.state)) parts.push(`<div class="now">▶ ${esc(b.action)} <span class="ago" data-at="${esc(b.actionAt ?? '')}"></span></div>`)
  else if (j.note && !ENDED.has(j.state)) parts.push(`<div class="now">${esc(j.note)}</div>`)
  if (b?.failure) {
    parts.push(`<div class="fail"><div><b>Stopped at:</b> ${esc(b.failure.step)}</div><div><b>Error:</b> ${esc(b.failure.error)}</div>`
      + (b.failure.log.length ? `<pre>${esc(b.failure.log.join('\n'))}</pre>` : '') + '</div>')
  } else if (j.state === 'failed') {
    parts.push(`<div class="fail"><div><b>Stopped:</b> ${esc(j.error ?? j.note)}</div></div>`)
  }
  if (b && b.todos.length) {
    const done = b.todos.filter(t => t.status === 'completed').length
    parts.push(`<h4>Checklist <span class="dim">${done} of ${b.todos.length} done</span></h4><ul class="todos">`
      + b.todos.map(t => `<li class="t-${t.status}"><span class="mark">${MARK[t.status]}</span>${esc(t.content)}</li>`).join('') + '</ul>')
  } else if (j.approved && !ENDED.has(j.state)) {
    parts.push('<div class="dim">No checklist yet.</div>')
  }
  if (b?.helpers?.length) {
    const running = b.helpers.filter(h => !h.done).length
    parts.push(`<h4>Helpers <span class="dim">${esc(helpersSummary(b))}${running ? `, ${running} working` : ''}</span></h4><ul class="helpers">`
      + b.helpers.map(h => `<li class="${h.done ? 'h-done' : 'h-run'}"><span class="mark">${h.done ? '✓' : '●'}</span><b>${esc(h.name)}</b>`
        + `${h.task ? ` <span class="dim">${esc(h.task)}</span>` : ''}`
        + `${h.action && !h.done ? `<div class="hact">▶ ${esc(h.action)} <span class="ago" data-at="${esc(h.at ?? '')}"></span></div>` : ''}</li>`).join('') + '</ul>')
  }
  if (b && b.runs.length) {
    const passed = b.runs.filter(r => r.pass).length
    parts.push(`<h4>Test runs <span class="dim">${passed} passed, ${b.runs.length - passed} failed</span></h4><ol class="runs">`
      + b.runs.map((r, i) => {
        const last = i === b.runs.length - 1
        const tail = r.tail?.length && (!r.pass || last) ? `<pre>${esc(r.tail.join('\n'))}</pre>` : ''
        const by = r.by && r.by !== 'alfred' ? ` <span class="dim">(${esc(r.by)})</span>` : ''
        const took = typeof r.ms === 'number' ? ` <span class="${r.ms >= SLOW_MS ? 'slow' : 'dim'}">${esc(duration(r.ms))}</span>` : ''
        return `<li class="${r.pass ? 'pass' : 'failrun'}"><span class="res">${r.pass ? 'PASS' : 'FAIL'}</span> <code>${esc(r.cmd)}</code>${by}${took} <span class="dim">${esc(clock(r.at, tz))}</span>${tail}</li>`
      }).join('') + '</ol>')
  }
  if (b?.cmds?.length) {
    const total = b.cmdTotal ?? { count: b.cmds.length, ms: b.cmds.reduce((n, c) => n + c.ms, 0) }
    const slowest = [...b.cmds].sort((x, y) => y.ms - x.ms).slice(0, 3).filter(c => c.ms >= SLOW_MS)
    parts.push(`<details class="cmds"><summary>Commands <span class="dim">${total.count} run, ${esc(duration(total.ms))} in all`
      + `${slowest.length ? `; slowest ${slowest.map(c => esc(duration(c.ms))).join(', ')}` : ''}</span></summary><ol class="cmdlist">`
      + b.cmds.map(c => {
        const by = c.by && c.by !== 'alfred' ? ` <span class="dim">(${esc(c.by)})</span>` : ''
        return `<li><span class="${c.ms >= SLOW_MS ? 'slow' : 'dim'}">${esc(duration(c.ms))}</span>${c.ok ? '' : ' <span class="res failrun">error</span>'} <code>${esc(c.cmd)}</code>${by}</li>`
      }).join('') + '</ol></details>')
  }
  if (b?.lastError && !b.failure && !ENDED.has(j.state)) {
    parts.push(`<details class="lasterr"><summary>Last tool error: ${esc(b.lastError.what)} <span class="dim">${esc(clock(b.lastError.at, tz))}</span></summary><pre>${esc(b.lastError.lines.join('\n'))}</pre></details>`)
  }
  if (j.receiptArtifact) parts.push(`<div class="dim">Receipt${j.receiptPartial ? ' (partial)' : ''}: ask Dan to show ${esc(j.receiptArtifact)}.</div>`)
  return `<details class="job"${open ? ' open' : ''}>${head}<div class="body">${parts.join('')}</div></details>`
}

const CSS = `
:root{color-scheme:dark}
body{margin:0;padding:14px 16px;font:13px/1.45 system-ui,Segoe UI,sans-serif;background:#0d1424;color:#dfe6f3}
h2{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#8ea2c4;margin:18px 0 6px}
h4{margin:10px 0 4px;font-size:12px;color:#b9c6dc}
.top{display:flex;justify-content:space-between;align-items:baseline;gap:8px}
.top h1{font-size:16px;margin:0}
.dim{color:#7f8ba3;font-weight:normal}
.empty{color:#7f8ba3;padding:4px 2px}
.job{background:#141d31;border:1px solid #24304a;border-radius:10px;margin:6px 0;padding:0 10px}
.job>summary{cursor:pointer;padding:8px 0;list-style:none;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.job>summary::-webkit-details-marker{display:none}
.id{font-weight:600;color:#9fc3ff}
.title{flex:1;min-width:160px}
.pill{font-size:11px;padding:1px 8px;border-radius:99px;background:#2a3550}
.s-building,.s-testing,.s-pushing,.s-approved{background:#1f4a7a}
.s-checking{background:#5a4a1a}.s-awaiting_review{background:#6a4a10}
.s-done{background:#1f5a3a}.s-failed{background:#7a2330}.s-cancelled{background:#444}
.money{font-size:12px;color:#b9c6dc}
.body{padding:0 0 10px}
.meta{color:#7f8ba3;font-size:12px}
.wait{margin:6px 0;padding:6px 8px;border-radius:6px;background:#3b2f10;color:#ffd98a}
.now{margin:6px 0;color:#9fe0ff}
.fail{margin:6px 0;padding:6px 8px;border-radius:6px;background:#3a1620;color:#ffc2c8}
pre{margin:4px 0 2px;padding:6px 8px;background:#0a0f1b;border-radius:6px;font:11.5px/1.35 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:260px;overflow:auto;color:#cfd7e6}
ul.todos{list-style:none;margin:0;padding:0}
ul.todos li{padding:1px 0}
.mark{display:inline-block;width:18px}
.t-completed{color:#8fd6a8}.t-in_progress{color:#9fe0ff;font-weight:600}.t-pending{color:#b0b8c8}
ol.runs{margin:0;padding-left:20px}
.res{font-size:11px;font-weight:700}
.pass .res{color:#6fd49a}.failrun .res{color:#ff7d8a}
code{font:12px ui-monospace,Consolas,monospace;color:#e5d7a8}
.helpers{list-style:none;margin:0;padding:0}.helpers li{padding:1px 0}.h-run b{color:#9fe0ff}.h-done{color:#8fd6a8}.hact{margin-left:18px;color:#9fe0ff;font-size:12px}
.lasterr summary{cursor:pointer;color:#ffb3a0;font-size:12px}
.cmds summary{cursor:pointer;font-size:12px;color:#b9c6dc;margin-top:8px}
ol.cmdlist{margin:2px 0 0;padding-left:20px;font-size:12px}
.slow{color:#ffcf7a;font-weight:600}
`

const TICK = `<script>
function tick(){var n=Date.now();document.querySelectorAll('[data-at]').forEach(function(e){var t=Date.parse(e.getAttribute('data-at'));if(!t){e.textContent='';return}var s=Math.max(0,Math.round((n-t)/1000));e.textContent=s<60?s+' s ago':Math.round(s/60)+' min ago'})}
tick();setInterval(tick,1000);
</script>`

/** The whole dashboard page. */
export function renderJobsBoard(all: BoardJob[], opts: { now: number; timeZone: string }): string {
  const tz = opts.timeZone
  const jobs = all.filter(j => !j.id.startsWith('q'))
  const waiting = jobs.filter(j => sectionOf(j) === 'waiting')
  const running = jobs.filter(j => sectionOf(j) === 'running')
  const recent = jobs.filter(j => sectionOf(j) === 'recent').sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT)
  const today = dayOf(opts.now, tz)
  const todays = jobs.filter(j => dayOf(j.updatedAt, tz) === today)
  const spent = todays.reduce((sum, j) => sum + (j.spentUsd ?? 0), 0)
  const planSpent = todays.reduce((sum, j) => sum + (j.planCost?.usd ?? 0), 0)
  const planNote = planSpent > 0 ? ` (plan phases $${planSpent.toFixed(2)})` : ''
  const section = (title: string, list: BoardJob[], open: (j: BoardJob) => boolean, none: string) =>
    `<h2>${esc(title)} <span class="dim">${list.length}</span></h2>` + (list.length ? list.map(j => jobCard(j, open(j), tz)).join('') : `<div class="empty">${esc(none)}</div>`)
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(BOARD_TITLE)}</title><style>${CSS}</style></head><body>`
    + `<div class="top"><h1>${esc(BOARD_TITLE)}</h1><span class="dim">updated ${esc(clock(opts.now, tz))} · today $${spent.toFixed(2)} on ${todays.length} job${todays.length === 1 ? '' : 's'}${planNote}</span></div>`
    + section('Waiting for you', waiting, () => true, 'Nothing needs you.')
    + section('Running', running, () => true, 'Alfred is not working on anything.')
    + section('Recent', recent, j => j.state === 'failed' && opts.now - j.updatedAt < 3_600_000, 'No finished jobs yet.')
    + `${TICK}</body></html>`
}
