/**
 * Alfred's code map: code-review-graph (MIT, pinned in the image) parses his checkout with
 * Tree-sitter into one SQLite graph of functions, classes, imports, calls and tests, so he can
 * ask "who calls this", "what does changing this file touch" instead of reading files to find out.
 *
 * Nobody updates it by hand. The worker builds it with the checkout (start of every job), brings
 * it up to date when the build starts (after anything changed while discussing is set aside) and
 * updates it when he asks it, after a quiet minute, and before the receipt. It runs offline with no keys: the core package makes
 * no network calls (embeddings, the only part that would, are not installed).
 *
 * The graph lives in the checkout's own .code-review-graph/ folder, which the tool marks
 * ignored (its own .gitignore says "*"), so it never shows in git status, a stash or a commit.
 */
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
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
  // A symlinked folder would have the worker write (and lock) outside the checkout: replace it.
  try { if (lstatSync(dir).isSymbolicLink()) unlinkSync(dir) } catch { /* not there yet */ }
  mkdirSync(dir, { recursive: true })
  const real = realpathSync(dir)
  if (real !== join(realpathSync(repo), MAP_DIR)) throw new MapError(`the map folder resolves outside the checkout (${real})`, 'outside')
  const ignore = join(dir, '.gitignore')
  if (!existsSync(ignore)) writeFileSync(ignore, '# Alfred\'s code map: never committed.\n*\n')
  const lock = join(dir, MAP_LOCK)
  if (!existsSync(lock)) writeFileSync(lock, '')
  return lock
}

const FLOCK = ['/usr/bin/flock', '/bin/flock'].find(f => existsSync(f))

const NICE = ['/usr/bin/nice', '/bin/nice'].find(f => existsSync(f))
const IONICE = ['/usr/bin/ionice', '/bin/ionice'].find(f => existsSync(f))

/**
 * The map gives way to Alfred's own work but is never starved: low CPU priority (nice 10) and the
 * lowest best-effort disk class. The idle disk class (-c 3) only runs when nothing else touches the
 * disk, which on a busy box meant a first build that never finished (j20: timed out after 300 s).
 */
export function lowPriority([cmd, argv]: [string, string[]], nice: string | null | undefined = NICE, ionice: string | null | undefined = IONICE): [string, string[]] {
  let out: [string, string[]] = [cmd, argv]
  if (ionice) out = [ionice, ['-c', '2', '-n', '7', '-t', out[0], ...out[1]]]
  if (nice) out = [nice, ['-n', '10', out[0], ...out[1]]]
  return out
}

/** How long a run waits for the map's lock before it gives up with exit 75 (the work's own time is separate). */
export const LOCK_WAIT_S = 15

/**
 * Runs one command in its own process group and kills the whole group (flock and the tool under
 * it) when the time is up, so a timed-out run never lives on holding the lock.
 */
export function runGroup(cmd: string, argv: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBytes?: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const max = opts.maxBytes ?? 16 * 1024 * 1024
    let child: ReturnType<typeof spawn>
    try { child = spawn(cmd, argv, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) { reject(new MapError(e instanceof Error ? e.message : String(e))); return }
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    let killed: 'timeout' | 'output' | undefined
    const kill = (why: 'timeout' | 'output') => {
      killed ??= why
      try { process.kill(-child.pid!, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* gone */ } }
    }
    const timer = setTimeout(() => kill('timeout'), opts.timeoutMs)
    child.stdout!.on('data', (b: Buffer) => { size += b.length; if (size > max) kill('output'); else out.push(b) })
    child.stderr!.on('data', (b: Buffer) => { if (err.length < 64) err.push(b) })
    child.on('error', e => { clearTimeout(timer); reject(new MapError(e.message, (e as NodeJS.ErrnoException).code)) })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (killed === 'timeout') return reject(new MapError(`timed out after ${Math.round(opts.timeoutMs / 1000)} s`, 'timeout'))
      if (killed === 'output') return reject(new MapError('the answer was too long', 'output'))
      if (code === 0) return resolve(Buffer.concat(out).toString('utf8'))
      reject(new MapError(reasonOf(Buffer.concat(err).toString('utf8'), `exit ${code ?? signal}`), code ?? signal ?? undefined))
    })
  })
}

/** The worker's writer: an exclusive lock (waited for at most LOCK_WAIT_S), then the tool's own time. */
function defaultRunner(bin: string, env: NodeJS.ProcessEnv): MapRunner {
  return async (args, cwd, timeout) => {
    const lock = prepareMapDir(cwd)
    // Exclusive while writing, so a lookup through the wrapper never reads a half-updated map.
    // A lock still held after the wait exits 75, like the tool's own "another writer" exit.
    const [cmd, argv] = lowPriority(FLOCK ? [FLOCK, ['-x', '-w', String(LOCK_WAIT_S), '-E', String(MAP_BUSY), lock, bin, ...args]] : [bin, args])
    await runGroup(cmd, argv, { cwd, env, timeoutMs: timeout + LOCK_WAIT_S * 1000, maxBytes: 4 * 1024 * 1024 })
  }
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
    if (w === MAP_BIN || w.endsWith(`/${MAP_BIN}`)) out.push(subcommandOf(words.slice(at + 1)))
  }
  return out
}

/** Every subcommand of code-review-graph 2.4.0. */
const SUBCOMMANDS = new Set(['install', 'init', 'uninstall', 'build', 'update', 'postprocess', 'embed', 'watch', 'status', 'context-history', 'forget', 'visualize', 'wiki', 'register', 'unregister', 'repos', 'eval', 'detect-changes', 'enrich', 'hook-update', 'hook-status', 'dead-code', 'query', 'impact', 'search', 'flows', 'flow', 'communities', 'community', 'architecture', 'large-functions', 'refactor', 'serve', 'mcp', 'daemon'])
/** The ones that only read the map: everything else (build, update, install, serve, refactor...) is the worker's or nobody's. */
export const MAP_READERS = new Set(['query', 'impact', 'search', 'detect-changes', 'status', 'flows', 'flow', 'communities', 'community', 'architecture', 'large-functions', 'dead-code', 'hook-status'])

/**
 * The subcommand of one invocation: the first argument that names one, wherever options put it
 * ("--repo . update" is update). '' when only -h / -v are given; '?' when there is no subcommand at all.
 */
function subcommandOf(args: string[]): string {
  const sub = args.find(a => SUBCOMMANDS.has(a))
  if (sub !== undefined) return sub
  return args.length > 0 && args.every(a => /^(-h|--help|-v|--version)$/.test(a)) ? '' : '?'
}

/** Why Alfred or a helper may not run this map command, or undefined. Only reading subcommands pass. */
export function mapRefusal(cmd: string): string | undefined {
  const bad = mapParts(cmd).find(sub => sub !== '' && !MAP_READERS.has(sub))
  return bad === undefined ? undefined
    : `code-review-graph ${bad === '?' ? 'without a reading subcommand' : bad} is not for you: the worker builds and updates the map itself: it updates when you ask it, after a quiet minute, and before the receipt. Ask it with the code_map tool (or code-review-graph query, impact, search, detect-changes) instead`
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
  /** Checkouts whose last full build did not finish: a half-written graph.db is rebuilt, never updated. */
  private readonly unbuilt = new Set<string>()
  /** Checkouts whose last update failed: the map is behind the files. */
  private readonly behind = new Set<string>()
  readonly enabled: boolean
  /** Lazy updates: checkouts edited since the map's last update, their quiet timers and first edit time. */
  private readonly stale = new Map<string, { timer?: NodeJS.Timeout; since: number; done: Array<(r: MapResult) => void> }>()
  private readonly quietMs: number
  private readonly maxDeferMs: number
  private readonly busy: (repo: string) => boolean

  constructor(opts: { enabled?: boolean; run?: MapRunner; bin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; buildTimeoutMs?: number; retryDelayMs?: number; quietMs?: number; maxDeferMs?: number; busy?: (repo: string) => boolean } = {}) {
    this.quietMs = opts.quietMs ?? 60_000
    this.maxDeferMs = opts.maxDeferMs ?? 10 * 60_000
    this.busy = opts.busy ?? (() => false)
    this.enabled = opts.enabled ?? true
    this.timeoutMs = opts.timeoutMs ?? 120_000
    this.buildTimeoutMs = opts.buildTimeoutMs ?? 600_000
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
      if (args[0] === 'build') this.unbuilt.delete(repo)
      this.behind.delete(repo)
      return { ok: true, ms: Date.now() - t0 }
    } catch (e) {
      this.behind.add(repo)
      if (args[0] === 'build') this.unbuilt.add(repo)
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
    const p = this.queue(repo, () => existsSync(join(repo, MAP_DIR, 'graph.db')) && !this.unbuilt.has(repo) ? ['update', '-q'] : ['build', '-q'], () => this.pending.delete(repo))
      .then(async r => {
        if (r.ok || !retry) return r
        // Once more after a pause (a busy lock clears, a killed run is redone); later edits fold into it.
        await new Promise(res => setTimeout(res, this.retryDelayMs))
        return this.refresh(repo, false)
      })
    this.pending.set(repo, p)
    return p
  }

  /**
   * An edit happened: the map is stale. It is brought up to date lazily, when someone asks it
   * (fresh) or after quietMs without edits, and not while a command runs in the checkout (tests
   * on a 2-CPU box must not share it with a parser pool), unless that has gone on for maxDeferMs.
   * onDone gets the update's result (once per stale period, for each caller).
   */
  markStale(repo: string, onDone?: (r: MapResult) => void): void {
    if (!this.enabled) return
    let st = this.stale.get(repo)
    if (st === undefined) { st = { since: Date.now(), done: [] }; this.stale.set(repo, st) }
    if (onDone) st.done.push(onDone)
    this.arm(repo, this.quietMs)
  }

  private arm(repo: string, ms: number): void {
    const st = this.stale.get(repo)
    if (st === undefined) return
    clearTimeout(st.timer)
    st.timer = setTimeout(() => {
      if (this.busy(repo) && Date.now() - st.since < this.maxDeferMs) { this.arm(repo, Math.min(this.quietMs, 15_000)); return }
      void this.flush(repo)
    }, ms)
    st.timer.unref?.()
  }

  /** Update now if stale (one update for every edit since the last one). */
  private flush(repo: string): Promise<MapResult> {
    const st = this.stale.get(repo)
    if (st === undefined) return Promise.resolve({ ok: true, ms: 0 })
    clearTimeout(st.timer)
    this.stale.delete(repo)
    const p = this.refresh(repo)
    void p.then(r => { for (const f of st.done) { try { f(r) } catch { /* bookkeeping only */ } } })
    return p
  }

  /** Whether edits are waiting for an update. */
  isStale(repo: string): boolean { return this.stale.has(repo) }

  /** Before a lookup: bring a stale map up to date, or wait for a running update (at most maxMs). True when current. */
  async fresh(repo: string, maxMs = 30_000): Promise<boolean> {
    if (this.stale.has(repo)) void this.flush(repo)
    return this.idle(repo, maxMs)
  }

  /** Forget a checkout (its job ended): no timer left behind. */
  drop(repo: string): void {
    const st = this.stale.get(repo)
    if (st) { clearTimeout(st.timer); this.stale.delete(repo) }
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
  if (tool === 'code_map') { c.mapCalls += 1; return }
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

// ── Asking the map (the code_map tool) ──────────────────────────────────────

/** What the code_map tool can ask, and the code-review-graph command behind each. */
export const MAP_ASKS = ['impact', 'callers', 'callees', 'importers', 'imports', 'tests', 'file', 'search', 'changes'] as const
export type MapAsk = typeof MAP_ASKS[number]

const QUERY_OF: Partial<Record<MapAsk, string>> = { callers: 'callers_of', callees: 'callees_of', importers: 'importers_of', imports: 'imports_of', tests: 'tests_for', file: 'file_summary' }

/** The tool's arguments for one question, or why the question can't be asked. */
export function lookupArgs(ask: string, target: string): string[] | { error: string } {
  const t = target.trim()
  const words = t.split(/[\s,]+/).filter(Boolean)
  if (words.some(w => w.startsWith('-'))) return { error: 'names, paths and words only: no options' }
  switch (ask) {
    case 'impact':
      if (words.length === 0) return { error: 'impact needs the files, e.g. "server/relay/src/index.ts server/relay/src/x.ts"' }
      return ['impact', '--files', ...words.slice(0, 20), '--detail-level', 'standard']
    case 'search':
      if (!t) return { error: 'search needs words' }
      return ['search', t.slice(0, 200), '--limit', '25']
    case 'changes':
      return ['detect-changes', '--base', words[0] ?? 'main', '--brief']
    default: {
      const q = QUERY_OF[ask as MapAsk]
      if (q === undefined) return { error: `ask one of: ${MAP_ASKS.join(', ')}` }
      if (words.length !== 1) return { error: `${ask} needs one name or path` }
      return ['query', q, words[0]!]
    }
  }
}

type Node = Record<string, unknown>

/** A JSON answer as short lines: the summary, then one line per node ("name (Kind) path:12-40, call at 20"). */
export function compactAnswer(stdout: string, repo: string, maxChars = 6000): string {
  const root = repo.endsWith('/') ? repo : `${repo}/`
  const rel = (p: unknown) => String(p ?? '').split(root).join('')
  const name = (n: Node) => String(n.name ?? n.importer ?? n.file ?? n.qualified_name ?? '?')
  const line = (n: Node) => {
    const where = n.file_path ?? n.file
    const span = n.line_start !== undefined ? `:${n.line_start}${n.line_end !== undefined && n.line_end !== n.line_start ? `-${n.line_end}` : ''}` : ''
    const call = (n.call_site as { line?: unknown } | undefined)?.line
    const kind = n.kind ? ` (${String(n.kind)})` : ''
    return `- ${rel(name(n))}${kind}${where !== undefined && rel(where) !== rel(name(n)) ? ` ${rel(where)}${span}` : span}${call !== undefined ? `, call at ${String(call)}` : ''}${n.is_test === true && n.kind !== 'Test' ? ' [test]' : ''}`
  }
  let d: Node
  try {
    d = JSON.parse(stdout) as Node
    if (d === null || typeof d !== 'object' || Array.isArray(d)) throw new Error('not an object')
  } catch {
    // Text answers (detect-changes --brief): drop the token-savings box.
    const text = stdout.split('\n').filter(l => !/^[┌│└├─]/.test(l.trim())).join('\n').trim()
    return cut(rel(text), maxChars)
  }
  if (d.status !== undefined && d.status !== 'ok') return cut(`The map answered ${String(d.status)}: ${String(d.error ?? d.summary ?? '')}`, maxChars)
  const out: string[] = []
  if (d.summary) out.push(rel(d.summary))
  const lists: Array<[string, unknown]> = [['', d.results], ['Reached (outside the changed nodes), most affected first:', d.impacted_nodes]]
  for (const [head, v] of lists) {
    if (!Array.isArray(v) || v.length === 0) continue
    let nodes = v as Node[]
    if (head) nodes = [...nodes].sort((a, b) => Number(b.impact_score ?? 0) - Number(a.impact_score ?? 0))
    if (head) out.push(head)
    for (const n of nodes.slice(0, 60)) out.push(line(n))
    if (nodes.length > 60) out.push(`- ... and ${nodes.length - 60} more`)
  }
  if (Array.isArray(d.impacted_files) && d.impacted_files.length) out.push(`Other files affected: ${(d.impacted_files as unknown[]).map(rel).join(', ')}`)
  if (Array.isArray(d.unmatched_files) && d.unmatched_files.length) out.push(`Not in the map (new, or not code): ${(d.unmatched_files as unknown[]).map(rel).join(', ')}`)
  if (out.length === 0) out.push('No answer from the map.')
  return cut(out.join('\n'), maxChars)
}

function cut(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}\n... (cut: ask a narrower question)`
}

/** Runs a lookup and gives its output; rejects with a MapError. */
export type MapReader = (args: string[], cwd: string, timeoutMs: number) => Promise<string>

/** A lookup waits (up to 15 s) for the worker's exclusive lock, like the shell wrapper, then reads. */
export function defaultReader(bin: string, env: NodeJS.ProcessEnv): MapReader {
  return async (args, cwd, timeout) => {
    const lock = prepareMapDir(cwd)
    const [cmd, argv] = lowPriority(FLOCK ? [FLOCK, ['-s', '-w', String(LOCK_WAIT_S), '-E', String(MAP_BUSY), lock, bin, ...args]] : [bin, args])
    return runGroup(cmd, argv, { cwd, env, timeoutMs: timeout + LOCK_WAIT_S * 1000 })
  }
}

/** One code_map question, answered in short lines. ok false carries the reason. */
export async function askMap(read: MapReader, repo: string, ask: string, target: string, timeoutMs = 60_000): Promise<{ ok: boolean; text: string; ms: number }> {
  const t0 = Date.now()
  const args = lookupArgs(ask, target)
  if (!Array.isArray(args)) return { ok: false, text: args.error, ms: 0 }
  if (!existsSync(join(repo, MAP_DIR, 'graph.db'))) return { ok: false, text: 'The code map is not built yet (the worker builds it at the start of the job): grep meanwhile and ask again in a minute.', ms: 0 }
  try {
    return { ok: true, text: compactAnswer(await read(args, repo, timeoutMs), repo), ms: Date.now() - t0 }
  } catch (e) {
    const code = e instanceof MapError ? e.code : undefined
    const why = e instanceof Error ? e.message : String(e)
    const text = code === MAP_BUSY ? 'The map is still being built or updated: ask again in a few seconds (grep meanwhile).'
      : /no graph|no such table|database is locked/i.test(why) ? 'The code map is still being built: grep meanwhile and ask again in a minute.'
      : `The map could not answer (${why}): grep instead.`
    return { ok: false, text, ms: Date.now() - t0 }
  }
}

/**
 * The files a plan's "## Files to change" section names that exist in the checkout (any word that
 * looks like a path with an extension). New files are left out (the map can't know them yet).
 */
export function planFiles(plan: string, exists: (rel: string) => boolean): string[] {
  const m = /^##\s*Files to change\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/im.exec(plan)
  if (!m) return []
  const found = new Set<string>()
  for (const w of m[1]!.match(/[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*\.[A-Za-z0-9]+/g) ?? []) {
    const p = w.replace(/^\.\//, '')
    if (exists(p)) found.add(p)
  }
  return [...found].slice(0, 20)
}

/**
 * The code the plan copies ("mirrors memory-info.ts", "same pattern as memory_info"): files the
 * plan names outside its ## Files to change, or a tool name whose file is <name-with-dashes>.ts.
 * Resolved against the checkout's tracked files (a bare name must match one file only); test files
 * and the files to change are left out. Pushed into the build brief so Alfred sees where the
 * model lives and how it is wired before his first step, without having to ask.
 */
export function planModels(plan: string, tracked: readonly string[], changing: readonly string[], max = 2): string[] {
  const rest = plan.replace(/^##\s*Files to change\s*$[\s\S]*?(?=^##\s|(?![\s\S]))/im, '')
  const skip = new Set(changing)
  const isTest = (p: string) => /(^|\/)test(s)?\/|\.test\.|\.spec\./.test(p)
  const resolve = (name: string): string | undefined => {
    const n = name.replace(/^\.\//, '')
    if (tracked.includes(n)) return n
    if (n.includes('/')) return undefined
    const hits = tracked.filter(t => t === n || t.endsWith(`/${n}`))
    return hits.length === 1 ? hits[0] : undefined
  }
  const out: string[] = []
  const add = (p: string | undefined) => { if (p !== undefined && !skip.has(p) && !isTest(p) && !out.includes(p)) out.push(p) }
  for (const w of rest.match(/[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*\.(?:ts|tsx|mts|js|mjs|rs|py)\b/g) ?? []) add(resolve(w))
  for (const w of rest.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? []) add(resolve(`${w.replace(/_/g, '-')}.ts`))
  return out.slice(0, max)
}

/** The test file beside a model ("x.ts" -> "test/x.test.mjs" and the like), if the checkout has one. */
export function testsBeside(model: string, tracked: readonly string[]): string[] {
  const base = model.split('/').pop()!.replace(/\.[^.]+$/, '')
  return tracked.filter(t => new RegExp(`(^|/)${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(test|spec)\\.`).test(t)).slice(0, 3)
}

/** How the map itself fared in one job: its first build and the updates after edits. */
export interface MapStats { build?: MapResult; updates: number; failed: number; lastError?: string; brief?: string }

export function emptyMapStats(): MapStats { return { updates: 0, failed: 0 } }

/** The receipt's line on the map, so a map that was never there can't pass for one that was ignored. */
export function mapStatusLine(enabled: boolean, m: MapStats | undefined): string {
  if (!enabled) return 'Code map: off in this box.'
  const b = m?.build
  const built = b === undefined ? 'its first build had not finished' : b.ok ? `built in ${(b.ms / 1000).toFixed(1)} s` : `first build FAILED (${b.error ?? 'no reason given'})`
  const ups = m === undefined || m.updates === 0 ? 'no updates' : `${m.updates} update${m.updates === 1 ? '' : 's'} after edits, ${m.failed} failed${m.failed > 0 && m.lastError ? ` (last: ${m.lastError})` : ''}`
  return `Code map: ${built}; ${ups}${m?.brief ? `; build brief: ${m.brief}` : ''}.`
}
