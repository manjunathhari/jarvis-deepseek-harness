/**
 * Alfred's warm setup: a job's fresh checkout gets its dependencies the way a developer's
 * machine has them, without a slow install per job.
 *
 * - Node: each package-lock.json is installed once per lockfile content (npm ci, no install
 *   scripts) into /work/cache/node/<dir>/<lock hash>/node_modules; a job gets a hard-linked
 *   copy (seconds, almost no disk). A job that changes the lockfile simply gets a new entry.
 * - Rust: each crate's `target` is a link to a shared, kept-between-jobs directory, so a
 *   build only recompiles what changed. Crates are fetched up front (cargo fetch --locked).
 *
 * Nothing here needs or sees a secret: npm and cargo only fetch public packages.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export type Runner = (cmd: string, args: string[], opts: { cwd: string; timeout: number; env: NodeJS.ProcessEnv }) => Promise<unknown>

export interface WarmResult { node: string[]; cargo: string[]; problems: string[]; ms: number }

/** The marker the e2e scripts check to skip their own `npm ci` when node_modules already matches. */
export const LOCK_MARKER = '.lock-sha256'

const slug = (dir: string) => (dir === '.' ? 'root' : dir.replace(/[^A-Za-z0-9._-]+/g, '_'))
const hashOf = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** Directories (relative to the repo) that hold a lockfile of the given name, from git's own list. */
export function lockDirs(files: string[], name: 'package-lock.json' | 'Cargo.lock'): string[] {
  return files
    .filter(f => f === name || f.endsWith(`/${name}`))
    .filter(f => !f.split('/').includes('node_modules'))
    .map(f => dirname(f))
    .slice(0, 12)
}

/** Keep the newest few cache entries for one directory; older lockfiles go. */
function prune(dir: string, keep: number): void {
  if (!existsSync(dir)) return
  const entries = readdirSync(dir)
    .filter(n => !n.includes('.tmp-'))
    .map(n => ({ n, t: statSync(join(dir, n)).mtimeMs }))
    .sort((a, b) => b.t - a.t)
  for (const e of entries.slice(keep)) rmSync(join(dir, e.n), { recursive: true, force: true })
}

export async function warm(repo: string, cache: string, tag: string, opts: { run?: Runner; env?: NodeJS.ProcessEnv; cargoFetch?: boolean } = {}): Promise<WarmResult> {
  const t0 = Date.now()
  const run: Runner = opts.run ?? ((cmd, args, o) => exec(cmd, args, { ...o, maxBuffer: 16 * 1024 * 1024 }))
  const env = { ...(opts.env ?? process.env), npm_config_cache: join(cache, 'npm'), npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' }
  const out: WarmResult = { node: [], cargo: [], problems: [], ms: 0 }
  const listed = String(((await exec('git', ['ls-files'], { cwd: repo, maxBuffer: 64 * 1024 * 1024 })) as { stdout: string }).stdout).split('\n').filter(Boolean)
  const exclude = join(repo, '.git', 'info', 'exclude')
  mkdirSync(dirname(exclude), { recursive: true })

  for (const dir of lockDirs(listed, 'package-lock.json')) {
    const src = join(repo, dir)
    if (existsSync(join(src, 'node_modules'))) continue
    try {
      const key = hashOf(join(src, 'package-lock.json'))
      const home = join(cache, 'node', slug(dir))
      const entry = join(home, key.slice(0, 16))
      if (!existsSync(join(entry, 'node_modules', LOCK_MARKER))) {
        const tmp = `${entry}.tmp-${tag}`
        rmSync(tmp, { recursive: true, force: true })
        mkdirSync(tmp, { recursive: true })
        // Only the manifest and the lockfile: a repo's own .npmrc (registry, tokens) is never used.
        for (const f of ['package.json', 'package-lock.json']) writeFileSync(join(tmp, f), readFileSync(join(src, f)))
        await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], { cwd: tmp, timeout: 900_000, env })
        writeFileSync(join(tmp, 'node_modules', LOCK_MARKER), `${key}\n`)
        try { renameSync(tmp, entry) } catch { rmSync(tmp, { recursive: true, force: true }) }  // another job won the race
        prune(home, 3)
      }
      // Hard links: instant, and they cost no disk. A job's npm ci replaces files rather than editing them.
      await run('cp', ['-al', join(entry, 'node_modules'), join(src, 'node_modules')], { cwd: repo, timeout: 300_000, env })
      out.node.push(dir)
    } catch (e) {
      out.problems.push(`${dir}: npm ci failed (${(e instanceof Error ? e.message : String(e)).split('\n')[0]?.slice(0, 200)})`)
    }
  }

  for (const dir of lockDirs(listed, 'Cargo.lock')) {
    const target = join(repo, dir, 'target')
    if (existsSync(target)) continue
    const shared = join(cache, 'target', slug(dir))
    mkdirSync(shared, { recursive: true })
    symlinkSync(shared, target)
    // .gitignore's "target/" does not match a link, so keep it out of `git status` and commits.
    appendFileSync(exclude, `\n/${dir === '.' ? '' : `${dir}/`}target\n`)
    if (opts.cargoFetch !== false) {
      try {
        await run('cargo', ['fetch', '--locked'], { cwd: join(repo, dir), timeout: 900_000, env })
      } catch (e) {
        out.problems.push(`${dir}: cargo fetch failed (${(e instanceof Error ? e.message : String(e)).split('\n')[0]?.slice(0, 200)})`)
      }
    }
    out.cargo.push(dir)
  }
  out.ms = Date.now() - t0
  return out
}
