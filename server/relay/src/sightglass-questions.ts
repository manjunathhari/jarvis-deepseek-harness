/**
 * Sightglass's questions (docs/sightglass.md): a fixed list of kinds, each with a strict, small
 * parameter set, a canonical question the platform writes, one adapter that reads one source,
 * and one renderer that turns typed facts into plain text. There is no free-text question.
 *
 * Read-only by construction: this module reads files and the deps it is handed, and imports
 * nothing that writes, spawns a process, fetches or calls a model (a test checks the imports).
 * Every answer passes the redactor and then a final check against the configured secret values.
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { redact } from './activity.ts'
import { SCOPES, checklistText, runChecks, type HealthCheck } from './health.ts'
import { MANIFEST, lookup, resolve, type Manifest, type Resolved } from './sightglass-capabilities.ts'
import type { ClientPlugins, ClientRow, Refusal, RouteRow } from './surfaces.ts'
import { CODE_OPS, MORE_KINDS, answerMore, checkMore, moreQuestion, nearText, nearest, type MoreDeps, type MoreKind } from './sightglass-kinds.ts'

export const KINDS = ['capability', 'tools', 'plugins', 'errors', 'config', 'model', 'logs', 'health', 'ui', ...MORE_KINDS] as const
export type AskKind = typeof KINDS[number]
export type AskStatus = 'ok' | 'unknown' | 'refused' | 'closed'
export const LOG_PATTERNS = ['startup', 'plugin', 'tool', 'model'] as const
export type LogPattern = typeof LOG_PATTERNS[number]

export interface Answer {
  status: AskStatus
  kind: AskKind | string
  question: string
  text: string
  facts?: Record<string, unknown>
  redactions: number
  /** One-line findings worth a `sightglass.finding` line in the error book. */
  findings?: string[]
}

/** What the questions read. Every part is optional: a missing source is an honest "unknown". */
export interface QuestionDeps extends Omit<MoreDeps, 'now' | 'health' | 'book'> {
  now(): number
  tool(name: string): boolean
  env: Record<string, string | undefined>
  manifest?: Manifest
  /** The error book, or undefined when it is off. */
  book?(): BookLike | undefined
  /** The user's turns of the last 24 hours (Dan's replies), from the activity log. */
  turns?(): Array<{ status: string }>
  /** The health checks, as health_check runs them. */
  health?(): HealthCheck[]
  /** $DSH_HOME/profiles/jarvis, or undefined when it is not known. */
  profileDir?: string
  /** The server log for `logs`: its path, or why it was rejected at startup. */
  serverLog?: { path?: string; rejected?: string }
  maxLines?: number
  dshVersion?(): string
  /** Dan's brain: the provider and model id for typed and spoken replies. */
  model?(): { provider: string; id: string; voiceId?: string }
  /** The board's own settings, as in force. */
  board?: { on: boolean; idleSeconds: number; graceSeconds: number }
  /** The user-facing surfaces, from the registries (surfaces.ts and DSH's client module table). */
  ui?(): UiFacts
  /** The deployment file shipped in the image, for "resources" (declared limits). */
  composeFile?: string
}

/** What "ui" reads. Every list comes from a registration or from an app's own client.hello. */
export interface UiFacts {
  /** Web routes the relay registered (other plugins' routes are not listed by the web server). */
  routes: RouteRow[]
  /** The relay's own build, as installed in the profile. */
  relayBuild?: string | null
  clients: ClientRow[]
  refusals: Refusal[]
  /** Window kinds the harness can send, and which of them it sends to the PC only. */
  windowKinds: readonly string[]
  pcOnly: readonly string[]
  /** Notification kinds the relay sends to the phone. */
  notifyKinds: readonly string[]
  /** The admin screen's client plugins (DSH's client module table); undefined when not known. */
  clientPlugins?: ClientPlugins
  /** The time "now", for skipping apps not seen lately. */
  now?: number
}

export interface BookLike {
  find(q: { hours?: number; days?: number; limit?: number; kind?: string; severity?: 'fatal'; text?: string }): Array<{ at: number; severity: string; kind: string; message: string; source: string }>
  summary(days: number): { total: number; classes: Array<{ kind: string; sample: string; inPeriod: number }> }
}

// ── parameters ───────────────────────────────────────────────────────────

export interface AskParams {
  name?: unknown; group?: unknown; hours?: unknown; limit?: unknown; keys?: unknown
  since?: unknown; pattern?: unknown; scope?: unknown
  op?: unknown; path?: unknown; text?: unknown; from?: unknown; to?: unknown; session?: unknown; item?: unknown
}

type Checked = { ok: true; params: Record<string, unknown> } | { ok: false; refusal: string }

/** sightglass_ask's own parameter names (beside kind and why): the only input a refusal may name. */
const PARAM_NAMES = ['name', 'group', 'hours', 'limit', 'op', 'path', 'text', 'from', 'to', 'session', 'item', 'keys', 'since', 'pattern', 'scope']

const intIn = (v: unknown, lo: number, hi: number): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : undefined
const given = (v: unknown) => v !== undefined && v !== null && v !== ''

/** Check the parameters of a kind; anything not on the kind's list is refused in one line. */
export function check(kind: string, p: AskParams, manifest: Manifest = MANIFEST): Checked {
  const refuse = (refusal: string): Checked => ({ ok: false, refusal: `Refused: ${refusal}` })
  const extra = (allowed: string[]) => Object.entries(p).filter(([k, v]) => given(v) && !allowed.includes(k)).map(([k]) => k)
  if (!(KINDS as readonly string[]).includes(kind)) {
    const near = nearest(kind, KINDS)
    return refuse(near.length > 0 ? `that is not a kind the board answers.${nearText(near)}` : `the board answers only these kinds: ${KINDS.join(', ')}.`)
  }
  // A request to write or run code is refused in one line, whatever else it carries.
  if (kind === 'code' && !(CODE_OPS as readonly string[]).includes(String(p.op ?? ''))) return refuse('the board only reads code (op files, grep or read); it never writes or runs anything.')
  const allowed: Record<AskKind, string[]> = {
    capability: ['name'], tools: ['group'], plugins: [], errors: ['hours', 'limit'], config: ['keys'],
    model: [], logs: ['since', 'pattern'], health: ['scope'], ui: [],
    now: [], resources: [], secrets: [], code: ['op', 'path', 'text', 'from', 'to'], changes: ['hours'], sessions: ['limit', 'session', 'text'], trace: ['item'],
  }
  const odd = extra(allowed[kind as AskKind])
  // Never echo the caller's input in a refusal: say what is allowed instead. A parameter name is
  // named only when it is one of sightglass_ask's own (so nothing Dan typed comes back).
  if (odd.length > 0) {
    const own = odd.filter(k => PARAM_NAMES.includes(k))
    const which = own.length > 0 ? ` (${own.join(', ')} ${own.length === 1 ? 'is' : 'are'} for other kinds)` : ''
    return refuse(`"${kind}" takes ${allowed[kind as AskKind].length ? `only ${allowed[kind as AskKind].join(', ')}` : 'no parameters'}${which}.`)
  }
  if ((MORE_KINDS as readonly string[]).includes(kind)) return checkMore(kind as MoreKind, p as Record<string, unknown>)
  switch (kind as Exclude<AskKind, MoreKind>) {
    case 'capability': {
      const name = typeof p.name === 'string' ? p.name.trim() : ''
      if (name === '' || name.length > 60 || !/^[\p{L}\p{N} ._-]+$/u.test(name)) return refuse('"capability" needs name: 1 to 60 letters, digits, spaces, dots, dashes or underscores.')
      return { ok: true, params: { name } }
    }
    case 'tools': {
      if (!given(p.group)) return { ok: true, params: {} }
      if (typeof p.group !== 'string' || !Object.hasOwn(manifest.groups, p.group)) {
        const near = nearest(p.group, Object.keys(manifest.groups))
        return refuse(near.length > 0 ? `that is not a "tools" group.${nearText(near)}` : `"tools" group must be one of: ${Object.keys(manifest.groups).join(', ')}.`)
      }
      return { ok: true, params: { group: p.group } }
    }
    case 'plugins': case 'model': case 'ui': return { ok: true, params: {} }
    case 'errors': {
      const hours = given(p.hours) ? intIn(p.hours, 1, 24) : 24
      const limit = given(p.limit) ? intIn(p.limit, 1, 20) : 10
      if (hours === undefined) return refuse('"errors" hours must be a whole number from 1 to 24.')
      if (limit === undefined) return refuse('"errors" limit must be a whole number from 1 to 20.')
      return { ok: true, params: { hours, limit } }
    }
    case 'config': {
      if (!given(p.keys)) return { ok: true, params: { keys: CONFIG_KEYS.map(k => k.key) } }
      if (!Array.isArray(p.keys) || p.keys.length === 0 || p.keys.length > 12 || !p.keys.every(k => typeof k === 'string')) return refuse('"config" keys must be a list of 1 to 12 names from the allowlist.')
      const names = CONFIG_KEYS.map(c => c.key)
      const off = (p.keys as string[]).map((k, i) => ({ k, i })).filter(({ k }) => !names.includes(k))
      if (off.length > 0) {
        // Each wrong key by its place in the list, with the allowlisted keys nearest to it; the full
        // list only when nothing is near. The wrong key itself is never repeated.
        const nth = (i: number) => ['1st', '2nd', '3rd'][i] ?? `${i + 1}th`
        const hints = off.map(({ k, i }) => ({ i, near: nearest(k, names) }))
        const allNear = hints.every(h => h.near.length > 0)
        const parts = hints.map(h => `the ${nth(h.i)} key${h.near.length > 0 ? ` (nearest: ${h.near.join(', ')})` : ''}`)
        return refuse(`${parts.join('; ')} ${off.length === 1 ? 'is' : 'are'} not on the config allowlist.${allNear ? ' Leave keys out to get them all.' : ` The board can be asked for: ${names.join(', ')}.`}`)
      }
      return { ok: true, params: { keys: [...new Set(p.keys as string[])] } }
    }
    case 'logs': {
      if (typeof p.pattern !== 'string' || !(LOG_PATTERNS as readonly string[]).includes(p.pattern)) {
        const near = nearest(p.pattern, LOG_PATTERNS)
        return refuse(`"logs" needs pattern: startup, plugin, tool or model.${near.length > 0 && near.length < LOG_PATTERNS.length ? nearText(near) : ''}`)
      }
      const since = given(p.since) ? intIn(p.since, 1, 60) : 10
      if (since === undefined) return refuse('"logs" since must be a whole number of minutes from 1 to 60.')
      return { ok: true, params: { pattern: p.pattern, since } }
    }
    case 'health': {
      const scope = given(p.scope) ? p.scope : 'all'
      if (typeof scope !== 'string' || !(SCOPES as readonly string[]).includes(scope)) {
        const near = nearest(scope, SCOPES)
        return refuse(near.length > 0 ? `that is not a "health" scope.${nearText(near)}` : `"health" scope must be one of: ${SCOPES.join(', ')}.`)
      }
      return { ok: true, params: { scope } }
    }
  }
}

/** The question as the platform words it: what the user sees, not Dan's paraphrase. */
export function questionText(kind: string, params: Record<string, unknown>): string {
  switch (kind) {
    case 'capability': return `Capability: can the system "${String(params.name)}"?`
    case 'tools': return params.group ? `Tools: which "${String(params.group)}" tools are registered` : 'Tools: which expected tools are registered, by group'
    case 'plugins': return "Plugins: the profile's bundles, their versions and load state"
    case 'errors': return `Errors: the newest ${String(params.limit)} in the last ${String(params.hours)} h`
    case 'config': return `Config: ${(params.keys as string[]).join(', ')}`
    case 'model': return 'Model: the last failed model call, and 24 h counts'
    case 'logs': return `Logs: "${String(params.pattern)}" lines from the last ${String(params.since)} min`
    case 'health': return `Health: the checks for scope ${String(params.scope)}`
    case 'ui': return 'UI: the pages, windows, cards and settings each part registers, and what no client can reach'
    case 'now': case 'resources': case 'code': case 'changes': case 'secrets': case 'sessions': case 'trace': return moreQuestion(kind, params)
    default: return `Unknown kind "${kind.slice(0, 40)}"`
  }
}

// ── config allowlist ─────────────────────────────────────────────────────

export interface ConfigRow { key: string; value: string; source: string; differs: boolean | null; known: boolean }

interface ConfigKey { key: string; read(deps: QuestionDeps): ConfigRow }

const envRow = (key: string, fallback: string, meaning: (v: string) => string) => ({
  key,
  read(deps: QuestionDeps): ConfigRow {
    const raw = deps.env[key]
    const set = raw !== undefined && raw !== ''
    const value = set ? raw.slice(0, 40) : fallback
    return { key, value: meaning(value), source: set ? `environment ${key}` : `not set, default ${fallback}`, differs: set ? value !== fallback : false, known: true }
  },
})
const onOff = (v: string) => (v === '0' ? '0 (off)' : `${v} (on)`)

/**
 * The only keys the board answers. Values of anything else are never read. Never keys, tokens,
 * passwords, cookies, device ids or paths. Extend by review (docs/sightglass.md).
 */
export const CONFIG_KEYS: ConfigKey[] = [
  { key: 'dsh.version', read: d => { const v = d.dshVersion?.() ?? 'unknown'; return { key: 'dsh.version', value: v, source: 'the installed @deepseek-ai/dsh package', differs: null, known: v !== 'unknown' } } },
  { key: 'dsh.profile', read: d => ({ key: 'dsh.profile', value: (d.env.DSH_PROFILE ?? '').trim() || 'jarvis', source: d.env.DSH_PROFILE ? 'environment DSH_PROFILE' : 'the entrypoint (dsh --profile jarvis)', differs: null, known: true }) },
  { key: 'model.provider', read: d => { const m = d.model?.(); return { key: 'model.provider', value: m?.provider || 'unknown', source: "Dan's brain setting", differs: null, known: m !== undefined && m.provider !== '' } } },
  { key: 'model.id', read: d => { const m = d.model?.(); return { key: 'model.id', value: m?.id || 'unknown', source: "Dan's brain setting (typed replies)", differs: null, known: m !== undefined && m.id !== '' } } },
  { key: 'model.voice_id', read: d => { const m = d.model?.(); return { key: 'model.voice_id', value: m?.voiceId || m?.id || 'unknown', source: "Dan's brain setting (spoken replies)", differs: null, known: m !== undefined } } },
  {
    key: 'JARVIS_MEMORY',
    read: d => {
      // Memory is on when MemPalace's address and token are both set: say which, never their values.
      const on = (d.env.JARVIS_MEMORY_URL ?? '').trim() !== '' && (d.env.JARVIS_MEMORY_TOKEN ?? '').trim() !== ''
      return { key: 'JARVIS_MEMORY', value: on ? 'on' : 'off', source: 'derived: JARVIS_MEMORY_URL and JARVIS_MEMORY_TOKEN both set (values not read out)', differs: on, known: true }
    },
  },
  envRow('JARVIS_ERRORS', '1', onOff),
  envRow('JARVIS_VIDEO', '1', onOff),
  {
    key: 'JARVIS_EVIDENCE',
    read: d => {
      const sw = (d.env.JARVIS_EVIDENCE ?? '').trim()
      const token = (d.env.JARVIS_EVIDENCE_TOKEN ?? '').trim() !== ''
      const on = sw !== '0' && token
      return { key: 'JARVIS_EVIDENCE', value: `${on ? 'on' : 'off'}${sw === '0' ? ' (switched off)' : token ? '' : ' (no evidence token set)'}`, source: sw ? 'environment JARVIS_EVIDENCE, and whether JARVIS_EVIDENCE_TOKEN is set (value not read out)' : 'whether JARVIS_EVIDENCE_TOKEN is set (value not read out)', differs: on, known: true }
    },
  },
  {
    key: 'JARVIS_DREAM',
    // Dream Phase 1 has no on/off switch in this relay build: say so rather than guess.
    read: d => ({ key: 'JARVIS_DREAM', value: d.env.JARVIS_DREAM ? `${d.env.JARVIS_DREAM.slice(0, 20)} (set, but not read by this relay build)` : 'not a setting in this relay build', source: 'this relay build has no Dream on/off switch', differs: null, known: false }),
  },
  { key: 'SIGHTGLASS', read: d => ({ key: 'SIGHTGLASS', value: d.board?.on === false ? '0 (off)' : '1 (on)', source: d.env.SIGHTGLASS ? 'environment SIGHTGLASS' : 'not set, default 1', differs: d.board?.on === false, known: d.board !== undefined }) },
  { key: 'SIGHTGLASS_IDLE_SECONDS', read: d => ({ key: 'SIGHTGLASS_IDLE_SECONDS', value: String(d.board?.idleSeconds ?? 'unknown'), source: d.env.SIGHTGLASS_IDLE_SECONDS ? 'environment (clamped)' : 'not set, default 900', differs: d.board === undefined ? null : d.board.idleSeconds !== 900, known: d.board !== undefined }) },
  { key: 'SIGHTGLASS_GONE_SECONDS', read: d => ({ key: 'SIGHTGLASS_GONE_SECONDS', value: String(d.board?.graceSeconds ?? 'unknown'), source: d.env.SIGHTGLASS_GONE_SECONDS ? 'environment (clamped)' : 'not set, default 90', differs: d.board === undefined ? null : d.board.graceSeconds !== 90, known: d.board !== undefined }) },
]

// ── the profile (plugins) ────────────────────────────────────────────────

/** Bundles whose load the relay can confirm from inside: a tool it registers, or itself. */
const LOAD_EVIDENCE: Record<string, { tool?: string; self?: true; label: string }> = {
  'jarvis-dsh-relay': { self: true, label: 'this board runs inside it' },
  'dsh-video-storyboard': { tool: 'video_probe', label: 'video_probe is registered' },
  '@tt-a1i/archify-dsh': { tool: 'archify_draw', label: 'archify_draw is registered' },
}

export interface PluginRow { name: string; version: string | null; state: 'loaded' | 'failed' | 'unknown' | 'not loaded'; why: string }

/** The bundles pinned in the profile, or undefined when the profile cannot be read. */
export function pinnedBundles(profileDir: string | undefined): string[] | undefined {
  if (profileDir === undefined) return undefined
  try {
    const pkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as { dsh?: { profile?: { bundles?: unknown } } }
    const b = pkg.dsh?.profile?.bundles
    return Array.isArray(b) ? b.filter((x): x is string => typeof x === 'string').slice(0, 60) : undefined
  } catch {
    return undefined
  }
}

function installedVersion(profileDir: string, name: string): string | null {
  if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) return null
  try {
    const pkg = JSON.parse(readFileSync(join(profileDir, 'node_modules', name, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version.slice(0, 40) : null
  } catch {
    return null
  }
}

// ── the server log (bounded reads only) ──────────────────────────────────

const TAIL_BYTES = 512 * 1024

/** The last part of the configured log file, as lines. Never searches for a file. */
function tailLines(path: string): string[] {
  const size = statSync(path).size
  const start = Math.max(0, size - TAIL_BYTES)
  const length = size - start
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(length)
    readSync(fd, buf, 0, length, start)
    const lines = buf.toString('utf8').split('\n')
    if (start > 0) lines.shift() // the first line was cut
    return lines.filter(l => l.trim() !== '')
  } finally {
    closeSync(fd)
  }
}

const PATTERNS: Record<LogPattern, RegExp> = {
  startup: /\b(start(?:ed|ing)?|listening|ready|boot(?:ed|ing)?|shipped|installed)\b/i,
  plugin: /\b(plugins?|bundles?)\b/i,
  tool: /\btools?\b|\btool\.[a-z_]+/i,
  model: /\b(model|provider|deepseek|anthropic|ollama|llm)\b/i,
}
/** The entrypoint prints this once per container start, before DSH starts (server/entrypoint.sh). */
const START_BANNER = /\brelay: shipped \S+, installed\b/
const FAILURE = /\b(fail(?:ed|s|ure)?|error|cannot find|could not load)\b/i
/** The entrypoint's "bundles: not loading a, b (added at runtime, not pinned in the image)". */
const DROPPED = /\bbundles: not loading (.+?) \(added at runtime/
const mentions = (line: string, name: string) => new RegExp(`(^|[^\\w@/.-])${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}($|[^\\w/.-])`).test(line)
const STAMP = /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\]?\s*/

/** A log line's own timestamp (an ISO time at its start), or undefined. */
export function lineTime(line: string): number | undefined {
  const m = STAMP.exec(line)
  if (m === null) return undefined
  const t = Date.parse(m[1]!.includes('T') ? m[1]! : m[1]!.replace(' ', 'T'))
  return Number.isFinite(t) ? t : undefined
}

// ── redaction ────────────────────────────────────────────────────────────

const PHONE = /(?<![\w.])\+?\d[\d ()-]{8,}\d(?![\w.])/g
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]+/g
const MARK = /\[(?:key|token|jwt|private key|number|email|hex|blob|redacted)\]|=\[redacted\]/g

/** One answer's text with control characters removed and secrets redacted; counts what was taken out. */
export function scrub(text: string): { text: string; redactions: number } {
  const before = (text.match(MARK) ?? []).length
  const out = text.split('\n').map(line => redact(line.replace(CONTROL, ' ')).replace(PHONE, '[number]')).join('\n')
  return { text: out, redactions: Math.max(0, (out.match(MARK) ?? []).length - before) }
}

const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|CREDENTIAL|AUTH)/i

/** The configured secret values (from settings whose names say they are secret), for the final check. */
export function secretValues(env: Record<string, string | undefined>): string[] {
  return Object.entries(env)
    .filter(([k, v]) => SECRET_NAME.test(k) && typeof v === 'string' && v.trim().length >= 6)
    .map(([, v]) => v!.trim())
}

/** True when any configured secret value appears in the text: the second net behind redaction. */
export function leaksSecret(text: string, secrets: string[]): boolean {
  return secrets.some(s => text.includes(s))
}

// ── renderers: one per kind, fixed code, plain text, ≤ 60 lines ─────────

const MAX_RENDER_LINES = 60
/** The model counts read at most this many entries per kind; at the cap the answer says "at least". */
const COUNT_CAP = 200
const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length))
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16)
const fit = (lines: string[]) => (lines.length > MAX_RENDER_LINES ? [...lines.slice(0, MAX_RENDER_LINES - 1), `… ${lines.length - MAX_RENDER_LINES + 1} more lines not shown`] : lines).join('\n')

export function renderCapability(f: { name: string; matches: Resolved[] }): string {
  if (f.matches.length === 0) return `Not known: "${f.name}" is not in the capability manifest.`
  return fit(f.matches.map(m => m.state === 'present'
    ? `present: ${m.label} (${m.id}): ${m.evidence}`
    : m.state === 'absent' ? `absent: ${m.label} (${m.id}): ${m.reason}` : `Not known: ${m.label} (${m.id}): ${m.reason}`))
}

export function renderTools(f: { groups: Array<{ group: string; registered: string[]; missing: string[] }> }): string {
  const reg = f.groups.reduce((n, g) => n + g.registered.length, 0)
  const all = f.groups.reduce((n, g) => n + g.registered.length + g.missing.length, 0)
  const lines = [`${reg} of ${all} expected tools registered (the manifest lists what is expected; the registry cannot list everything)`]
  for (const g of f.groups) {
    lines.push(`  ${pad(g.group, 11)} ${g.registered.length} of ${g.registered.length + g.missing.length}${g.missing.length ? `  missing: ${g.missing.join(', ')}` : ''}`)
  }
  return fit(lines)
}

export function renderPlugins(f: { profile: string; rows: PluginRow[]; log: string }): string {
  const lines = [`profile ${f.profile} · ${f.rows.length} bundle${f.rows.length === 1 ? '' : 's'} · load log: ${f.log}`]
  const w = Math.min(34, Math.max(...f.rows.map(r => r.name.length), 4))
  for (const r of f.rows) lines.push(`  ${pad(r.name, w)}  ${pad(r.version ?? '?', 10)}  ${r.state === 'unknown' ? 'loaded: unknown' : r.state}${r.why ? `: ${r.why}` : ''}`)
  return fit(lines)
}

export function renderErrors(f: { hours: number; entries: Array<{ at: number; severity: string; kind: string; message: string; source: string }>; busiest?: { kind: string; count: number } }): string {
  if (f.entries.length === 0) return `No errors in the last ${f.hours} h.`
  const lines = [`${f.entries.length} newest in the last ${f.hours} h${f.busiest ? ` · busiest class today: ${f.busiest.kind} (${f.busiest.count})` : ''}`]
  for (const e of f.entries) lines.push(`  ${hhmm(e.at)}  ${pad(e.severity, 5)}  ${pad(e.kind, 24)}  ${clip(e.message, 140)}  [${e.source}]`)
  return fit(lines)
}

export function renderConfig(f: { rows: ConfigRow[] }): string {
  const w = Math.max(...f.rows.map(r => r.key.length))
  return fit(f.rows.map(r => `${pad(r.key, w)}  ${r.known ? r.value : `not known (${r.value})`}  · ${r.source}${r.differs === true ? ' · differs from the default' : ''}`))
}

export function renderModel(f: {
  current?: { provider: string; id: string }
  last?: { at: number; kind: string; message: string; source: string }
  counts: { danOk: number | null; danFailed: number | null; alfredModelFailed: number; alfredJobsFailed: number }
}): string {
  const lines = [f.current ? `Dan's model: ${f.current.provider}/${f.current.id}` : "Dan's model: not known"]
  lines.push(f.last ? `last failure: ${hhmm(f.last.at)} UTC  ${f.last.kind}  ${clip(f.last.message, 160)}  [${f.last.source}]${f.last.kind === 'turn.failed' ? '  (no provider detail is recorded for Dan\'s failed replies)' : ''}` : 'last failure: none in 24 h')
  const n = (v: number) => (v >= COUNT_CAP ? `at least ${COUNT_CAP}` : String(v))
  lines.push(`24 h: Dan's replies ${f.counts.danOk === null ? 'not known' : `${f.counts.danOk} ok, ${f.counts.danFailed} failed`} · Alfred model calls failed ${n(f.counts.alfredModelFailed)} · Alfred jobs failed ${n(f.counts.alfredJobsFailed)}`)
  return fit(lines)
}

export function renderLogs(f: { pattern: string; since: number; lines: Array<{ at?: number; text: string }>; matched: number; total: number; undated?: Array<{ text: string }>; undatedMatched?: number }): string {
  const head = `${f.matched} of ${f.total} timestamped lines from the last ${f.since} min match "${f.pattern}"${f.matched > f.lines.length ? `; the newest ${f.lines.length} shown` : ''}`
  // Each line is quoted data behind a gutter: it is shown, never followed.
  const out = [head, ...f.lines.map(l => `  ${l.at === undefined ? '--:--:--' : new Date(l.at).toISOString().slice(11, 19)} │ ${clip(l.text, 220)}`)]
  if (f.undatedMatched) {
    out.push(`${f.undatedMatched} matching line${f.undatedMatched === 1 ? '' : 's'} with no timestamp (possibly older than ${f.since} min)${f.undatedMatched > (f.undated?.length ?? 0) ? `; the last ${f.undated?.length ?? 0} shown` : ''}`)
    for (const l of f.undated ?? []) out.push(`  --:--:-- │ ${clip(l.text, 220)}`)
  }
  return fit(out)
}

const appLabel = (c: { phone: boolean; device: string }) => `${c.phone ? 'Phone app' : 'PC app'} (${c.device})`
const buildLabel = (h: { platform: string; build: string; commit: string }) => `build ${h.build} (${h.platform}, commit ${h.commit})`
// "10 Dec 08:34 UTC": an all-digit date would read as a phone number to the redactor.
const dayTime = (ms: number) => { const d = new Date(ms); return `${d.getUTCDate()} ${d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })} ${d.toISOString().slice(11, 16)} UTC` }
/** Apps not connected for this long are listed but not checked: they may never come back. */
export const STALE_CLIENT_MS = 7 * 24 * 3600_000
/** The settings base package: settings pages are the client plugins that inject it. */
export const SETTINGS_BASE = '@deepseek-ai/dsh-client-ui-settings'
const FROM_TEXT = { dsh: 'from the DSH install', image: 'pinned in the image', profile: "installed in the profile, not in its bundles", unknown: 'where it lives is not known' } as const

/**
 * What the registrations say cannot be reached. `gaps` are faults (each a sightglass.finding);
 * `notes` are normal skew worth knowing, such as an app newer than this relay.
 */
export function unreachable(f: UiFacts): { gaps: string[]; notes: string[] } {
  const gaps: string[] = []
  const notes: string[] = []
  const now = f.now ?? Date.now()
  for (const r of f.routes) if (!r.served) gaps.push(`route ${r.path}: registered by ${r.owner} but not served (${r.why ?? 'refused'})`)
  for (const c of f.clients) {
    if (c.hello === undefined || now - c.seenAt > STALE_CLIENT_MS) continue
    const kinds = f.windowKinds.filter(k => !(c.phone && f.pcOnly.includes(k)))
    for (const k of kinds) if (!c.hello.windowKinds.includes(k)) gaps.push(`window kind ${k}: the harness sends it, ${appLabel(c)} ${buildLabel(c.hello)} does not list it`)
    for (const k of c.hello.windowKinds) if (!f.windowKinds.includes(k)) notes.push(`window kind ${k}: ${appLabel(c)} can show it; this relay does not send it`)
  }
  return { gaps, notes }
}

export function renderUi(f: UiFacts): string {
  const now = f.now ?? Date.now()
  const lines: string[] = []
  lines.push(`Web pages and routes on the admin web server, registered by jarvis-dsh-relay${f.relayBuild ? ` ${f.relayBuild}` : ''}:`)
  if (f.routes.length === 0) lines.push('  none registered')
  for (const r of f.routes) lines.push(`  ${pad(r.path, 34)} ${pad(r.kind, 6)} ${r.served ? 'served' : `NOT served (${r.why ?? 'refused'})`}  ${clip(r.what, 80)}`)
  lines.push("  Other plugins' routes: not known (the web server keeps no list it shares).")
  lines.push('')
  if (f.clientPlugins === undefined) {
    lines.push("Admin screen client plugins: not known (DSH's client module table is not available).")
    lines.push('Settings pages: not known.')
  } else {
    const cp = f.clientPlugins
    const all = cp.entries
    const count = (from: string) => all.filter(e => e.from === from).length
    const shown = cp.total > all.length ? ` (the first ${all.length} are read)` : ''
    lines.push(`Admin screen client plugins: ${cp.total}${shown}: ${count('dsh')} from the DSH install${cp.release ? ` ${cp.release.version}${cp.release.commit ? `, commit ${cp.release.commit}` : ''}` : ''}, ${count('image') + count('profile')} from the profile, ${count('unknown')} not known.`)
    for (const e of all.filter(e => e.from !== 'dsh')) lines.push(`  ${pad(e.id, 40)} ${pad(e.version ?? 'version not known', 18)} ${FROM_TEXT[e.from]}`)
    const pages = all.filter(e => e.id !== SETTINGS_BASE && e.inject.includes(SETTINGS_BASE))
    if (pages.length > 0 || all.some(e => e.id === SETTINGS_BASE)) {
      lines.push(`Settings pages (client plugins that plug into ${SETTINGS_BASE}): ${pages.length === 0 ? 'none' : pages.map(e => e.id.startsWith(`${SETTINGS_BASE}-`) ? e.id.slice(SETTINGS_BASE.length + 1) : e.id).join(', ')}.`)
    } else {
      lines.push('Settings pages: not known (no settings base in the table).')
    }
  }
  lines.push('')
  lines.push(`Window kinds the harness sends: ${f.windowKinds.join(', ')}${f.pcOnly.length ? ` (${f.pcOnly.join(', ')} to the PC only)` : ''}.`)
  lines.push(`Notification kinds sent to the phone: ${f.notifyKinds.join(', ')} (the phone shows any kind; it lists the ones it handles on their own).`)
  if (f.clients.length === 0) lines.push('Apps: none has connected since the board started keeping track.')
  for (const c of f.clients) {
    const stale = now - c.seenAt > STALE_CLIENT_MS ? ' (not seen for over 7 days; not checked)' : ''
    if (c.hello === undefined) {
      lines.push(`${appLabel(c)}, last connected ${dayTime(c.seenAt)}: build not known (it did not report itself on this link: an older build, or its hello was not sent or refused)${stale}.`)
      continue
    }
    const h = c.hello
    lines.push(`${appLabel(c)}, ${buildLabel(h)}, reported ${dayTime(h.at)}${stale}:`)
    lines.push(`  ${c.phone ? 'cards' : 'windows'}: ${h.windowKinds.length ? h.windowKinds.join(', ') : 'none'}`)
    if (c.phone) lines.push(`  notifications handled on their own: ${h.notifyKinds.length ? h.notifyKinds.join(', ') : 'none'}`)
  }
  lines.push('')
  const { gaps, notes } = unreachable(f)
  lines.push(gaps.length === 0 ? 'Registered but never reachable: none found.' : 'Registered but never reachable:')
  for (const g of gaps) lines.push(`  - ${g}`)
  if (notes.length > 0) {
    lines.push('Notes (not faults):')
    for (const n of notes) lines.push(`  - ${n}`)
  }
  if (f.refusals.length > 0) {
    lines.push('Windows an app refused (newest last, in the app\'s words):')
    for (const r of f.refusals.slice(-5)) lines.push(`  ${dayTime(r.at)} ${r.device}: ${clip(r.error, 120)}`)
  }
  return fit(lines)
}

// ── adapters ─────────────────────────────────────────────────────────────

type Raw = { status: 'ok' | 'unknown'; text: string; facts: Record<string, unknown>; findings?: string[] }
const unknown = (reason: string, facts: Record<string, unknown> = {}): Raw => ({ status: 'unknown', text: `Not known: ${reason}.`, facts: { reason, ...facts } })

async function answer(kind: AskKind, params: Record<string, unknown>, deps: QuestionDeps): Promise<Raw> {
  const manifest = deps.manifest ?? MANIFEST
  switch (kind) {
    case 'capability': {
      const name = String(params.name)
      const pinned = () => pinnedBundles(deps.profileDir)
      const matches = lookup(name, manifest).map(c => resolve(c, { tool: deps.tool, env: k => deps.env[k], pinned }))
      const facts = { name, matches }
      return { status: matches.length === 0 || matches.every(m => m.state === 'unknown') ? 'unknown' : 'ok', text: renderCapability(facts), facts }
    }
    case 'tools': {
      const names = params.group ? [String(params.group)] : Object.keys(manifest.groups)
      const groups = names.map(group => {
        const expected = manifest.groups[group] ?? []
        return { group, registered: expected.filter(t => deps.tool(t)), missing: expected.filter(t => !deps.tool(t)) }
      })
      const findings = groups.filter(g => g.missing.length > 0 && g.registered.length > 0).map(g => `tools: ${g.group} is missing ${g.missing.join(', ')}`)
      const facts = { groups }
      return { status: 'ok', text: renderTools(facts), facts, findings }
    }
    case 'plugins': {
      if (deps.profileDir === undefined) return unknown('the profile folder is not known (DSH_HOME is not set)')
      let pkg: { dependencies?: Record<string, unknown>; dsh?: { profile?: { bundles?: unknown } } }
      try {
        pkg = JSON.parse(readFileSync(join(deps.profileDir, 'package.json'), 'utf8'))
      } catch {
        return unknown("the profile's package.json could not be read")
      }
      const bundles = Array.isArray(pkg.dsh?.profile?.bundles) ? (pkg.dsh!.profile!.bundles as unknown[]).filter((b): b is string => typeof b === 'string') : []
      const deps2 = Object.keys(pkg.dependencies ?? {})
      // Load errors come only from the configured log, never from a search for one, and only from
      // this start: lines after the entrypoint's last "relay: shipped" banner. Without a banner in the
      // tail, a failure line cannot be tied to this start, so it is never reported as "failed".
      let logLines: string[] | undefined
      let logState = 'not configured'
      if (deps.serverLog?.path !== undefined) {
        try { logLines = tailLines(deps.serverLog.path); logState = 'read' } catch { logState = 'unreadable' }
      } else if (deps.serverLog?.rejected) {
        logState = 'rejected at startup'
      }
      let thisStart: string[] | undefined
      if (logLines !== undefined) {
        const boot = logLines.map(l => START_BANNER.test(l)).lastIndexOf(true)
        if (boot >= 0) thisStart = logLines.slice(boot + 1)
        else logState = 'read, but this start is not in it'
      }
      const lastAbout = (name: string) => thisStart?.slice().reverse().find(l => mentions(l, name))
      const staleFailure = (name: string) => thisStart === undefined && logLines?.some(l => mentions(l, name) && FAILURE.test(l))
      const dropped = new Set(thisStart?.flatMap(l => DROPPED.exec(l)?.[1]?.split(',').map(x => x.trim()) ?? []) ?? [])
      const rows: PluginRow[] = []
      for (const name of [...bundles, ...deps2.filter(d => !bundles.includes(d))].slice(0, 40)) {
        const version = installedVersion(deps.profileDir, name)
        const pinned = bundles.includes(name)
        const last = pinned ? lastAbout(name) : undefined
        const ev = LOAD_EVIDENCE[name]
        if (!pinned) {
          rows.push({ name, version, state: 'not loaded', why: dropped.has(name) ? 'added at runtime; the entrypoint dropped it at this start (not pinned in the image)' : 'installed but not in dsh.profile.bundles, so this profile does not load it' })
        } else if (last !== undefined && FAILURE.test(last) && !DROPPED.test(last)) {
          rows.push({ name, version, state: 'failed', why: clip(scrub(last.replace(STAMP, '')).text.trim(), 160) })
        } else if (version === null) {
          rows.push({ name, version, state: 'unknown', why: 'pinned, but its module is not installed' })
        } else if (ev?.self || (ev?.tool !== undefined && deps.tool(ev.tool))) {
          rows.push({ name, version, state: 'loaded', why: ev.label })
        } else if (staleFailure(name)) {
          rows.push({ name, version, state: 'unknown', why: 'a failure line is in the log, but not from this start' })
        } else if (ev?.tool !== undefined) {
          rows.push({ name, version, state: 'unknown', why: `pinned and installed, but ${ev.tool} is not registered` })
        } else {
          rows.push({ name, version, state: 'unknown', why: 'pinned and installed; nothing confirms it loaded' })
        }
      }
      const findings = rows.filter(r => r.state === 'failed').map(r => `plugin ${r.name} failed to load`)
      const facts = { profile: deps.profileDir.split('/').pop() ?? 'jarvis', rows, log: logState }
      return { status: 'ok', text: renderPlugins(facts), facts, findings }
    }
    case 'errors': {
      const book = deps.book?.()
      if (book === undefined) return unknown('the error book is off')
      const entries = book.find({ hours: Number(params.hours), limit: Number(params.limit) }).map(e => ({ at: e.at, severity: e.severity, kind: e.kind, message: e.message, source: e.source }))
      const top = book.summary(1).classes[0]
      const facts = { hours: Number(params.hours), entries, ...(top ? { busiest: { kind: top.kind, count: top.inPeriod } } : {}) }
      return { status: 'ok', text: renderErrors(facts), facts }
    }
    case 'config': {
      const rows = (params.keys as string[]).map(k => CONFIG_KEYS.find(c => c.key === k)!.read(deps))
      const facts = { rows }
      return { status: rows.every(r => !r.known) ? 'unknown' : 'ok', text: renderConfig(facts), facts }
    }
    case 'model': {
      const book = deps.book?.()
      if (book === undefined) return unknown('the error book is off')
      const modelFails = book.find({ hours: 24, kind: 'alfred.model.call.failed', limit: COUNT_CAP })
      const jobFails = book.find({ hours: 24, kind: 'alfred.job.failed', limit: COUNT_CAP })
      const turnFails = book.find({ hours: 24, kind: 'turn.failed', limit: COUNT_CAP })
      const last = [...modelFails, ...jobFails, ...turnFails].sort((a, b) => b.at - a.at)[0]
      const turns = deps.turns?.()
      const m = deps.model?.()
      const facts = {
        ...(m ? { current: { provider: m.provider, id: m.id } } : {}),
        ...(last ? { last: { at: last.at, kind: last.kind, message: last.message, source: last.source } } : {}),
        counts: {
          danOk: turns === undefined ? null : turns.filter(t => t.status !== 'failed').length,
          danFailed: turns === undefined ? null : turns.filter(t => t.status === 'failed').length,
          alfredModelFailed: modelFails.length,
          alfredJobsFailed: jobFails.length,
        },
      }
      return { status: 'ok', text: renderModel(facts), facts }
    }
    case 'logs': {
      if (deps.serverLog?.rejected) return unknown(`the server log path was rejected at startup (${deps.serverLog.rejected})`)
      if (deps.serverLog?.path === undefined) return unknown('no server log path configured')
      let all: string[]
      try { all = tailLines(deps.serverLog.path) } catch { return unknown('the server log could not be read') }
      const from = deps.now() - Number(params.since) * 60_000
      const re = PATTERNS[params.pattern as LogPattern]
      const timed = all.map(text => ({ at: lineTime(text), text }))
      // Lines with their own time get the window; lines without one cannot be placed in it, so they
      // are counted and shown apart as "possibly older", never passed off as recent.
      const inWindow = timed.filter(l => l.at !== undefined && l.at >= from)
      const untimed = timed.filter(l => l.at === undefined)
      const hits = inWindow.filter(l => re.test(l.text))
      const loose = untimed.filter(l => re.test(l.text))
      const max = Math.max(1, Math.min(40, deps.maxLines ?? 40))
      const looseMax = Math.min(loose.length, Math.max(0, max - Math.min(hits.length, max)), 15)
      const lines = hits.slice(-(max - looseMax)).map(l => ({ at: l.at!, text: l.text.replace(STAMP, '') }))
      const undated = looseMax > 0 ? loose.slice(-looseMax).map(l => ({ text: l.text })) : []
      const facts = { pattern: String(params.pattern), since: Number(params.since), lines, matched: hits.length, total: inWindow.length, undated, undatedMatched: loose.length }
      return { status: 'ok', text: renderLogs(facts), facts }
    }
    case 'health': {
      if (deps.health === undefined) return unknown('the health checks are not available')
      const outcomes = await runChecks(deps.health(), { scope: String(params.scope), now: deps.now })
      const shown = outcomes.filter(o => o.status !== 'ok')
      const full = checklistText(outcomes).split('\n')
      // The summary line, then only what is not ok (the same checklist health_check returns).
      const text = shown.length === 0 ? `${full[0]} Everything checked is ok.` : full.filter((l, i) => i === 0 || !l.startsWith('[ok]')).join('\n')
      return { status: 'ok', text, facts: { scope: params.scope, outcomes: outcomes.map(o => ({ id: o.id, status: o.status, detail: o.detail })) } }
    }
    case 'now': case 'resources': case 'code': case 'changes': case 'secrets': case 'sessions': case 'trace': {
      const composeYaml = () => { if (deps.composeFile === undefined) return undefined; try { return readFileSync(deps.composeFile, 'utf8').slice(0, 200_000) } catch { return undefined } }
      return await answerMore(kind, params, { ...deps, now: deps.now }, { composeYaml })
    }
    case 'ui': {
      if (deps.ui === undefined) return unknown('the surface registries are not available')
      const f = { ...deps.ui(), now: deps.now() }
      const { gaps, notes } = unreachable(f)
      const facts = { ...f, unreachable: gaps, notes }
      return { status: 'ok', text: renderUi(f), facts, findings: gaps.map(g => `ui: ${g}`) }
    }
  }
}

/** Deep copy of facts with every string scrubbed, so nothing kept is less clean than the text. */
function scrubFacts(v: unknown): unknown {
  if (typeof v === 'string') return scrub(v).text
  if (Array.isArray(v)) return v.map(scrubFacts)
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubFacts(x)]))
  return v
}

/**
 * Ask one question: check it, read its one source, render fixed text, redact, and withhold the
 * whole answer if a configured secret value still shows. Never throws: a failing adapter is an
 * honest "unknown" with the error's class, and `failed` says so for the error book.
 */
export async function ask(kind: string, p: AskParams, deps: QuestionDeps): Promise<Answer & { failed?: string }> {
  const checked = check(kind, p, deps.manifest ?? MANIFEST)
  if (!checked.ok) {
    const question = (KINDS as readonly string[]).includes(kind) ? `${kind[0]!.toUpperCase()}${kind.slice(1)}: with parameters the board does not take` : `A kind the board does not answer ("${scrub(kind.slice(0, 40)).text}")`
    const r = scrub(checked.refusal)
    if (leaksSecret(question, secretValues(deps.env))) return { status: 'refused', kind, question: 'A kind the board does not answer ([withheld: secret match])', text: 'Refused: that is not a kind the board answers.', redactions: r.redactions }
    if (leaksSecret(r.text, secretValues(deps.env))) return { status: 'refused', kind, question, text: 'Refused: those parameters are not allowed (refusal withheld: secret match).', redactions: r.redactions }
    return { status: 'refused', kind, question, text: r.text, redactions: r.redactions }
  }
  // The question embeds Dan's own text (a grep pattern, a capability name): it is scrubbed and
  // secret-checked like the answer, so the page and both audit logs never hold a value he typed.
  const secrets = secretValues(deps.env)
  const q = scrub(questionText(kind, checked.params)).text
  const question = leaksSecret(q, secrets) ? `${kind[0]!.toUpperCase()}${kind.slice(1)}: [question withheld: secret match]` : q
  let raw: Raw
  let failed: string | undefined
  try {
    raw = await answer(kind as AskKind, checked.params, deps)
  } catch (error) {
    failed = error instanceof Error ? error.constructor.name : 'Error'
    raw = unknown(`the ${kind} source failed (${failed})`)
  }
  const { text, redactions } = scrub(raw.text)
  const facts = scrubFacts(raw.facts) as Record<string, unknown>
  if (leaksSecret(text, secrets) || leaksSecret(JSON.stringify(facts), secrets)) {
    return { status: 'unknown', kind, question, text: 'Not known: answer withheld (secret match).', facts: { withheld: true }, redactions }
  }
  return { status: raw.status, kind, question, text, facts, redactions, ...(raw.findings?.length ? { findings: raw.findings } : {}), ...(failed ? { failed } : {}) }
}
