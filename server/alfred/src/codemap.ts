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
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Runs the tool; rejects with a MapError when it fails. */
export type MapRunner = (args: string[], cwd: string, timeoutMs: number) => Promise<void>

export interface MapResult { ok: boolean; ms: number; error?: string; code?: number | string }

/** A failed run: the exit code (75 = another writer holds the map's lock) and the reason. */
export class MapError extends Error {
  readonly code?: number | string
  constructor(message: string, code?: number | string) { super(message); this.code = code }
}

export const MAP_BIN = 'code-review-graph'
export const MAP_DIR = '.code-review-graph'
/** code-review-graph exits 75 (EX_TEMPFAIL) when another writer holds write.lock: a skip, not a fault. */
export const MAP_BUSY = 75

/** The environment the tool runs with: offline, quiet, two parser processes, nothing of the worker's own. */
export function mapEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // CRG's parser pool defaults to min(cpu_count, 8), and the container sees the host's CPUs, not its limit.
  return { PATH: base.PATH, HOME: base.HOME, LANG: 'C.UTF-8', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONDONTWRITEBYTECODE: '1', CRG_PARSE_WORKERS: '2' }
}

/** The useful line of a failure: the first stderr line that is not INFO/WARNING chatter, else the message's first line. */
export function reasonOf(stderr: string, message: string): string {
  const lines = stderr.split('\n').map(l => l.trim()).filter(Boolean)
  const line = lines.find(l => !/^(INFO|WARNING|DEBUG)\b/.test(l)) ?? lines[lines.length - 1] ?? message.split('\n')[0] ?? ''
  return line.slice(0, 240)
}

/** The worker's lock beside the graph: it holds it exclusively while writing; Alfred's lookups take it shared. */
export const MAP_LOCK = '.alfred-lock'
/** The real tool. /usr/local/bin/code-review-graph in the image is a wrapper that waits for the worker's lock. */
export const REAL_BIN = '/opt/codemap/bin/code-review-graph'

/**
 * The map's folder with its own "ignore everything" file, made before the tool runs, so the graph is
 * kept out of git even if the tool's own .gitignore write fails (it ignores errors there). The
 * checkout's .git/info/exclude names the folder too (startJob).
 */
export function prepareMapDir(repo: string): string {
  const dir = join(repo, MAP_DIR)
  mkdirSync(dir, { recursive: true })
  const ignore = join(dir, '.gitignore')
  if (!existsSync(ignore)) writeFileSync(ignore, '# Alfred\'s code map: never committed.\n*\n')
  const lock = join(dir, MAP_LOCK)
  if (!existsSync(lock)) writeFileSync(lock, '')
  return lock
}

const FLOCK = ['/usr/bin/flock', '/bin/flock'].find(f => existsSync(f))

function defaultRunner(bin: string, env: NodeJS.ProcessEnv): MapRunner {
  return (args, cwd, timeout) => new Promise((resolve, reject) => {
    const lock = prepareMapDir(cwd)
    // Exclusive while writing, so a lookup through the wrapper never reads a half-updated map.
    // A lock still held at the timeout exits 75, like the tool's own "another writer" exit.
    const [cmd, argv] = FLOCK ? [FLOCK, ['-x', '-w', String(Math.ceil(timeout / 1000)), '-E', String(MAP_BUSY), lock, bin, ...args]] : [bin, args]
    execFile(cmd, argv, { cwd, timeout, env, maxBuffer: 4 * 1024 * 1024 }, (e, _stdout, stderr) => {
      if (!e) return resolve()
      const x = e as NodeJS.ErrnoException & { killed?: boolean; signal?: string }
      const code = typeof x.code === 'number' ? x.code : x.killed ? 'timeout' : x.code ?? x.signal
      reject(new MapError(reasonOf(String(stderr ?? ''), x.message), code))
    })
  })
}

/** Whether one shell command (or any part of a && / ; / | chain) asks the code map something. */
export function isMapCall(cmd: string): boolean {
  return mapParts(cmd).length > 0
}

/** The code-review-graph subcommand of each part of a command that runs it ('' when none is given). */
function mapParts(cmd: string): string[] {
  const out: string[] = []
  for (const p of cmd.split(/&&|\|\||[;|\n]/)) {
    const words = p.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '').split(/\s+/)
    const at = words[0] === 'uvx' || words[0] === 'npx' ? 1 : 0
    const w = words[at] ?? ''
    if (w === MAP_BIN || w.endsWith(`/${MAP_BIN}`)) out.push(words.slice(at + 1).find(x => !x.startsWith('-')) ?? '')
  }
  return out
}

/** Subcommands only the worker may run: they write the map, the repo's config or start servers. */
const WRITERS = new Set(['build', 'update', 'install', 'init', 'uninstall', 'watch', 'serve', 'mcp', 'daemon', 'embed', 'postprocess', 'enrich', 'forget', 'register', 'unregister', 'hook-update', 'wiki', 'visualize'])

/** Why Alfred or a helper may not run this map command, or undefined. */
export function mapRefusal(cmd: string): string | undefined {
  const bad = mapParts(cmd).find(sub => WRITERS.has(sub))
  return bad === undefined ? undefined
    : `code-review-graph ${bad} is the worker's job: it builds and updates the map itself after every edit. Ask it (impact, query, search, detect-changes) instead`
}

/**
 * One map per checkout. build() makes it from nothing; refresh() re-parses only the files that
 * changed. Calls for one checkout never overlap: while one runs, further refreshes fold into a
 * single one that runs after it (a burst of edits costs at most two updates). A refresh that fails
 * (or finds the lock busy) is tried once more. Full builds take turns across all checkouts, so
 * several jobs starting together don't run several parser pools at once.
 */
export class CodeMap {
  private readonly run: MapRunner
  private readonly timeoutMs: number
  private readonly buildTimeoutMs: number
  private readonly retryDelayMs: number
  /** The last call queued for each checkout (calls run one after another). */
  private readonly chains = new Map<string, Promise<MapResult>>()
  /** A refresh that has not started yet: later edits fold into it. */
  private readonly pending = new Map<string, Promise<MapResult>>()
  /** Full builds, one at a time across checkouts. */
  private builds: Promise<unknown> = Promise.resolve()
  /** Checkouts whose last update failed: the map is behind the files. */
  private readonly behind = new Set<string>()
  readonly enabled: boolean

  constructor(opts: { enabled?: boolean; run?: MapRunner; bin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; buildTimeoutMs?: number; retryDelayMs?: number } = {}) {
    this.enabled = opts.enabled ?? true
    this.timeoutMs = opts.timeoutMs ?? 120_000
    this.buildTimeoutMs = opts.buildTimeoutMs ?? 300_000
    this.retryDelayMs = opts.retryDelayMs ?? 3_000
    this.run = opts.run ?? defaultRunner(opts.bin ?? (existsSync(REAL_BIN) ? REAL_BIN : MAP_BIN), mapEnv(opts.env ?? process.env))
  }

  private queue(repo: string, args: () => string[], onStart?: () => void): Promise<MapResult> {
    const prev = this.chains.get(repo) ?? Promise.resolve<MapResult>({ ok: true, ms: 0 })
    const p = prev.then(async (): Promise<MapResult> => {
      try { onStart?.() } catch { /* bookkeeping only */ }
      const a = args()
      const exec = () => this.timed(a, repo)
      if (a[0] !== 'build') return exec()
      // A full build waits its turn behind other checkouts' builds.
      const turn = this.builds.then(exec, exec)
      this.builds = turn.catch(() => undefined)
      return turn
    })
    this.chains.set(repo, p)
    void p.then(() => { if (this.chains.get(repo) === p) this.chains.delete(repo) }, () => undefined)
    return p
  }

  private async timed(args: string[], repo: string): Promise<MapResult> {
    const t0 = Date.now()
    try {
      await this.run(args, repo, args[0] === 'build' ? this.buildTimeoutMs : this.timeoutMs)
      this.behind.delete(repo)
      return { ok: true, ms: Date.now() - t0 }
    } catch (e) {
      this.behind.add(repo)
      const code = e instanceof MapError ? e.code : undefined
      const why = e instanceof Error ? e.message.split('\n')[0]!.slice(0, 240) : String(e)
      return { ok: false, ms: Date.now() - t0, error: code === MAP_BUSY ? `another writer held the map's lock (${why})` : why, ...(code !== undefined ? { code } : {}) }
    }
  }

  /** The whole map, from nothing. */
  build(repo: string): Promise<MapResult> {
    if (!this.enabled) return Promise.resolve({ ok: false, ms: 0, error: 'the code map is off' })
    return this.queue(repo, () => ['build', '-q'])
  }

  /** Bring the map up to date with the files that changed (a full build if there is none yet). */
  refresh(repo: string, retry = true): Promise<MapResult> {
    if (!this.enabled) return Promise.resolve({ ok: false, ms: 0, error: 'the code map is off' })
    const waiting = this.pending.get(repo)
    if (waiting !== undefined) return waiting
    // Decided when it runs: a build still queued ahead of it makes the database.
    const p = this.queue(repo, () => existsSync(join(repo, MAP_DIR, 'graph.db')) ? ['update', '-q'] : ['build', '-q'], () => this.pending.delete(repo))
      .then(async r => {
        if (r.ok || !retry) return r
        // Once more after a pause (a busy lock clears, a killed run is redone); later edits fold into it.
        await new Promise(res => setTimeout(res, this.retryDelayMs))
        return this.refresh(repo, false)
      })
    this.pending.set(repo, p)
    return p
  }

  /** Whether the last run for this checkout failed, so the map may be behind the files. */
  isBehind(repo: string): boolean { return this.behind.has(repo) }

  /** Waits (at most maxMs) for whatever is running or queued for this checkout; true when it finished. */
  async idle(repo: string, maxMs = 15_000): Promise<boolean> {
    const p = this.chains.get(repo)
    if (p === undefined) return true
    let timer: NodeJS.Timeout | undefined
    const done = await Promise.race([p.then(() => true, () => true), new Promise<boolean>(res => { timer = setTimeout(() => res(false), maxMs) })])
    clearTimeout(timer)
    return done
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
  return `Finding the way: ${c.mapCalls} code-map lookups, ${c.reads} file reads, ${c.searches} searches, ${c.shell} shell commands in all, lookups included (whole job, helpers included).`
}
