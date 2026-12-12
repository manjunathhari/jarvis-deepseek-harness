/**
 * Alfred's code map: code-review-graph (MIT, pinned in the image) parses his checkout with
 * Tree-sitter into one SQLite graph of functions, classes, imports, calls and tests, so he can
 * ask "who calls this", "what does changing this file touch" instead of reading files to find out.
 *
 * Nobody updates it by hand. The worker builds it with the checkout (start of every job), brings
 * it up to date when the build starts (after anything changed while discussing is set aside) and
 * after every edit Alfred or a helper makes. It runs offline with no keys: the core package makes
 * no network calls (embeddings, the only part that would, are not installed).
 *
 * The graph lives in the checkout's own .code-review-graph/ folder, which the tool marks
 * ignored (its own .gitignore says "*"), so it never shows in git status, a stash or a commit.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export type MapRunner = (args: string[], cwd: string, timeoutMs: number) => Promise<void>

export interface MapResult { ok: boolean; ms: number; error?: string }

export const MAP_BIN = 'code-review-graph'
export const MAP_DIR = '.code-review-graph'

const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 200)

/** The environment the tool runs with: offline, quiet, nothing of the worker's own. */
export function mapEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { PATH: base.PATH, HOME: base.HOME, LANG: 'C.UTF-8', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONDONTWRITEBYTECODE: '1' }
}

function defaultRunner(bin: string, env: NodeJS.ProcessEnv): MapRunner {
  return (args, cwd, timeout) => new Promise((resolve, reject) => {
    execFile(bin, args, { cwd, timeout, env, maxBuffer: 4 * 1024 * 1024 }, e => (e ? reject(e) : resolve()))
  })
}

/** Whether one shell command (or any part of a && / ; / | chain) asks the code map something. */
export function isMapCall(cmd: string): boolean {
  return cmd.split(/&&|\|\||[;|\n]/).some(p => {
    const words = p.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '').split(/\s+/)
    const w = words[0] === 'uvx' || words[0] === 'npx' ? words[1] : words[0]
    return w === MAP_BIN || (w ?? '').endsWith(`/${MAP_BIN}`)
  })
}

/**
 * One map per checkout. build() makes it from nothing; refresh() re-parses only the files that
 * changed. Calls for one checkout never overlap: while one runs, further refreshes fold into a
 * single one that runs after it (a burst of edits costs at most two updates).
 */
export class CodeMap {
  private readonly run: MapRunner
  private readonly timeoutMs: number
  /** The last call queued for each checkout (calls run one after another). */
  private readonly chains = new Map<string, Promise<MapResult>>()
  /** A refresh that has not started yet: later edits fold into it. */
  private readonly pending = new Map<string, Promise<MapResult>>()
  readonly enabled: boolean

  constructor(opts: { enabled?: boolean; run?: MapRunner; bin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
    this.enabled = opts.enabled ?? true
    this.timeoutMs = opts.timeoutMs ?? 300_000
    this.run = opts.run ?? defaultRunner(opts.bin ?? MAP_BIN, mapEnv(opts.env ?? process.env))
  }

  private queue(repo: string, args: () => string[], onStart?: () => void): Promise<MapResult> {
    const prev = this.chains.get(repo) ?? Promise.resolve<MapResult>({ ok: true, ms: 0 })
    const p = prev.then(async () => {
      onStart?.()
      const t0 = Date.now()
      try {
        await this.run(args(), repo, this.timeoutMs)
        return { ok: true, ms: Date.now() - t0 }
      } catch (e) {
        return { ok: false, ms: Date.now() - t0, error: firstLine(e) }
      }
    })
    this.chains.set(repo, p)
    void p.then(() => { if (this.chains.get(repo) === p) this.chains.delete(repo) })
    return p
  }

  /** The whole map, from nothing. */
  build(repo: string): Promise<MapResult> {
    if (!this.enabled) return Promise.resolve({ ok: false, ms: 0, error: 'the code map is off' })
    return this.queue(repo, () => ['build', '-q'])
  }

  /** Bring the map up to date with the files that changed (a full build if there is none yet). */
  refresh(repo: string): Promise<MapResult> {
    if (!this.enabled) return Promise.resolve({ ok: false, ms: 0, error: 'the code map is off' })
    const waiting = this.pending.get(repo)
    if (waiting !== undefined) return waiting
    // Decided when it runs: a build still queued ahead of it makes the database.
    const p = this.queue(repo, () => existsSync(join(repo, MAP_DIR, 'graph.db')) ? ['update', '-q'] : ['build', '-q'], () => this.pending.delete(repo))
    this.pending.set(repo, p)
    return p
  }

  /** Waits for whatever is running or queued for this checkout. */
  idle(repo: string): Promise<void> {
    return (this.chains.get(repo) ?? Promise.resolve()).then(() => undefined)
  }
}

/** What Alfred did to find his way around one job: the numbers the receipt reports. */
export interface WorkCounts { reads: number; searches: number; mapCalls: number; shell: number }

export function emptyCounts(): WorkCounts { return { reads: 0, searches: 0, mapCalls: 0, shell: 0 } }

const READERS = new Set(['cat', 'head', 'tail', 'less', 'bat', 'nl'])
const SEARCHERS = new Set(['grep', 'rg', 'ag', 'find', 'fd', 'git-grep'])

/** Count one tool call (Alfred's or a helper's). */
export function countCall(c: WorkCounts, tool: string, args: Record<string, unknown>): void {
  if (tool === 'read') { c.reads += 1; return }
  if (tool === 'grep' || tool === 'glob') { c.searches += 1; return }
  if (tool !== 'bash') return
  const cmd = String(args.command ?? '')
  c.shell += 1
  if (isMapCall(cmd)) { c.mapCalls += 1; return }
  for (const part of cmd.split(/&&|\|\||[;|\n]/)) {
    const words = part.trim().split(/\s+/)
    const w = words[0] === 'git' && words[1] === 'grep' ? 'git-grep' : words[0] === 'sed' && words.includes('-n') ? 'cat' : (words[0] ?? '')
    if (READERS.has(w)) { c.reads += 1; break }
    if (SEARCHERS.has(w)) { c.searches += 1; break }
  }
}

/** The receipt's line: how he found his way around. */
export function countsLine(c: WorkCounts | undefined): string {
  if (c === undefined) return ''
  return `Finding the way: ${c.mapCalls} code-map lookups, ${c.reads} file reads, ${c.searches} searches, ${c.shell} shell commands (whole job, helpers included).`
}
