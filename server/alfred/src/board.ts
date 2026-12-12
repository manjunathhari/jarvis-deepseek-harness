/**
 * What the Jobs dashboard shows for one job, kept by the worker as Alfred works:
 * his own checklist (todo_write), what he is doing now, every test run with its
 * result, and, when the job stops, the step it stopped at, the error and the last
 * log lines. The relay turns it into the dashboard (relay/src/alfred-board.ts).
 */

export type TodoStatus = 'pending' | 'in_progress' | 'completed'
export interface BoardTodo { content: string; status: TodoStatus }
export interface BoardRun { cmd: string; pass: boolean; by: string; at: string; tail?: string[]; ms?: number }
/** One shell command anyone ran in the build, with how long it took (to see where the time goes). */
export interface BoardCmd { cmd: string; ms: number; ok: boolean; by: string; at: string }
/** One of Alfred's helpers (subagents): who, what it was given, what it did last, and whether it has finished. */
export interface BoardHelper { name: string; task?: string; action?: string; at?: string; done: boolean }
export interface Board {
  todos: BoardTodo[]
  /** His helpers, in the order he started them. */
  helpers?: BoardHelper[]
  action?: string
  actionAt?: string
  runs: BoardRun[]
  /** The latest shell commands with their durations (newest last), and the totals over the whole build. */
  cmds?: BoardCmd[]
  cmdTotal?: { count: number; ms: number }
  /** The last tool that failed: which, when, and the end of what it said. */
  lastError?: { what: string; at: string; lines: string[] }
  failure?: { step: string; error: string; log: string[] }
}

export const MAX_RUNS = 30
export const MAX_CMDS = 25
const MAX_LINE = 300

export function emptyBoard(): Board { return { todos: [], runs: [] } }

/** The checklist from todo_write's arguments (DSH: todos[] of content/status). */
export function todosFrom(args: Record<string, unknown>): BoardTodo[] | undefined {
  if (!Array.isArray(args.todos)) return undefined
  const out: BoardTodo[] = []
  for (const t of args.todos.slice(0, 40)) {
    if (typeof t !== 'object' || t === null) continue
    const o = t as Record<string, unknown>
    const content = String(o.content ?? o.title ?? o.text ?? o.activeForm ?? '').trim().slice(0, 200)
    if (!content) continue
    const raw = String(o.status ?? 'pending')
    const status: TodoStatus = raw === 'completed' || raw === 'done' ? 'completed' : raw === 'in_progress' || raw === 'active' ? 'in_progress' : 'pending'
    out.push({ content, status })
  }
  return out
}

const rel = (p: unknown, repo: string) => String(p ?? '').replace(`${repo}/`, '').slice(0, 80)

/** One line for "now": what a tool call is doing, in plain words. */
export function describeCall(name: string, args: Record<string, unknown>, repo: string): string {
  const cut = (s: string, n = 100) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
  switch (name) {
    case 'bash': {
      const d = String(args.description ?? '').trim()
      const c = (String(args.command ?? '').split('\n')[0] ?? '').trim()
      return d ? `${cut(d, 60)}: ${cut(c, 70)}` : `running ${cut(c, 90)}`
    }
    case 'read': return `reading ${rel(args.file_path ?? args.path, repo)}`
    case 'write': return `writing ${rel(args.file_path ?? args.path, repo)}`
    case 'edit': case 'multi_edit': return `editing ${rel(args.file_path ?? args.path, repo)}`
    case 'grep': case 'glob': return `searching for ${cut(String(args.pattern ?? ''), 60)}`
    case 'subagent': return `starting helper ${cut(String(args.name ?? args.description ?? ''), 60)}`
    case 'wait_agent': return 'waiting for helpers'
    case 'todo_write': return 'updating the checklist'
    case 'github_read': return `reading GitHub ${cut(String(args.path ?? ''), 60)}`
    case 'ask_dan': return 'waiting for an answer from Dan'
    case 'code_map': return `asking the code map: ${cut(`${String(args.ask ?? '')} ${String(args.target ?? '')}`.trim(), 60)}`
    case 'write_receipt': return 'writing the receipt'
    case 'web_search': return `searching the web for ${cut(String(args.query ?? ''), 60)}`
    case 'web_fetch': return `reading ${cut(String(args.url ?? ''), 80)}`
    default: return name.replace(/_/g, ' ')
  }
}

/** The last n non-empty lines of a tool's output, colour codes removed. */
export function tailLines(text: string, n = 20): string[] {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '\n')
  return clean.split('\n').map(l => l.trimEnd()).filter(l => l.trim() !== '').slice(-n).map(l => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE - 1)}…` : l))
}

export function addRun(b: Board, run: BoardRun): void {
  b.runs.push(run)
  if (b.runs.length > MAX_RUNS) b.runs.splice(0, b.runs.length - MAX_RUNS)
  // Only the failing runs and the latest keep their output.
  for (const r of b.runs.slice(0, -1)) if (r.pass) delete r.tail
}

/** A finished shell command: kept in the latest list, counted in the totals. */
export function addCmd(b: Board, c: BoardCmd): void {
  const list = (b.cmds ??= [])
  list.push({ ...c, cmd: c.cmd.slice(0, 200), ms: Math.max(0, Math.round(c.ms)) })
  if (list.length > MAX_CMDS) list.splice(0, list.length - MAX_CMDS)
  const t = (b.cmdTotal ??= { count: 0, ms: 0 })
  t.count += 1
  t.ms += Math.max(0, Math.round(c.ms))
}

/** "850 ms", "42 s", "3 min 05 s". */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} s`
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`
}

/** Where the job stopped: the step in progress (else the last action), the error, and the log lines. */
export function failureOf(b: Board, error: string): NonNullable<Board['failure']> {
  const doing = b.todos.find(t => t.status === 'in_progress')?.content
    ?? b.todos.find(t => t.status === 'pending')?.content
  const step = doing ?? b.action ?? 'before any step started'
  const lastRun = b.runs.at(-1)
  const log = lastRun !== undefined && !lastRun.pass && lastRun.tail?.length
    ? [`$ ${lastRun.cmd}`, ...lastRun.tail]
    : b.lastError !== undefined ? [`${b.lastError.what}:`, ...b.lastError.lines] : []
  return { step: step.slice(0, 200), error: error.slice(0, 500), log }
}

export const MAX_HELPERS = 12

/** A helper has started (named by its short id until its real name is known). */
export function addHelper(b: Board, name: string, task?: string): void {
  const list = (b.helpers ??= [])
  if (list.some(h => h.name === name)) return
  list.push({ name: name.slice(0, 40), ...(task ? { task: task.slice(0, 120) } : {}), done: false })
  if (list.length > MAX_HELPERS) list.splice(0, list.length - MAX_HELPERS)
}

/** The helper's real name (reviewer, survey-1...) once DSH publishes it. */
export function renameHelper(b: Board, from: string, to: string): void {
  const h = b.helpers?.find(x => x.name === from)
  if (h !== undefined && !b.helpers!.some(x => x.name === to)) h.name = to.slice(0, 40)
}

/** What a helper is doing now (and that it is working again, if it had gone idle). */
export function helperAction(b: Board, name: string, action: string, at: string): void {
  const h = b.helpers?.find(x => x.name === name)
  if (h === undefined) return
  h.action = action.slice(0, 160)
  h.at = at
  h.done = false
  if (h.task === undefined) h.task = action.slice(0, 120)
}

export function helperDone(b: Board, name: string, done = true): void {
  const h = b.helpers?.find(x => x.name === name)
  if (h !== undefined) h.done = done
}

/** One line for the receipt and the dashboard row: "2 (survey, reviewer)". */
export function helpersLine(helpers: readonly BoardHelper[] | undefined): string {
  if (!helpers?.length) return 'none'
  return `${helpers.length} (${helpers.map(h => h.name).join(', ')})`
}

/** The receipt's Helpers section: each helper, its task and the last thing it did. */
export function helpersReceipt(helpers: readonly BoardHelper[] | undefined): string {
  if (!helpers?.length) return 'Helpers: none.'
  return [`Helpers: ${helpersLine(helpers)}`, ...helpers.map(h => `- ${h.name}: ${h.task ?? 'no task given'}${h.action && h.action !== h.task ? ` (last: ${h.action})` : ''}`)].join('\n')
}
