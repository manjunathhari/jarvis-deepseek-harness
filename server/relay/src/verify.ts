/**
 * verify: Dan checks a claim before he calls it true, and every verdict is logged.
 *
 * Taken from the jarvis-dsh-verify bundle Dan wrote on 10 Dec (DSH admin chat), folded into
 * the relay so it needs no image or entrypoint change, and cut down to what is safe for Dan's
 * session, which has no shell by design (docs/archify.md):
 *
 * - `file` and `search` read only inside Dan's own folders (workspace, artifacts, document
 *   library and its roots, JARVIS_VERIFY_ROOTS), never key or cookie files.
 * - `url` fetches public web addresses only (browse-policy's rules, checked again after DNS
 *   and on every redirect), GET only.
 * - No `command` and no `git` check: the bundle's version ran any shell command with every
 *   secret in its environment and no card. That is a decision for the user, not a default.
 *
 * The model decides what to check; the code decides whether it passed. Reads only, apart
 * from the verdict log ($DSH_HOME/verify/verdicts.jsonl, owner-only; JARVIS_VERIFY_DIR moves it).
 */

import { lookup as dnsLookup } from 'node:dns/promises'
import { promises as fs } from 'node:fs'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { checkUrl as checkPublicUrl, isPrivateIpv4 } from './browse-policy.ts'

export const MAX_CHECKS = 20
export const DEFAULT_TIMEOUT_MS = 15_000
export const MAX_TIMEOUT_MS = 60_000
export const MAX_FILE_BYTES = 4_000_000
export const MAX_SEARCH_FILES = 4_000
export const MAX_SEARCH_FILE_BYTES = 2_000_000
export const MAX_BODY_CHARS = 200_000
export const MAX_REDIRECTS = 5
export const VERDICTS_FILE = 'verdicts.jsonl'
export const KINDS = ['file', 'search', 'url'] as const
export type Kind = typeof KINDS[number]

export interface Check {
  kind?: string
  path?: string
  exists?: boolean
  contains?: string | string[]
  notContains?: string | string[]
  minBytes?: number
  caseSensitive?: boolean
  query?: string
  minMatches?: number
  extensions?: string[]
  url?: string
  status?: number
  timeoutMs?: number
}

export interface CheckResult { kind: string; ok: boolean; detail: string; evidence: string[] }
export interface Report { claim: string; mode: 'all' | 'any'; verified: boolean; checks: CheckResult[]; ms: number }

export type Lookup = (host: string) => Promise<Array<{ address: string; family: number }>>
export interface VerifyOptions {
  /** Folders file and search checks may read, already resolved to real paths. */
  roots: readonly string[]
  fetch?: typeof fetch
  lookup?: Lookup
  /** Tests only: let url checks reach a local server. */
  allowPrivateUrls?: boolean
}

export const VERIFY_RULES = 'Before you tell the user something is done, saved, live or true and it can be pointed at '
  + '(a file in your folders, text on a public page), check it with verify and report the verdict, not your impression. '
  + 'If a claim cannot be turned into a check, say it is unchecked. verify_log answers "did you actually check that?".'

/** Names that hold keys, tokens or cookies: never read, wherever they are. */
const SECRET_NAME = /(^\.env(\..*)?$)|(\.(pem|key|p12|pfx|kdbx)$)|(^id_(rsa|ed25519|ecdsa)(\.pub)?$)|(^\.credentials)|(cookies?(\.txt|\.json)?$)|(^secrets?$)|(token)/i

const row = (kind: string, ok: boolean, detail: string, evidence: string[] = []): CheckResult => ({
  kind, ok, detail: String(detail).slice(0, 400), evidence: evidence.slice(0, 6).map(e => String(e).slice(0, 240)),
})

export function list(value: unknown): string[] {
  if (typeof value === 'string') return value === '' ? [] : [value]
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && v !== '')
  return []
}

function within(path: string, roots: readonly string[]): boolean {
  return roots.some(r => path === r || path.startsWith(r.endsWith(sep) ? r : r + sep))
}

/** Real folders that exist, for the roots list. */
export async function realRoots(dirs: readonly string[]): Promise<string[]> {
  const out: string[] = []
  for (const d of dirs) {
    if (typeof d !== 'string' || d.trim() === '' || !isAbsolute(d)) continue
    try { out.push(await fs.realpath(d)) } catch { /* not there yet */ }
  }
  return [...new Set(out)]
}

/** Resolve a path given by the model: relative ones against the first root. Undefined when off limits. */
export async function guardPath(raw: string, roots: readonly string[]): Promise<{ path: string; real?: string } | { error: string }> {
  if (roots.length === 0) return { error: 'no folders are open to verify' }
  const path = isAbsolute(raw) ? resolve(raw) : resolve(roots[0]!, raw)
  if (path.split(sep).some(part => SECRET_NAME.test(part))) return { error: `${raw} looks like a key, token or cookie file; verify never reads those` }
  let real: string | undefined
  try { real = await fs.realpath(path) } catch { real = undefined }
  // A missing path is judged by where it would be; an existing one by where it really is (no symlink escapes).
  if (!within(real ?? path, roots)) return { error: `${raw} is outside the folders verify may read (${roots.join(', ')})` }
  return real === undefined ? { path } : { path, real }
}

function findLine(lines: string[], needle: string, caseSensitive: boolean): { n: number; text: string } | undefined {
  const want = caseSensitive ? needle : needle.toLowerCase()
  for (let i = 0; i < lines.length; i++) {
    const hay = caseSensitive ? lines[i]! : lines[i]!.toLowerCase()
    if (hay.includes(want)) return { n: i + 1, text: lines[i]!.trimEnd().slice(0, 200) }
  }
  return undefined
}

const clamp = (n: unknown, lo: number, hi: number, fallback: number) => {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : fallback
  return Math.max(lo, Math.min(hi, v))
}

async function checkFile(spec: Check, opts: VerifyOptions): Promise<CheckResult> {
  const guarded = await guardPath(String(spec.path ?? ''), opts.roots)
  if ('error' in guarded) return row('file', false, guarded.error)
  const shown = guarded.path
  const stat = guarded.real === undefined ? undefined : await fs.stat(guarded.real).catch(() => undefined)
  if (spec.exists === false) {
    return row('file', stat === undefined, stat === undefined ? `${shown} is absent, as expected` : `${shown} exists, expected it absent`)
  }
  if (stat === undefined) return row('file', false, `${shown} does not exist`)
  if (!stat.isFile()) return row('file', false, `${shown} is not a regular file`)
  const problems: string[] = []
  const evidence: string[] = []
  if (typeof spec.minBytes === 'number' && Number.isFinite(spec.minBytes) && stat.size < spec.minBytes) {
    problems.push(`is ${stat.size} bytes, expected at least ${spec.minBytes}`)
  }
  const contains = list(spec.contains)
  const notContains = list(spec.notContains)
  if (contains.length > 0 || notContains.length > 0) {
    if (stat.size > MAX_FILE_BYTES) return row('file', false, `${shown} is too large to read (${stat.size} bytes)`)
    const lines = (await fs.readFile(guarded.real!, 'utf8')).split(/\r?\n/)
    const cs = spec.caseSensitive === true
    for (const needle of contains) {
      const hit = findLine(lines, needle, cs)
      if (hit === undefined) problems.push(`does not contain ${JSON.stringify(needle)}`)
      else evidence.push(`${basename(shown)}:${hit.n}: ${hit.text}`)
    }
    for (const needle of notContains) {
      const hit = findLine(lines, needle, cs)
      if (hit !== undefined) {
        problems.push(`contains ${JSON.stringify(needle)} at line ${hit.n}`)
        evidence.push(`${basename(shown)}:${hit.n}: ${hit.text}`)
      }
    }
  }
  return row('file', problems.length === 0, problems.length > 0 ? `${shown}: ${problems.join('; ')}` : `${shown} passed (${stat.size} bytes)`, evidence)
}

async function* walkFiles(root: string, roots: readonly string[], extensions: string[] | undefined): AsyncGenerator<string> {
  const skip = new Set(['.git', 'node_modules', '.pnpm', '.cache'])
  const stack = [root]
  let visited = 0
  while (stack.length > 0 && visited < MAX_SEARCH_FILES) {
    const dir = stack.pop()!
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (visited >= MAX_SEARCH_FILES) return
      if (SECRET_NAME.test(entry.name)) continue
      const path = join(dir, entry.name)
      // Symlinks are not followed: entry.isDirectory()/isFile() are false for them.
      if (entry.isDirectory()) { if (!skip.has(entry.name) && within(path, roots)) stack.push(path); continue }
      if (!entry.isFile()) continue
      if (extensions !== undefined && !extensions.includes(entry.name.split('.').pop() ?? '')) continue
      visited++
      yield path
    }
  }
}

async function checkSearch(spec: Check, opts: VerifyOptions): Promise<CheckResult> {
  const query = typeof spec.query === 'string' ? spec.query : ''
  if (query === '') return row('search', false, 'needs a query')
  const guarded = await guardPath(String(spec.path ?? ''), opts.roots)
  if ('error' in guarded) return row('search', false, guarded.error)
  if (guarded.real === undefined) return row('search', false, `${guarded.path} does not exist`)
  const root = guarded.real
  const cs = spec.caseSensitive === true
  const want = cs ? query : query.toLowerCase()
  const minMatches = clamp(spec.minMatches, 1, 1000, 1)
  const extensions = Array.isArray(spec.extensions) ? spec.extensions.map(e => String(e).replace(/^\./, '')) : undefined
  const evidence: string[] = []
  let matches = 0, files = 0, skipped = 0
  const rootStat = await fs.stat(root)
  const walk = rootStat.isFile() ? (async function* () { yield root })() : walkFiles(root, opts.roots, extensions)
  for await (const path of walk) {
    files++
    try {
      const stat = await fs.stat(path)
      if (stat.size > MAX_SEARCH_FILE_BYTES) { skipped++; continue }
      const text = await fs.readFile(path, 'utf8')
      if (text.includes('\u0000')) { skipped++; continue }
      const lines = text.split(/\r?\n/)
      for (let i = 0; i < lines.length && matches < minMatches; i++) {
        if (!(cs ? lines[i]! : lines[i]!.toLowerCase()).includes(want)) continue
        matches++
        const where = path.startsWith(root) ? path.slice(root.length).replace(/^[\\/]/, '') || basename(path) : path
        evidence.push(`${where}:${i + 1}: ${lines[i]!.trimEnd().slice(0, 200)}`)
      }
    } catch { skipped++ }
    if (matches >= minMatches) break
  }
  const ok = matches >= minMatches
  return row('search', ok, ok
    ? `found ${matches} match${matches === 1 ? '' : 'es'} for ${JSON.stringify(query)} in ${files} file${files === 1 ? '' : 's'} under ${guarded.path}`
    : `found ${matches} of ${minMatches} required for ${JSON.stringify(query)} under ${guarded.path} (${files} files read, ${skipped} skipped)`, evidence)
}

/** Public web only: the browser's address rules, then every address the name resolves to. */
export async function publicAddress(raw: string, opts: VerifyOptions): Promise<{ url: string } | { error: string }> {
  if (!/^https?:\/\//i.test(raw.trim())) return { error: 'needs an http(s) address' }
  if (opts.allowPrivateUrls === true) return { url: new URL(raw).href }
  const verdict = checkPublicUrl(raw)
  if (!verdict.ok) return { error: verdict.reason }
  const host = new URL(verdict.url).hostname
  let addresses: Array<{ address: string; family: number }>
  try {
    addresses = await (opts.lookup ?? ((h: string) => dnsLookup(h, { all: true })))(host)
  } catch {
    return { error: `${host} does not resolve` }
  }
  for (const a of addresses) {
    if (a.family === 6) {
      const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a.address)?.[1]
      if (v4 !== undefined ? isPrivateIpv4(v4) : /^(::1?$|f[cd]|fe[89ab])/i.test(a.address)) return { error: `${host} points at a private address` }
    } else if (isPrivateIpv4(a.address)) {
      return { error: `${host} points at a private address` }
    }
  }
  return { url: verdict.url }
}

async function checkUrl(spec: Check, opts: VerifyOptions): Promise<CheckResult> {
  const timeoutMs = clamp(spec.timeoutMs, 1_000, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
  const doFetch = opts.fetch ?? fetch
  const signal = AbortSignal.timeout(timeoutMs)
  let target = String(spec.url ?? '')
  let res: Response | undefined
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const checked = await publicAddress(target, opts)
      if ('error' in checked) return row('url', false, `${target}: ${checked.error}`)
      res = await doFetch(checked.url, { redirect: 'manual', signal, headers: { 'user-agent': 'jarvis-verify/0.2' } })
      const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
      if (next === null) { target = checked.url; break }
      await res.body?.cancel().catch(() => undefined)
      target = new URL(next, checked.url).href
      res = undefined
    }
  } catch (error) {
    const e = error as { name?: string; message?: string }
    return row('url', false, `${target}: ${e?.name === 'TimeoutError' ? `timed out after ${timeoutMs} ms` : (e?.message ?? String(error))}`)
  }
  if (res === undefined) return row('url', false, `${target}: more than ${MAX_REDIRECTS} redirects`)
  const body = (await res.text().catch(() => '')).slice(0, MAX_BODY_CHARS)
  const problems: string[] = []
  const evidence: string[] = []
  if (typeof spec.status === 'number' && Number.isFinite(spec.status)) {
    if (res.status !== spec.status) problems.push(`status ${res.status}, expected ${spec.status}`)
  } else if (res.status < 200 || res.status >= 400) {
    problems.push(`status ${res.status}`)
  }
  const cs = spec.caseSensitive === true
  const hay = cs ? body : body.toLowerCase()
  const around = (at: number, n: number) => body.slice(Math.max(0, at - 60), at + n + 60).replace(/\s+/g, ' ')
  for (const needle of list(spec.contains)) {
    const at = hay.indexOf(cs ? needle : needle.toLowerCase())
    if (at === -1) problems.push(`page does not contain ${JSON.stringify(needle)}`)
    else evidence.push(around(at, needle.length))
  }
  for (const needle of list(spec.notContains)) {
    const at = hay.indexOf(cs ? needle : needle.toLowerCase())
    if (at !== -1) { problems.push(`page contains ${JSON.stringify(needle)}`); evidence.push(around(at, needle.length)) }
  }
  return row('url', problems.length === 0, problems.length > 0 ? `${target}: ${problems.join('; ')}` : `${target}: status ${res.status}, ${body.length} characters read`, evidence)
}

export async function runCheck(spec: Check, opts: VerifyOptions): Promise<CheckResult> {
  switch (spec?.kind) {
    case 'file': return checkFile(spec, opts)
    case 'search': return checkSearch(spec, opts)
    case 'url': return checkUrl(spec, opts)
    default: return row(String(spec?.kind ?? 'unknown'), false, `unknown check kind ${JSON.stringify(spec?.kind)}; use ${KINDS.join(', ')}`)
  }
}

/** Problems with the arguments, before anything runs. */
export function validate(args: { claim?: unknown; checks?: unknown; mode?: unknown }): string[] {
  const problems: string[] = []
  if (typeof args.claim !== 'string' || args.claim.trim() === '') problems.push('claim: a non-empty string is required')
  if (!Array.isArray(args.checks)) return [...problems, 'checks: a list of checks is required']
  if (args.checks.length === 0) problems.push('checks: at least one check is required')
  if (args.checks.length > MAX_CHECKS) problems.push(`checks: at most ${MAX_CHECKS} per call`)
  args.checks.slice(0, MAX_CHECKS).forEach((c: Check, i) => {
    const at = `checks[${i}]`
    if (c === null || typeof c !== 'object' || Array.isArray(c)) { problems.push(`${at}: must be an object`); return }
    if (!(KINDS as readonly string[]).includes(String(c.kind))) {
      problems.push(`${at}.kind: must be one of ${KINDS.join(', ')}${c.kind === 'command' || c.kind === 'git' ? ' (Dan has no shell; command and git checks are not available)' : ''}`)
      return
    }
    if ((c.kind === 'file' || c.kind === 'search') && typeof c.path !== 'string') problems.push(`${at}.path: required`)
    if (c.kind === 'search' && typeof c.query !== 'string') problems.push(`${at}.query: required`)
    if (c.kind === 'url' && typeof c.url !== 'string') problems.push(`${at}.url: required`)
  })
  if (args.mode !== undefined && args.mode !== 'all' && args.mode !== 'any') problems.push('mode: must be "all" or "any"')
  return problems
}

export async function verifyChecks(claim: string, checks: Check[], mode: 'all' | 'any', opts: VerifyOptions): Promise<Report> {
  const started = Date.now()
  const rows: CheckResult[] = []
  for (const spec of checks) {
    try { rows.push(await runCheck(spec, opts)) } catch (error) {
      rows.push(row(String(spec?.kind ?? 'unknown'), false, `check failed to run: ${error instanceof Error ? error.message : String(error)}`))
    }
  }
  const verified = mode === 'any' ? rows.some(r => r.ok) : rows.length > 0 && rows.every(r => r.ok)
  return { claim: claim.slice(0, 500), mode, verified, checks: rows, ms: Date.now() - started }
}

export function formatReport(report: Report): string {
  const passed = report.checks.filter(c => c.ok).length
  const total = report.checks.length
  const claim = report.claim.length > 120 ? `${report.claim.slice(0, 117)}...` : report.claim
  const lines = [`${report.verified ? 'VERIFIED' : 'NOT VERIFIED'}: ${passed}/${total} check${total === 1 ? '' : 's'} passed`
    + `${claim ? ` for "${claim}"` : ''} (${report.ms} ms, mode ${report.mode}).`]
  report.checks.forEach((c, i) => {
    lines.push(`${i + 1}. ${c.ok ? 'ok' : 'FAILED'} [${c.kind}] ${c.detail}`)
    for (const e of c.evidence.slice(0, 4)) lines.push(`   · ${e}`)
  })
  return lines.join('\n')
}

export async function appendVerdict(dir: string, report: Report, now = Date.now()): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  // Evidence stays out of the log: claim, verdict and each check's one-line detail only.
  const record = { v: 1, t: now, claim: report.claim.slice(0, 200), mode: report.mode, verified: report.verified, ms: report.ms,
    checks: report.checks.map(c => ({ kind: c.kind, ok: c.ok, detail: c.detail })) }
  await fs.appendFile(join(dir, VERDICTS_FILE), `${JSON.stringify(record)}\n`, { mode: 0o600 })
}

export interface LoggedVerdict { t: number; claim: string; verified: boolean }

export async function readVerdicts(dir: string, opts: { limit: number; days: number; failuresOnly: boolean }, now = Date.now()) {
  let raw = ''
  try {
    const file = join(dir, VERDICTS_FILE)
    const stat = await fs.stat(file)
    const start = Math.max(0, stat.size - 8_000_000)
    const handle = await fs.open(file, 'r')
    try {
      const buf = Buffer.alloc(stat.size - start)
      await handle.read(buf, 0, buf.length, start)
      raw = buf.toString('utf8')
    } finally { await handle.close() }
    if (start > 0) raw = raw.slice(raw.indexOf('\n') + 1)
  } catch {
    return { total: 0, passed: 0, failed: 0, rows: [] as LoggedVerdict[] }
  }
  const since = now - opts.days * 86_400_000
  const rows: LoggedVerdict[] = []
  for (const text of raw.split('\n')) {
    if (!text.trim()) continue
    try {
      const p = JSON.parse(text)
      if (typeof p?.t !== 'number' || p.t < since) continue
      if (opts.failuresOnly && p.verified !== false) continue
      rows.push({ t: p.t, claim: String(p.claim ?? ''), verified: p.verified === true })
    } catch { /* a half-written line is not a verdict */ }
  }
  return {
    total: rows.length,
    passed: rows.filter(r => r.verified).length,
    failed: rows.filter(r => !r.verified).length,
    rows: rows.reverse().slice(0, opts.limit),
  }
}

const OUTPUT = {
  schema: {
    type: 'object' as const, additionalProperties: false as const,
    properties: {
      ok: { type: 'boolean' as const, required: true as const },
      verified: { type: 'boolean' as const },
      message: { type: 'string' as const, required: true as const },
    },
  },
  render: (_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }],
}

const textList = (what: string) => ({ type: 'array' as const, items: { type: 'string' as const }, description: what })

export function registerVerifyTools(ctx: Context, opts: { roots: () => Promise<string[]>; dir: string }): void {
  ctx.tools.register(defineTool({
    name: 'verify',
    description: 'Check a claim before you call it done or true. Runs explicit checks and returns a verdict with evidence: '
      + 'file (a file in your folders exists, contains or lacks text, has a size), search (text appears under a folder of yours), '
      + 'url (a public web page returns a status and says what you claim). It reads only: your workspace, artifacts and document '
      + 'library, and the public web. It cannot run commands or see the PC folder. Every verdict is logged; verify_log reads it.',
    parameters: {
      claim: { type: 'string', required: true, description: 'What you are verifying, in one line.' },
      checks: {
        type: 'array', required: true, description: `1 to ${MAX_CHECKS} checks.`,
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, enum: [...KINDS], description: 'file, search or url.' },
            path: { type: 'string', description: 'file, search: the path (relative paths start in your workspace).' },
            exists: { type: 'boolean', description: 'file: false to check that it is absent.' },
            contains: textList('file, url: text that must be present.'),
            notContains: textList('file, url: text that must be absent.'),
            minBytes: { type: 'integer', description: 'file: the smallest acceptable size.' },
            caseSensitive: { type: 'boolean', description: 'Match case exactly (default false).' },
            query: { type: 'string', description: 'search: the literal text to look for.' },
            minMatches: { type: 'integer', description: 'search: matches needed (default 1).' },
            extensions: textList('search: only these file extensions, e.g. ["md"].'),
            url: { type: 'string', description: 'url: a public http(s) address.' },
            status: { type: 'integer', description: 'url: the exact status expected (default 200-399).' },
            timeoutMs: { type: 'integer', description: `url: how long to allow, at most ${MAX_TIMEOUT_MS} ms.` },
          },
        },
      },
      mode: { type: 'string', enum: ['all', 'any'], description: 'all (default): every check must pass; any: one is enough.' },
      record: { type: 'boolean', description: 'Keep the verdict in the log (default true).' },
    },
    output: OUTPUT,
    async execute(args) {
      const problems = validate(args as { claim?: unknown; checks?: unknown; mode?: unknown })
      if (problems.length > 0) return { ok: false, verified: false, message: `The checks were not run:\n- ${problems.join('\n- ')}` }
      const report = await verifyChecks(String(args.claim), args.checks as Check[], args.mode === 'any' ? 'any' : 'all', { roots: await opts.roots() })
      let note = ''
      if (args.record !== false) {
        try { await appendVerdict(opts.dir, report) } catch (error) {
          note = `\n(The verdict could not be logged: ${error instanceof Error ? error.message : String(error)})`
        }
      }
      return { ok: true, verified: report.verified, message: formatReport(report) + note }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'verify_log',
    description: 'Your verify verdicts, newest first: what was claimed and whether it held. Use it for "did you actually check that?" '
      + 'or to find claims that keep failing.',
    parameters: {
      limit: { type: 'integer', description: 'How many (default 20, at most 100).' },
      days: { type: 'integer', description: 'Only the last N days (default 7, at most 365).' },
      failuresOnly: { type: 'boolean', description: 'Only verdicts that failed.' },
    },
    output: OUTPUT,
    async execute(args) {
      const limit = clamp(args.limit, 1, 100, 20)
      const days = clamp(args.days, 1, 365, 7)
      const failuresOnly = args.failuresOnly === true
      const { total, passed, failed, rows } = await readVerdicts(opts.dir, { limit, days, failuresOnly })
      const span = `the last ${days} day${days === 1 ? '' : 's'}`
      if (total === 0) {
        return { ok: true, message: `No verdicts in ${span}${failuresOnly ? ' that failed' : ''}. That means nothing was checked, not that nothing was wrong.` }
      }
      const clock = (t: number) => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`
      return {
        ok: true,
        message: [`${total} verdict${total === 1 ? '' : 's'} in ${span}: ${passed} passed, ${failed} failed.`,
          ...rows.map(r => `- ${clock(r.t)} ${r.verified ? 'passed' : 'FAILED'}: ${r.claim || '(no claim)'}`)].join('\n'),
      }
    },
  }))
}
