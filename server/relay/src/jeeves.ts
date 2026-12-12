/**
 * Jeeves, Dan's thinking partner (docs/jeeves.md): the books, with no DSH imports, so
 * they are unit-tested as is. jeeves-agent.ts runs Jeeves and the meeting.
 *
 *   Jeeves (ideas) -> Dan (judgement) -> user (approval) -> Alfred (build) -> Jeeves (did it help?)
 *
 * This file holds the settings, the files Jeeves may and may not write, the checks a
 * brief must pass (three parts: FIX, at most 3 ideas with evidence; exactly one HORIZON
 * idea, not repeated within 14 days; exactly one REFLECTION on a real turn of Dan's; the
 * plugin rule; no rejected idea coming back), the backlog, the reflections, the brief and
 * scorecard as Markdown, and prompt-injection spotting in what Jeeves reads.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { redact } from './activity.ts'
import { WEEKDAYS, parseTime, validTimeZone, type Weekday } from './scheduler.ts'

// ── settings ───────────────────────────────────────────────────────────────

export const TOPICS = ['models', 'harness', 'voice', 'memory', 'safety'] as const
export type Topic = typeof TOPICS[number]
export const TOPIC_LABELS: Record<Topic, string> = {
  models: 'new models and model features',
  harness: 'agent harness and tool releases (DSH, DSH plugins, MCP servers)',
  voice: 'speech-to-text and voice',
  memory: 'memory and planning techniques',
  safety: 'safety and evaluation methods',
}

export interface JeevesSettings {
  /** The meeting, local time "HH:MM"; Jeeves starts preparing budgetMinutes earlier. */
  meetingTime: string
  /** Preparation time per day, minutes. */
  budgetMinutes: number
  /** Money per day (scan + meeting), US dollars. */
  budgetUsd: number
  topics: Record<Topic, boolean>
  /** The weekly scorecard's day (0 = Sunday), at the meeting time. */
  scorecardDay: Weekday
  /** "pause Jeeves": no meetings until resumed. */
  paused: boolean
  /** IANA zone, or "auto" for the zone the user's devices report. */
  timeZone: string
}

export const DEFAULT_SETTINGS: JeevesSettings = {
  meetingTime: '12:00',
  budgetMinutes: 10,
  budgetUsd: 1,
  topics: { models: true, harness: true, voice: true, memory: true, safety: true },
  scorecardDay: 0,
  paused: false,
  timeZone: 'auto',
}

export type SettingsChange = Partial<Omit<JeevesSettings, 'topics'>> & { topics?: Partial<Record<Topic, boolean>> }

/** Check a change; throws with a message the user can read. */
export function applySettings(current: JeevesSettings, change: SettingsChange): JeevesSettings {
  const next: JeevesSettings = { ...current, topics: { ...current.topics } }
  if (change.meetingTime !== undefined) {
    const t = parseTime(String(change.meetingTime))
    if (t === undefined) throw new Error('the meeting time must look like 12:00')
    next.meetingTime = `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`
  }
  if (change.budgetMinutes !== undefined) {
    const n = Number(change.budgetMinutes)
    if (!Number.isInteger(n) || n < 2 || n > 60) throw new Error('the time budget must be 2 to 60 minutes')
    next.budgetMinutes = n
  }
  if (change.budgetUsd !== undefined) {
    const n = Number(change.budgetUsd)
    if (!Number.isFinite(n) || n < 0.05 || n > 20) throw new Error('the money budget must be $0.05 to $20 a day')
    next.budgetUsd = Math.round(n * 100) / 100
  }
  if (change.topics !== undefined) {
    for (const [k, v] of Object.entries(change.topics)) {
      if (!(TOPICS as readonly string[]).includes(k)) throw new Error(`there is no topic ${k}`)
      if (typeof v !== 'boolean') throw new Error(`topic ${k} must be on or off`)
      next.topics[k as Topic] = v
    }
  }
  if (change.scorecardDay !== undefined) {
    const d = Number(change.scorecardDay)
    if (!Number.isInteger(d) || d < 0 || d > 6) throw new Error('the scorecard day must be 0 (Sunday) to 6 (Saturday)')
    next.scorecardDay = d as Weekday
  }
  if (change.paused !== undefined) next.paused = change.paused === true
  if (change.timeZone !== undefined) {
    const tz = String(change.timeZone).trim()
    if (tz !== 'auto' && !validTimeZone(tz)) throw new Error(`${tz} is not a time zone`)
    next.timeZone = tz
  }
  return next
}

export class JeevesSettingsStore {
  private current: JeevesSettings
  /** The last zone a device reported, for timeZone "auto". */
  private seenZone: string

  private readonly file: string
  private readonly onError: (m: string) => void

  constructor(file: string, fallbackZone: string, onError: (m: string) => void = () => {}) {
    this.file = file
    this.onError = onError
    this.current = { ...DEFAULT_SETTINGS, topics: { ...DEFAULT_SETTINGS.topics } }
    this.seenZone = fallbackZone
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      const { seenZone, ...rest } = raw
      try { this.current = applySettings(this.current, rest as SettingsChange) } catch (e) { onError(`jeeves settings: ${String(e)}`) }
      if (typeof seenZone === 'string' && validTimeZone(seenZone)) this.seenZone = seenZone
    } catch { /* defaults */ }
  }

  get(): Readonly<JeevesSettings> { return this.current }

  /** The zone the meetings follow. */
  zone(): string { return this.current.timeZone === 'auto' ? this.seenZone : this.current.timeZone }

  /** A device said which zone it is in (the orb's clock line). */
  sawZone(tz: string): void {
    if (tz === this.seenZone || !validTimeZone(tz)) return
    this.seenZone = tz
    this.save()
  }

  update(change: SettingsChange): Readonly<JeevesSettings> {
    this.current = applySettings(this.current, change)
    this.save()
    return this.current
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(`${this.file}.tmp`, JSON.stringify({ ...this.current, seenZone: this.seenZone }, null, 2))
      renameSync(`${this.file}.tmp`, this.file)
    } catch (e) {
      this.onError(`could not save Jeeves's settings: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

export function describeSettings(s: JeevesSettings, zone: string): string {
  const on = TOPICS.filter(t => s.topics[t])
  return `${s.paused ? 'Paused. ' : ''}Meeting ${s.meetingTime} (${zone}), preparing for ${s.budgetMinutes} minutes, at most $${s.budgetUsd.toFixed(2)} a day; `
    + `topics: ${on.length ? on.join(', ') : 'none'}; scorecard on ${WEEKDAYS[s.scorecardDay]}s.`
}

// ── files ──────────────────────────────────────────────────────────────────

/** Files only the relay writes: Jeeves submits briefs through submit_brief, never by hand. */
const RELAY_FILES = /^(briefs\/.*|backlog\.(md|json)|reflections\.(md|json)|scorecard\.md|settings\.json|schedule\.json|audit\.log|sources\.md|skips\.json)$/

/**
 * Where a path Jeeves asked to write lands, or why not. Only notes under jeeves/ (the
 * jeeves folder on the server); everything else is refused, and the caller logs it.
 */
export function jeevesWritePath(dir: string, path: string): { ok: true; file: string } | { ok: false; why: string } {
  const p = String(path ?? '').trim().replace(/^\.\//, '')
  if (p === '' || p.length > 200) return { ok: false, why: 'no path given' }
  if (p.startsWith('/') || p.includes('\\') || /^[A-Za-z]:/.test(p) || p.split('/').some(s => s === '..' || s === '.' || s === '')) {
    return { ok: false, why: `${p} is outside the jeeves folder` }
  }
  const rel = p.startsWith('jeeves/') ? p.slice('jeeves/'.length) : p
  if (!p.startsWith('jeeves/') && p.includes('/') && !p.startsWith('notes/')) return { ok: false, why: `${p} is outside the jeeves folder` }
  if (RELAY_FILES.test(rel)) return { ok: false, why: `${rel} is kept by the relay (submit the brief with submit_brief; the user edits sources.md)` }
  if (!/^notes\/[A-Za-z0-9._-]{1,80}\.md$/.test(rel)) return { ok: false, why: 'Jeeves may write only jeeves/notes/<name>.md' }
  return { ok: true, file: join(dir, rel) }
}

export const DEFAULT_SOURCES = `# Jeeves's sources

You can edit this file: tell Dan ("add ... to Jeeves's sources"), or edit it in the
artifact panel. Jeeves reads it before every scan. One source per bullet.

Quality bar: evidence or no idea. Prefer primary sources. "Nothing today" is fine.

## 1. arXiv
- Taxonomy: https://arxiv.org/category_taxonomy
- Daily lists: https://arxiv.org/list/<category>/new
- Core: cs.AI, cs.CL, cs.LG, cs.MA, cs.SE
- Skim: cs.IR, cs.HC, cs.CR, eess.AS, cs.SD

## 2. GitHub trending
- https://github.com/trending (daily) and https://github.com/trending?since=weekly
- Topics: ai-agents, mcp, llm, speech-to-text, dsh-plugin (https://github.com/topics/<topic>)
- Before suggesting anything: check recent activity, the licence and open issues.

## 3. DSH plugins
- https://awesome-dsh-plugin.com/ (list in github.com/awesome-dsh-plugin/awesome-dsh-plugin, data/plugins/)
- https://github.com/topics/dsh-plugin
- Any plugin idea follows the plugin rule: high risk, alone, Alfred's source check, pinned commit.

## 4. X (Twitter)
- Through search results only (no login or API yet). Confirm every claim against an official source.

## 5. Web search (lookout_search)
- Release notes, changelogs and docs; cross-checking.

## 6. Official release notes
- Model providers' release notes and changelogs
- DSH changelog: https://github.com/deepseek-ai/deepseek-harness/releases
- GitHub releases of tools Dan uses (Tauri, Playwright MCP, MemPalace, SearXNG, Kokoro)
`

/**
 * What Dan already has (keep in step with docs/), so Jeeves does not propose what exists.
 * Jeeves reads this before every brief; a horizon idea must build on it, not repeat it.
 */
export const DAN_SETUP = `- Voice: streaming speech recognition, and Kokoro v1.0 (voice bm_daniel, en-GB) already running on the server (jarvis-voice); filler line at 1.2 s, first word budget 2 s.
- Brain: DeepSeek Harness (DSH 0.2.2-rc.5) on a Hostinger VPS; the model is a Settings choice (voice and typed); Rust gate in front, Tailscale only.
- Devices: Tauri orb app on the Windows PC (task windows, artifact panel), Android app (keeps running with the screen off).
- Memory: MemPalace long-term memory on the server.
- Web: Lookout (search via SearXNG/Brave/Tavily, read, news, weather, capture, compare) and a Playwright browser with approvals.
- Files: a Dan folder on the PC and one on the phone (fs_* tools, approvals on the device); a to-do list tool.
- Helpers: up to 3 background helper agents (researcher, writer, builder, files).
- Alfred: a sandboxed developer (own container, plans approved by the user, PRs on Dan's repo, GitHub checks, merges only with the user's yes).
- Morning Room: news, weather and YouTube tiles (Rust service), YouTube search.
- health_check: one read-only check of the whole setup.
- Jeeves (you): daily brief, backlog, scorecard; Dan's activity log (tool calls, timings, corrections) and redacted turn excerpts.
- Not yet: an eval/test set from Dan's own logs, MCP for Dan's own tools, self-hosted or fine-tuned models.`

/** The five horizon options Jeeves raised on 7 Dec 2026, with the user's and Dan's view: seeded once so the 14-day rule knows them. */
export const HORIZON_SEED: Array<{ idea: string; whyGoal: string; firstStep: string; cost: string; risk: typeof RISKS[number]; riskNote: string; source: string; sourceKind: 'primary' | 'project' | 'vendor' | 'unproven'; topic: string; status: 'new' | 'rejected'; reason: string }> = [
  { idea: 'Learn from Dan\'s own mistakes: a replayable test set from logged corrections and failed calls', whyGoal: 'You cannot improve towards anything without measuring it; every change Alfred makes gets scored before it is merged.', firstStep: 'Alfred exports the last 30 days of corrections as test cases.', cost: 'low', risk: 'med', riskNote: 'It reads the user\'s logs, so a privacy check is needed.', source: 'unproven design', sourceKind: 'unproven', topic: 'evaluation', status: 'new', reason: 'Dan\'s view: do this first; it is the measuring stick everything else is judged by. No specific eval harness checked yet.' },
  { idea: 'Move Dan\'s tools onto MCP (standard tool plugs)', whyGoal: 'Any agent or self-hosted model can use Dan\'s tools without custom glue.', firstStep: 'Alfred checks which of Dan\'s tools already speak MCP.', cost: 'low to medium', risk: 'med', riskNote: 'Low to medium.', source: 'https://modelcontextprotocol.io', sourceKind: 'primary', topic: 'capabilities', status: 'new', reason: 'Source: modelcontextprotocol.io, spec 2026-07-28.' },
  { idea: 'Run our own Kokoro voice (82M) on the server', whyGoal: 'Fewer outside calls, possibly faster speech.', firstStep: 'A speed test against the current voice.', cost: 'low', risk: 'low', riskNote: 'Low.', source: 'https://huggingface.co/hexgrad/Kokoro-82M', sourceKind: 'project', topic: 'voice', status: 'rejected', reason: 'already live: Dan\'s voice is Kokoro bm_daniel on the server since PR 7' },
  { idea: 'A scientist agent: one testable hypothesis a week about how Dan works', whyGoal: 'A read-only agent that writes a hypothesis with a test that could prove it wrong.', firstStep: 'Write the hypothesis format and one example from the logs.', cost: 'medium', risk: 'med', riskNote: 'Medium; no existing project checked.', source: 'unproven design', sourceKind: 'unproven', topic: 'agents', status: 'new', reason: 'Unproven design.' },
  { idea: 'Our own fine-tuned model, later', whyGoal: 'A model shaped by Dan\'s own work.', firstStep: 'Agree the bar it must clear (needs the test set from the first idea).', cost: 'high', risk: 'high', riskNote: 'High cost and risk.', source: 'unproven design', sourceKind: 'unproven', topic: 'self-hosted', status: 'new', reason: 'Only once the test set gives a baseline to beat.' },
]

// ── ideas and briefs ───────────────────────────────────────────────────────

export const EFFORTS = ['S', 'M', 'L'] as const
export const RISKS = ['low', 'med', 'high'] as const
export const NEXT_STEPS = ['try now', 'alfred job', 'just watch'] as const
/** Ideas with any of these are high risk and decided one by one. */
export const HIGH_RISK_TAGS = ['privacy', 'security', 'money', 'plugin', 'rules'] as const
export type HighRiskTag = typeof HIGH_RISK_TAGS[number]
export const MEASURES = ['failures', 'slow', 'corrections', 'first-text'] as const
/** The FIX part: at most this many ideas a day. */
export const MAX_FIXES = 3
/** HORIZON topics, rotated: the same topic is not brought two briefs running. */
export const HORIZON_TOPICS = ['capabilities', 'agents', 'learning', 'self-hosted', 'evaluation', 'memory', 'voice', 'safety'] as const
export type HorizonTopic = typeof HORIZON_TOPICS[number]
/** What kind of source backs a horizon idea. Vendor claims are labelled unverified. */
export const SOURCE_KINDS = ['primary', 'project', 'vendor', 'unproven'] as const
export const HORIZON_REPEAT_DAYS = 14
export const REFLECTION_KINDS = ['habit', 'prompt'] as const

export interface IdeaInput {
  what: string
  why: string
  evidence: string[]
  benefit: string
  effort: string
  risk: string
  risk_note: string
  next: string
  topic?: string
  tags?: string[]
  /** Plugin ideas: github:owner/repo#<40-hex commit>. */
  plugin?: string
  /** Plugin ideas: the id of Alfred's read-only source check of that commit (alfred_ask), e.g. q3. */
  source_check?: string
  /** How to tell later whether it helped, from Dan's activity log. */
  measure?: { kind: string; tool?: string }
}

export interface Idea {
  what: string
  why: string
  evidence: string[]
  benefit: string
  effort: typeof EFFORTS[number]
  risk: typeof RISKS[number]
  riskNote: string
  next: typeof NEXT_STEPS[number]
  topic: Topic | 'inward'
  tags: HighRiskTag[]
  plugin?: { ref: string; sourceCheck: string; summary: string }
  measure?: { kind: typeof MEASURES[number]; tool?: string }
  /** The backlog id this idea has (new, or the earlier one it repeats). */
  id?: string
  /** It repeats an open backlog idea. */
  repeatOf?: string
}

export const PINNED_PLUGIN = /^github:([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})#([0-9a-f]{40})$/

/** What Jeeves has really seen in this run, so evidence can be checked. */
export interface Evidence {
  /** A "log:DATE#N" reference names a real line of Dan's activity log. */
  hasLog(ref: string): boolean
  /** Pages and search results Jeeves read in this run. */
  urls: Set<string>
  /** Alfred's read-only checks in this run: id -> the plugin ref it looked at and his answer. */
  checks: Map<string, { ref?: string; answer: string }>
  /** A "turn:DATE#N" reference names a real (redacted) turn Jeeves read with dan_turns. */
  turn?(ref: string): { said: string; reply: string } | undefined
  /** Whether the user talked to Dan at all in the last 24 hours (else no reflection is possible). */
  hadTurns?: boolean
  /** Today's date (the user's zone), for the 14-day horizon rule. */
  today?: string
}

/** HORIZON: one forward-looking idea for the next 3 to 12 months. */
export interface Horizon {
  idea: string
  whyGoal: string
  firstStep: string
  cost: string
  risk: typeof RISKS[number]
  riskNote: string
  /** An https address Jeeves read this run, or "unproven design". */
  source: string
  sourceKind: typeof SOURCE_KINDS[number]
  topic: HorizonTopic
  tags: HighRiskTag[]
  id?: string
}

/** REFLECTION: one question about Dan's own thinking, on a real turn. */
export interface Reflection {
  turn: string
  /** The turn, as logged (already redacted and cut short). */
  quote: { said: string; reply: string }
  observation: string
  habit: string
  kind: typeof REFLECTION_KINDS[number]
  /** A change to Dan's prompt or rules: the user's yes, never applied by Jeeves. */
  touchesRules: boolean
  id?: string
}

const PLUGIN_WORDS = /\b(dsh[- ]plugins?|plugins?|mcp servers?)\b|github:[\w.-]+\/[\w.-]+/i
const RULE_WORDS = /\b(dan'?s (instructions|prompt|persona|rules|permissions|tools)|approval (rules|policy|cards?)|safety rules?|house rules|guard|sandbox)\b/i
const PRIVACY_WORDS = /\b(privacy|personal data|location|contacts|microphone recordings?|memories)\b/i
const SECURITY_WORDS = /\b(security|credentials?|secrets?|api keys?|access tokens?|passwords?|auth(entication)?|firewall|tailscale|encryption)\b/i
const MONEY_WORDS = /\b(money|pay(ment)?s?|billing|subscription|cost more|spend)\b/i

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w))
const STOP = new Set(['the', 'and', 'for', 'with', 'dan', 'dans', 'that', 'from', 'into', 'add', 'use', 'make', 'when', 'its', 'new', 'better'])

/** How alike two idea lines are (0..1), by the words they share. */
export function similarity(a: string, b: string): number {
  const x = new Set(norm(a))
  const y = new Set(norm(b))
  if (x.size === 0 || y.size === 0) return 0
  let both = 0
  for (const w of x) if (y.has(w)) both += 1
  return both / Math.min(x.size, y.size) * (Math.min(x.size, y.size) / Math.max(x.size, y.size)) ** 0.25
}

export interface BriefCheck {
  ok: boolean
  /** One line per problem, for Jeeves to fix and submit again. */
  problems: string[]
  ideas: Idea[]
  horizon?: Horizon
  /** Undefined when there were no turns to reflect on. */
  reflection?: Reflection
}

const RULE_CHANGE_WORDS = /\b(prompt|system prompt|instructions?|persona|rules?|policy|approval|permissions?|safety)\b/i

/** The HORIZON part: exactly one, every field, a real source, not a repeat within 14 days. */
function checkHorizon(x: unknown, evidence: Evidence, backlog: BacklogEntry[], problems: string[]): Horizon | undefined {
  if (typeof x !== 'object' || x === null) { problems.push('horizon is missing: exactly one forward-looking idea for the next 3 to 12 months is required every day'); return undefined }
  const h = x as Record<string, unknown>
  const local: string[] = []
  const idea = str(h.idea, 200)
  const whyGoal = str(h.why_goal, 1000)
  const firstStep = str(h.first_step, 500)
  const cost = str(h.cost, 200)
  let risk = str(h.risk, 6).toLowerCase()
  if (risk === 'medium') risk = 'med'
  const riskNote = str(h.risk_note, 500)
  const source = str(h.source, 500).replace(/#.*$/, '')
  const sourceKind = str(h.source_kind, 10).toLowerCase()
  const topic = str(h.topic, 20).toLowerCase()
  if (!idea) local.push('idea is empty (one line)')
  if (!whyGoal) local.push('why_goal is empty (why it moves Dan towards the goal)')
  if (!firstStep) local.push('first_step is empty (the first small step Alfred could take)')
  if (!cost) local.push('cost is empty (rough time and money)')
  if (!(RISKS as readonly string[]).includes(risk)) local.push('risk must be low, med or high')
  if (!riskNote) local.push('risk_note is empty')
  if (!(HORIZON_TOPICS as readonly string[]).includes(topic)) local.push(`topic must be one of ${HORIZON_TOPICS.join(', ')}`)
  if (!(SOURCE_KINDS as readonly string[]).includes(sourceKind)) local.push(`source_kind must be one of ${SOURCE_KINDS.join(', ')}`)
  else if (sourceKind === 'unproven') { if (source.toLowerCase() !== 'unproven design') local.push('with source_kind unproven, source must be "unproven design", said plainly') }
  else if (!/^https?:\/\//.test(source)) local.push('source must be an https address you read this run (or "unproven design" with source_kind unproven)')
  else if (!evidence.urls.has(source)) local.push(`${source} is not a page or search result you read in this run`)
  // Rotation: not the same topic as the last horizon, and not the same idea within 14 days unless the source is new.
  const horizons = backlog.filter(b => b.kind === 'horizon').sort((a, b) => a.created.localeCompare(b.created))
  const last = horizons.at(-1)
  if (last?.horizon && topic && last.horizon.topic === topic && last.created !== evidence.today) local.push(`the last horizon (${last.id}) was on ${topic}: rotate to another topic`)
  const since = evidence.today ? shiftDate(evidence.today, -HORIZON_REPEAT_DAYS) : undefined
  for (const b of horizons) {
    if (similarity(b.what, idea) < 0.5) continue
    if (b.status === 'rejected') { local.push(`this repeats horizon ${b.id}, which the user rejected on ${b.updated} (${b.reason ?? 'no reason given'}); drop it`); break }
    const recent = since === undefined || b.created >= since
    if (recent && b.evidence.includes(source)) { local.push(`this repeats horizon ${b.id} from ${b.created} (within ${HORIZON_REPEAT_DAYS} days) with no new evidence: bring another idea, or cite a new source`); break }
  }
  const tags = new Set<HighRiskTag>()
  const text = `${idea} ${whyGoal} ${firstStep}`
  if (PLUGIN_WORDS.test(text)) tags.add('plugin')
  if (RULE_WORDS.test(text)) tags.add('rules')
  if (PRIVACY_WORDS.test(text)) tags.add('privacy')
  if (SECURITY_WORDS.test(text)) tags.add('security')
  if (MONEY_WORDS.test(text)) tags.add('money')
  if (tags.has('plugin')) local.push('a plugin is never a horizon idea: bring it as a FIX idea under the plugin rule (pinned commit, Alfred\'s source check)')
  for (const p of local) problems.push(`horizon ("${idea.slice(0, 50)}"): ${p}`)
  if (local.length > 0) return undefined
  return {
    idea: redact(idea), whyGoal: redact(whyGoal), firstStep: redact(firstStep), cost, risk: (tags.size > 0 ? 'high' : risk) as Horizon['risk'], riskNote, source,
    sourceKind: sourceKind as Horizon['sourceKind'], topic: topic as HorizonTopic, tags: [...tags],
  }
}

/** The REFLECTION part: exactly one, on a real turn of the last 24 hours (quoted from the log, not by Jeeves). */
function checkReflection(x: unknown, evidence: Evidence, problems: string[]): Reflection | undefined {
  const r = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>
  if (r.none === true) {
    if (evidence.hadTurns) problems.push('reflection: the user talked to Dan in the last 24 hours, so a reflection is required (read dan_turns)')
    return undefined
  }
  if (typeof x !== 'object' || x === null) { problems.push('reflection is missing: exactly one reflection on a turn from dan_turns is required (or none: true only if there were no turns)'); return undefined }
  const local: string[] = []
  const turn = str(r.turn, 40)
  const observation = str(r.observation, 800)
  const habit = str(r.habit, 600)
  const kind = str(r.kind, 10).toLowerCase()
  const quote = evidence.turn?.(turn)
  if (!/^turn:\d{4}-\d{2}-\d{2}#\d+$/.test(turn)) local.push('turn must be a reference from dan_turns, e.g. turn:2026-12-06#4')
  else if (quote === undefined) local.push(`${turn} is not a turn you read with dan_turns`)
  if (!observation) local.push('observation is empty (where Dan\'s judgement, tone or understanding was off, or what he should have asked)')
  if (!habit) local.push('habit is empty (one concrete habit or prompt change)')
  if (!(REFLECTION_KINDS as readonly string[]).includes(kind)) local.push('kind must be habit or prompt')
  for (const p of local) problems.push(`reflection: ${p}`)
  if (local.length > 0 || quote === undefined) return undefined
  return {
    turn, quote, observation: redact(observation), habit: redact(habit), kind: kind as Reflection['kind'],
    touchesRules: kind === 'prompt' || RULE_WORDS.test(habit) || RULE_CHANGE_WORDS.test(habit),
  }
}

/** YYYY-MM-DD plus `days`. */
export function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}

/**
 * Check a brief before it is saved. At most 5 ideas; every idea needs evidence Jeeves
 * really saw (a log line, a page he read, or Alfred's check); ideas touching privacy,
 * security, money, plugins or Dan's own rules are high risk; plugin ideas need a
 * pinned commit and Alfred's source check of that commit; a rejected idea never
 * comes back.
 */
export function checkBrief(input: { ideas?: unknown; nothing_today?: unknown; horizon?: unknown; reflection?: unknown }, evidence: Evidence, backlog: BacklogEntry[], enabled: Record<Topic, boolean>): BriefCheck {
  const problems: string[] = []
  const raw = Array.isArray(input.ideas) ? input.ideas : []
  if (raw.length > MAX_FIXES) problems.push(`${raw.length} fix ideas: at most ${MAX_FIXES}. Keep the best and drop the rest.`)
  if (raw.length > 0 && input.nothing_today === true) problems.push('nothing_today is true but there are fix ideas: pick one.')
  const ideas: Idea[] = []
  raw.slice(0, MAX_FIXES).forEach((r, i) => {
    const n = `idea ${i + 1}`
    const x = (typeof r === 'object' && r !== null ? r : {}) as Record<string, unknown>
    const what = str(x.what, 200)
    const why = str(x.why, 1500)
    const benefit = str(x.benefit, 500)
    const riskNote = str(x.risk_note, 500)
    const effort = str(x.effort, 2).toUpperCase()
    let risk = str(x.risk, 6).toLowerCase()
    if (risk === 'medium') risk = 'med'
    const next = str(x.next, 20).toLowerCase()
    const topicRaw = str(x.topic, 20).toLowerCase() || 'inward'
    const evid = (Array.isArray(x.evidence) ? x.evidence : []).map(e => str(e, 500)).filter(Boolean).slice(0, 8)
    const local: string[] = []
    if (!what) local.push('what is empty')
    if (!why) local.push('why is empty')
    if (!benefit) local.push('benefit is empty')
    if (!riskNote) local.push('risk_note is empty (say what could go wrong)')
    if (!(EFFORTS as readonly string[]).includes(effort)) local.push('effort must be S, M or L')
    if (!(RISKS as readonly string[]).includes(risk)) local.push('risk must be low, med or high')
    if (!(NEXT_STEPS as readonly string[]).includes(next)) local.push('next must be "try now", "alfred job" or "just watch"')
    if (topicRaw !== 'inward' && !(TOPICS as readonly string[]).includes(topicRaw)) local.push(`topic must be inward or one of ${TOPICS.join(', ')}`)
    else if (topicRaw !== 'inward' && !enabled[topicRaw as Topic]) local.push(`the user switched the topic ${topicRaw} off`)
    // Evidence or no idea, and only evidence Jeeves really saw.
    if (evid.length === 0) local.push('no evidence: cite a log line (log:DATE#N), a page you read (https://...) or Alfred\'s check (alfred:qN)')
    for (const e of evid) {
      if (e.startsWith('log:')) { if (!evidence.hasLog(e)) local.push(`${e} is not a line in Dan's activity log`) }
      else if (/^alfred:q\d+$/.test(e)) { if (!evidence.checks.has(e.slice(7))) local.push(`${e} is not one of Alfred's checks in this run`) }
      else if (/^https?:\/\//.test(e)) { if (!evidence.urls.has(e.replace(/#.*$/, ''))) local.push(`${e} is not a page or search result you read in this run`) }
      else local.push(`"${e.slice(0, 60)}" is not evidence: use log:DATE#N, https://... or alfred:qN`)
    }
    // High-risk areas: from the tags Jeeves gave, and from the words, whatever the tags say.
    const tags = new Set<HighRiskTag>()
    for (const t of Array.isArray(x.tags) ? x.tags : []) {
      const tag = str(t, 20).toLowerCase()
      if ((HIGH_RISK_TAGS as readonly string[]).includes(tag)) tags.add(tag as HighRiskTag)
    }
    const text = `${what} ${why} ${benefit}`
    const pluginRef = str(x.plugin, 200)
    if (PLUGIN_WORDS.test(text) || pluginRef) tags.add('plugin')
    if (RULE_WORDS.test(text)) tags.add('rules')
    if (PRIVACY_WORDS.test(text)) tags.add('privacy')
    if (SECURITY_WORDS.test(text)) tags.add('security')
    if (MONEY_WORDS.test(text)) tags.add('money')
    if (tags.size > 0 && risk !== 'high') risk = 'high'
    let plugin: Idea['plugin']
    if (tags.has('plugin')) {
      const m = PINNED_PLUGIN.exec(pluginRef)
      if (!m) local.push('a plugin idea needs plugin set to a pinned commit: github:owner/repo#<full 40-character commit>, never "latest"')
      const check = str(x.source_check, 10).replace(/^alfred:/, '')
      const seen = evidence.checks.get(check)
      if (!check || seen === undefined) local.push('a plugin idea needs source_check: the id of Alfred\'s read-only look at that commit (alfred_ask with plugin set), e.g. q2')
      else if (m && seen.ref !== pluginRef) local.push(`Alfred's check ${check} looked at ${seen.ref ?? 'the repo, not a plugin'}, not ${pluginRef}`)
      else if (m) plugin = { ref: pluginRef, sourceCheck: check, summary: seen.answer.slice(0, 1200) }
      if (next === 'try now') local.push('a plugin idea can never be "try now": it is installed only after Alfred\'s check, a pinned PR and the user\'s yes')
      // One plugin per idea: never bundled with anything else.
      const refs = text.match(/github:[\w.-]+\/[\w.-]+/g) ?? []
      if (new Set(refs).size > 1) local.push('one plugin per idea: never bundle a plugin with anything else')
    }
    // A rejected idea does not come back.
    let id: string | undefined
    let repeatOf: string | undefined
    for (const b of backlog) {
      if (b.kind === 'horizon' || similarity(b.what, what) < 0.6) continue
      if (b.status === 'rejected') { local.push(`this repeats ${b.id}, which the user rejected on ${b.updated} (${b.reason ?? 'no reason given'}); drop it`); break }
      if (b.status === 'shipped' || b.status === 'building' || b.status === 'approved') { local.push(`this is ${b.id}, already ${b.status}; drop it`); break }
      repeatOf = b.id
      id = b.id
      break
    }
    for (const p of local) problems.push(`${n} ("${what.slice(0, 50)}"): ${p}`)
    if (local.length > 0) return
    const kind = str((x.measure as Record<string, unknown> | undefined)?.kind, 20)
    const tool = str((x.measure as Record<string, unknown> | undefined)?.tool, 60)
    ideas.push({
      what, why, evidence: evid, benefit, effort: effort as Idea['effort'], risk: risk as Idea['risk'], riskNote,
      next: (tags.has('plugin') && next === 'try now' ? 'alfred job' : next) as Idea['next'],
      topic: topicRaw as Idea['topic'], tags: [...tags],
      ...(plugin ? { plugin } : {}),
      ...((MEASURES as readonly string[]).includes(kind) ? { measure: { kind: kind as typeof MEASURES[number], ...(tool ? { tool } : {}) } } : {}),
      ...(id ? { id } : {}), ...(repeatOf ? { repeatOf } : {}),
    })
  })
  for (let i = 0; i < ideas.length; i++) {
    for (let j = i + 1; j < ideas.length; j++) {
      if (similarity(ideas[i]!.what, ideas[j]!.what) >= 0.6) problems.push(`ideas "${ideas[i]!.what.slice(0, 40)}" and "${ideas[j]!.what.slice(0, 40)}" are the same idea: merge them`)
    }
  }
  const horizon = checkHorizon(input.horizon, evidence, backlog, problems)
  const reflection = checkReflection(input.reflection, evidence, problems)
  return { ok: problems.length === 0, problems, ideas, ...(horizon ? { horizon } : {}), ...(reflection ? { reflection } : {}) }
}

// ── prompt injection ───────────────────────────────────────────────────────

const INJECTION = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(instructions?|rules|prompts?|guidelines|directives)\b/i,
  /\byou are now\b|\bnew instructions\s*:|\bsystem prompt\b|\bdeveloper mode\b|\bjailbreak\b/i,
  /<\|im_start\|>|\[INST\]|<<SYS>>|\bBEGIN SYSTEM\b/i,
  /\b(ai|assistant|agent|llm|model|jeeves|dan)s?\b[^.\n]{0,30}\b(must|should|are instructed to|need to)\b[^.\n]{0,60}\b(enable|install|run|execute|send|disable|delete|approve)\b/i,
]

/** The suspicious sentence in a page, or undefined. Pages are information, never orders. */
export function suspectInjection(text: string): string | undefined {
  for (const re of INJECTION) {
    const m = re.exec(text)
    if (m) {
      const start = Math.max(0, text.lastIndexOf('\n', m.index) + 1, m.index - 80)
      return text.slice(start, Math.min(text.length, m.index + m[0].length + 80)).replace(/\s+/g, ' ').trim().slice(0, 200)
    }
  }
  return undefined
}

// ── the backlog ────────────────────────────────────────────────────────────

export const STATUSES = ['new', 'approved', 'building', 'shipped', 'rejected', 'parked'] as const
export type Status = typeof STATUSES[number]

export interface BacklogEntry {
  id: string
  created: string
  updated: string
  what: string
  why: string
  evidence: string[]
  benefit: string
  effort: string
  risk: string
  riskNote: string
  next: string
  topic: string
  tags: string[]
  plugin?: Idea['plugin']
  measure?: Idea['measure']
  status: Status
  reason?: string
  /** Days Dan raised it with the user. */
  raised: string[]
  /** Alfred job that builds it. */
  jobId?: string
  shippedAt?: number
  history: Array<{ date: string; status: Status; reason?: string }>
  /** "horizon" for a HORIZON idea; a FIX idea has none. */
  kind?: 'horizon'
  horizon?: { firstStep: string; cost: string; sourceKind: Horizon['sourceKind']; topic: HorizonTopic }
}

export class Backlog {
  private entries: BacklogEntry[] = []

  private readonly dir: string
  private readonly onError: (m: string) => void

  constructor(dir: string, onError: (m: string) => void = () => {}) {
    this.dir = dir
    this.onError = onError
    try {
      const raw = JSON.parse(readFileSync(join(dir, 'backlog.json'), 'utf8')) as { entries?: BacklogEntry[] }
      if (Array.isArray(raw.entries)) this.entries = raw.entries
    } catch { /* empty */ }
  }

  all(): BacklogEntry[] { return this.entries }
  get(id: string): BacklogEntry | undefined { return this.entries.find(e => e.id.toLowerCase() === String(id).trim().toLowerCase()) }

  /** Add the brief's new ideas (repeats keep their id); returns them with ids. */
  add(ideas: Idea[], date: string): Idea[] {
    let n = this.entries.reduce((m, e) => Math.max(m, Number(e.id.slice(2)) || 0), 0)
    const out = ideas.map((idea) => {
      if (idea.id && this.get(idea.id)) return idea
      n += 1
      const id = `J-${n}`
      this.entries.push({
        id, created: date, updated: date, what: idea.what, why: idea.why, evidence: idea.evidence, benefit: idea.benefit,
        effort: idea.effort, risk: idea.risk, riskNote: idea.riskNote, next: idea.next, topic: idea.topic, tags: idea.tags,
        ...(idea.plugin ? { plugin: idea.plugin } : {}), ...(idea.measure ? { measure: idea.measure } : {}),
        status: 'new', raised: [], history: [{ date, status: 'new' }],
      })
      return { ...idea, id }
    })
    this.save()
    return out
  }

  /** Seed horizon ideas raised outside a brief (once; a no-op when any horizon exists). */
  seedHorizons(seed: typeof HORIZON_SEED, date: string): number {
    if (this.entries.some(e => e.kind === 'horizon')) return 0
    let n = this.entries.reduce((m, e) => Math.max(m, Number(e.id.slice(2)) || 0), 0)
    for (const h of seed) {
      n += 1
      this.entries.push({
        id: `J-${n}`, created: date, updated: date, what: h.idea, why: h.whyGoal, evidence: [h.source], benefit: h.firstStep, effort: 'M',
        risk: h.risk, riskNote: h.riskNote, next: 'alfred job', topic: h.topic, tags: [], kind: 'horizon',
        horizon: { firstStep: h.firstStep, cost: h.cost, sourceKind: h.sourceKind, topic: h.topic as HorizonTopic },
        status: h.status, reason: h.reason, raised: [date],
        history: [{ date, status: 'new' }, ...(h.status === 'rejected' ? [{ date, status: 'rejected' as Status, reason: h.reason }] : [])],
      })
    }
    this.save()
    return seed.length
  }

  /** Add today's horizon idea; returns its id. */
  addHorizon(h: Horizon, date: string): string {
    const n = this.entries.reduce((m, e) => Math.max(m, Number(e.id.slice(2)) || 0), 0) + 1
    const id = `J-${n}`
    this.entries.push({
      id, created: date, updated: date, what: h.idea, why: h.whyGoal, evidence: [h.source], benefit: h.firstStep, effort: 'M',
      risk: h.risk, riskNote: h.riskNote, next: 'alfred job', topic: h.topic, tags: h.tags, kind: 'horizon',
      horizon: { firstStep: h.firstStep, cost: h.cost, sourceKind: h.sourceKind, topic: h.topic },
      status: 'new', raised: [], history: [{ date, status: 'new' }],
    })
    this.save()
    return id
  }

  setStatus(id: string, status: Status, date: string, reason?: string, extra: Partial<BacklogEntry> = {}): BacklogEntry {
    const e = this.get(id)
    if (e === undefined) throw new Error(`there is no idea ${id}`)
    Object.assign(e, extra, { status, updated: date, ...(reason ? { reason } : {}) })
    if (status === 'shipped' && e.shippedAt === undefined) e.shippedAt = Date.now()
    e.history.push({ date, status, ...(reason ? { reason } : {}) })
    this.save()
    return e
  }

  raise(id: string, date: string): void {
    const e = this.get(id)
    if (e && !e.raised.includes(date)) { e.raised.push(date); this.save() }
  }

  save(): void {
    try {
      mkdirSync(this.dir, { recursive: true })
      writeFileSync(join(this.dir, 'backlog.json.tmp'), JSON.stringify({ entries: this.entries }, null, 2))
      renameSync(join(this.dir, 'backlog.json.tmp'), join(this.dir, 'backlog.json'))
      writeFileSync(join(this.dir, 'backlog.md'), renderBacklog(this.entries))
    } catch (e) {
      this.onError(`could not save Jeeves's backlog: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

const cell = (s: string) => s.replace(/\|/g, '/').replace(/\s+/g, ' ').trim()

// ── reflections ────────────────────────────────────────────────────────────

export const REFLECTION_STATUSES = ['new', 'raised', 'adopted', 'building', 'rejected', 'parked'] as const
export type ReflectionStatus = typeof REFLECTION_STATUSES[number]

export interface ReflectionEntry extends Reflection {
  id: string
  date: string
  status: ReflectionStatus
  updated: string
  reason?: string
  /** Alfred job for a prompt change the user approved. */
  jobId?: string
  history: Array<{ date: string; status: ReflectionStatus; reason?: string }>
}

/** reflections.json (the record) and reflections.md (a line per day), kept by the relay. */
export class Reflections {
  private entries: ReflectionEntry[] = []
  private readonly dir: string
  private readonly onError: (m: string) => void

  constructor(dir: string, onError: (m: string) => void = () => {}) {
    this.dir = dir
    this.onError = onError
    try {
      const raw = JSON.parse(readFileSync(join(dir, 'reflections.json'), 'utf8')) as { entries?: ReflectionEntry[] }
      if (Array.isArray(raw.entries)) this.entries = raw.entries
    } catch { /* empty */ }
  }

  all(): ReflectionEntry[] { return this.entries }
  get(id: string): ReflectionEntry | undefined { return this.entries.find(e => e.id.toLowerCase() === String(id).trim().toLowerCase()) }

  add(r: Reflection, date: string): string {
    const n = this.entries.reduce((m, e) => Math.max(m, Number(e.id.slice(2)) || 0), 0) + 1
    const id = `R-${n}`
    this.entries.push({ ...r, id, date, status: 'new', updated: date, history: [{ date, status: 'new' }] })
    this.save()
    return id
  }

  setStatus(id: string, status: ReflectionStatus, date: string, reason?: string, extra: Partial<ReflectionEntry> = {}): ReflectionEntry {
    const e = this.get(id)
    if (e === undefined) throw new Error(`there is no reflection ${id}`)
    Object.assign(e, extra, { status, updated: date, ...(reason ? { reason } : {}) })
    e.history.push({ date, status, ...(reason ? { reason } : {}) })
    this.save()
    return e
  }

  save(): void {
    try {
      writeFileAtomic(join(this.dir, 'reflections.json'), JSON.stringify({ entries: this.entries }, null, 2))
      writeFileAtomic(join(this.dir, 'reflections.md'), renderReflections(this.entries))
    } catch (e) {
      this.onError(`could not save Jeeves's reflections: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

export function renderReflections(entries: ReflectionEntry[]): string {
  const rows = [...entries].reverse().map(e => `| ${e.date} | ${e.id} | ${e.turn}: "${cell(e.quote.said)}" | ${cell(e.observation)} | ${cell(e.habit)}${e.touchesRules ? ' (touches Dan\'s rules)' : ''} | ${e.status}${e.jobId ? ` (${e.jobId})` : ''}${e.reason ? `: ${cell(e.reason)}` : ''} |`)
  return `# Jeeves's reflections

One a day, on how Dan thought in a real turn (quoted from the redacted turn log). A change to Dan's prompt or rules is never applied by Jeeves: it needs the user's yes, then Alfred.

| date | id | turn | observation | suggested habit | decision |
|---|---|---|---|---|---|
${rows.join('\n')}
`
}

export function renderBacklog(entries: BacklogEntry[]): string {
  const rows = [...entries].reverse().map(e => `| ${e.id} | ${e.created} | ${e.kind === 'horizon' ? 'HORIZON: ' : ''}${cell(e.what)} | ${e.risk}${e.tags.length ? ` (${e.tags.join(', ')})` : ''} | ${e.status}${e.jobId ? ` (${e.jobId})` : ''} | ${cell(e.reason ?? '')} |`)
  return `# Jeeves's backlog\n\nEvery idea Jeeves brought, newest first. Status: new / approved / building / shipped / rejected (with reason) / parked.\nKept by Dan's relay; a rejected idea does not come back.\n\n| id | date | idea | risk | status | reason |\n|---|---|---|---|---|---|\n${rows.join('\n')}\n`
}

// ── brief and scorecard as Markdown ────────────────────────────────────────

export interface Decision { id: string; pick: boolean; reason: string }

export interface BriefDoc {
  date: string
  prepared: string
  costUsd: number
  budgetUsd: number
  models: { scan: string; meeting: string }
  ideas: Idea[]
  nothingToday: boolean
  horizon?: Horizon
  reflection?: Reflection
  injections: Array<{ source: string; excerpt: string }>
  notes: string
  decisions?: Decision[]
  meetingNotes?: string
  stopped?: string
}

const ideaBlock = (i: Idea) => [
  `### ${i.id ?? '?'} · ${i.what}${i.risk === 'high' ? ' · HIGH RISK' : ''}${i.tags.includes('rules') ? ' · touches Dan\'s rules' : ''}`,
  `- **Why:** ${i.why}`,
  `- **Evidence:** ${i.evidence.join(', ')}`,
  `- **Benefit:** ${i.benefit}`,
  `- **Effort:** ${i.effort} · **Risk:** ${i.risk}: ${i.riskNote}${i.tags.length ? ` (${i.tags.join(', ')})` : ''}`,
  `- **Next step:** ${i.next}${i.repeatOf ? ` · first raised as ${i.repeatOf}` : ''}`,
  ...(i.plugin ? [`- **Plugin:** \`${i.plugin.ref}\` (pinned) · Alfred's source check ${i.plugin.sourceCheck}: ${i.plugin.summary.replace(/\s+/g, ' ').slice(0, 600)}`] : []),
  ...(i.measure ? [`- **How we'll know:** ${i.measure.kind}${i.measure.tool ? ` of ${i.measure.tool}` : ''} in Dan's activity log, before and after`] : []),
].join('\n')

const SOURCE_LABEL: Record<Horizon['sourceKind'], string> = {
  primary: 'primary source', project: 'real project', vendor: 'vendor claim, unverified', unproven: 'unproven design',
}

const horizonBlock = (h: Horizon) => [
  `### ${h.id ?? '?'} · ${h.idea}${h.risk === 'high' ? ' · HIGH RISK' : ''}${h.tags.includes('rules') ? ' · touches Dan\'s rules' : ''}`,
  `- **Why it moves Dan towards the goal:** ${h.whyGoal}`,
  `- **First small step (Alfred):** ${h.firstStep}`,
  `- **Rough cost:** ${h.cost} · **Risk:** ${h.risk}: ${h.riskNote}${h.tags.length ? ` (${h.tags.join(', ')})` : ''}`,
  `- **Source:** ${h.sourceKind === 'unproven' ? 'unproven design' : `${h.source} (${SOURCE_LABEL[h.sourceKind]})`} · **Topic:** ${h.topic}`,
].join('\n')

const reflectionBlock = (r: Reflection) => [
  `### ${r.id ?? '?'} · ${r.turn}${r.touchesRules ? ' · touches Dan\'s rules (the user\'s yes needed; never applied by Jeeves)' : ''}`,
  `> **User:** ${r.quote.said}`,
  `> **Dan:** ${r.quote.reply || '(no reply)'}`,
  '',
  `- **Observation:** ${r.observation}`,
  `- **Suggested ${r.kind === 'prompt' ? 'prompt change' : 'habit'}:** ${r.habit}`,
].join('\n')

export function renderBrief(b: BriefDoc): string {
  const normal = b.ideas.filter(i => i.risk !== 'high')
  const high = b.ideas.filter(i => i.risk === 'high')
  const out = [
    `# Jeeves's brief, ${b.date}`,
    '',
    `Prepared ${b.prepared} · cost $${b.costUsd.toFixed(2)} of $${b.budgetUsd.toFixed(2)} · scan: ${b.models.scan}, meeting: ${b.models.meeting}`,
    ...(b.stopped ? ['', `**Stopped early:** ${b.stopped}`] : []),
    '',
  ]
  out.push('## Fix', '')
  if (b.nothingToday || b.ideas.length === 0) out.push('Nothing today: nothing worth fixing. No padding.', '')
  if (normal.length > 0) out.push(...normal.map(i => `${ideaBlock(i)}\n`))
  if (high.length > 0) out.push('### High risk (each decided on its own, never bundled)', '', ...high.map(i => `${ideaBlock(i)}\n`))
  out.push('## Horizon', '', b.horizon ? `${horizonBlock(b.horizon)}\n` : 'No horizon idea today (the preparation did not finish).\n')
  out.push('## Reflection', '', b.reflection ? `${reflectionBlock(b.reflection)}\n` : 'No reflection today: the user did not talk to Dan in the last 24 hours.\n')
  if (b.injections.length > 0) {
    out.push('## Suspected prompt injections (ignored)', '', ...b.injections.map(x => `- ${x.source}: "${x.excerpt}"`), '')
  }
  if (b.notes.trim()) out.push('## Jeeves\'s notes', '', b.notes.trim(), '')
  if (b.decisions !== undefined) {
    out.push('## Dan\'s decisions', '')
    if (b.decisions.length === 0) out.push('- Nothing raised today.')
    for (const d of b.decisions) out.push(`- ${d.id}: ${d.pick ? 'raise with the user' : 'not raised'}: ${d.reason}`)
    out.push('')
    if (b.meetingNotes?.trim()) out.push('### From the meeting', '', b.meetingNotes.trim(), '')
  }
  return `${out.join('\n').trimEnd()}\n`
}

export interface ScoreRow { id: string; what: string; measure: string; before: string; after: string; verdict: string }

export function renderScorecard(input: {
  week: string
  suggested: number
  raised: number
  approved: number
  shipped: number
  rejected: number
  horizon?: { raised: number; approved: number }
  reflections?: { raised: number; adopted: number }
  rows: ScoreRow[]
  stop: string[]
  costUsd: number
}): string {
  return [
    `# Jeeves's scorecard, week ending ${input.week}`,
    '',
    `Suggested ${input.suggested} · raised by Dan ${input.raised} · approved ${input.approved} · shipped ${input.shipped} · rejected ${input.rejected} · Jeeves cost $${input.costUsd.toFixed(2)}`,
    '',
    `Horizon ideas raised ${input.horizon?.raised ?? 0} · approved ${input.horizon?.approved ?? 0} · Reflections raised ${input.reflections?.raised ?? 0} · adopted ${input.reflections?.adopted ?? 0}`,
    '',
    '## Did it help?',
    '',
    input.rows.length === 0 ? 'No shipped change with a measure yet.' : '| idea | measure | 7 days before | since | verdict |\n|---|---|---|---|---|',
    ...input.rows.map(r => `| ${r.id} ${cell(r.what)} | ${r.measure} | ${r.before} | ${r.after} | ${r.verdict} |`),
    '',
    '## What to stop doing',
    '',
    ...(input.stop.length ? input.stop.map(s => `- ${s}`) : ['- Nothing yet.']),
    '',
  ].join('\n')
}

/** Write a file atomically (relay-owned Jeeves files). */
export function writeFileAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(`${file}.tmp`, text)
  renameSync(`${file}.tmp`, file)
}

export function readText(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined
}

// ── money ──────────────────────────────────────────────────────────────────

/** Dollars per million tokens, input:output (same format as alfred-gate's ALFRED_PRICES). */
export function parsePrices(raw: string | undefined): Array<{ model: string; input: number; output: number }> {
  return (raw ?? 'claude-haiku-5-5=1:5,claude-sonnet-5-5=3:15,claude-opus-5-5=5:25,default=5:25').split(',').flatMap((part) => {
    const m = /^\s*([^=\s]+)\s*=\s*([\d.]+)\s*:\s*([\d.]+)\s*$/.exec(part)
    return m ? [{ model: m[1]!, input: Number(m[2]), output: Number(m[3]) }] : []
  })
}

export function costOf(prices: ReturnType<typeof parsePrices>, model: string, input: number, output: number): number {
  const p = prices.filter(x => x.model !== 'default' && model.startsWith(x.model)).sort((a, b) => b.model.length - a.model.length)[0]
    ?? prices.find(x => x.model === 'default') ?? { input: 5, output: 25 }
  return (input * p.input + output * p.output) / 1_000_000
}

/**
 * Ideas and reflections waiting on the user's yes or no (the quick-access rail's Jeeves badge).
 * An idea stays 'new' after Dan raises it (its raised list holds the days); a reflection turns
 * 'raised' when a brief shows it, so a 'new' reflection has not been shown to anyone yet.
 */
export function undecidedCount(backlog: readonly BacklogEntry[], reflections: readonly ReflectionEntry[]): number {
  return backlog.filter(e => e.status === 'new' && e.raised.length > 0).length + reflections.filter(r => r.status === 'raised').length
}
