/**
 * Date relation tags (Claude Council CC-2026-W50-8, arXiv 2611.17806): every dated field that
 * Dan's todo, reminder, mission_status and recall tools return carries its relation to now,
 * worked out here rather than left to the model:
 *
 *   [Sat 2026-12-06 · 7 days ago · passed · outcome not recorded]
 *   [Sun 2026-12-14 09:00 · tomorrow · in 19 h · upcoming]
 *
 * The paper measured Dan's model family (DeepSeek Flash): it read the clock right and still
 * framed passed events as upcoming in over 84% of replies. Given the relation, that went to 0,
 * but 54% of replies then assumed the event had happened. So a passed item always says what is
 * known about how it went: "outcome not recorded" unless the store says otherwise (done).
 *
 * JARVIS_DATE_TAGS=0 turns the tags off (the tools then answer as before 13 Dec 2026).
 */
import { localDate, localParts, validTimeZone, zonedTime } from './scheduler.ts'

/** What a passed item says about its outcome when nothing is recorded. The model must not guess. */
export const NO_OUTCOME = 'outcome not recorded'

/** Whether the tags are on (default on; JARVIS_DATE_TAGS=0, off, false or no turns them off). */
export function dateTagsOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|off|false|no)$/i.test(env.JARVIS_DATE_TAGS?.trim() ?? '')
}

const DAY_MS = 86_400_000
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

/** Whole days between two local dates (YYYY-MM-DD): b - a. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS)
}

function weekday(date: string): string {
  return WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()]!
}

function dayWord(days: number): string {
  if (days === 0) return 'today'
  if (days === 1) return 'tomorrow'
  if (days === -1) return 'yesterday'
  return days > 0 ? `in ${days} days` : `${-days} days ago`
}

function span(ms: number): string {
  const min = Math.round(Math.abs(ms) / 60_000)
  if (min < 1) return 'now'
  if (min < 60) return `${min} min`
  return `${Math.round(min / 60)} h`
}

export interface RelationOpts {
  /** Said of a passed item instead of "outcome not recorded" (e.g. "done 2026-12-07"). */
  outcome?: string
  /** Put before "outcome not recorded" on a passed item (e.g. "not marked done"). */
  passedNote?: string
}

/**
 * The tag for a local date (and optional HH:MM time) in `zone`, against `now`. A date with no
 * time counts as the whole day: passed only once the day is over.
 */
export function relationTag(date: string, time: string | undefined, now: number, zoneName: string, opts: RelationOpts = {}): string {
  const zone = validTimeZone(zoneName) ? zoneName : 'Asia/Kolkata'
  const today = localDate(zone, now)
  const days = daysBetween(today, date)
  const parts = [`${weekday(date)} ${date}${time === undefined ? '' : ` ${time}`}`]
  let passed: boolean
  if (time !== undefined) {
    const [y, m, d] = date.split('-').map(Number)
    const [hh, mm] = time.split(':').map(Number)
    const at = zonedTime(zone, y!, m!, d!, hh!, mm!)
    const diff = at - now
    passed = diff <= 0
    if (Math.abs(diff) < 48 * 3_600_000) {
      const s = span(diff)
      parts.push(dayWord(days), s === 'now' ? 'now' : passed ? `${s} ago` : `in ${s}`)
    } else {
      parts.push(dayWord(days))
    }
  } else {
    passed = days < 0
    parts.push(dayWord(days))
  }
  if (passed) {
    parts.push('passed', opts.outcome ?? (opts.passedNote === undefined ? NO_OUTCOME : `${opts.passedNote}, ${NO_OUTCOME}`))
  } else if (time === undefined && days === 0) {
    // "today" is already said; a whole-day item due today is neither passed nor ahead.
  } else {
    parts.push('upcoming')
  }
  // "today · today" reads badly: say it once.
  return `[${parts.filter((p, i) => !(i > 0 && p === parts[i - 1])).join(' · ')}]`
}

/** The tag for an instant (ms), at its local date and time in `zone`. */
export function instantTag(at: number, now: number, zone: string, opts: RelationOpts = {}): string {
  const z = validTimeZone(zone) ? zone : 'Asia/Kolkata'
  const p = localParts(z, at)
  return relationTag(localDate(z, at), `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`, now, z, opts)
}

/**
 * How long ago something was said or saved, for a memory: the words are as of then, so any plan
 * or date in them may be over. Never "passed" (a memory is not an event).
 */
export function saidTag(date: string, now: number, zone: string): string {
  const z = validTimeZone(zone) ? zone : 'Asia/Kolkata'
  const days = daysBetween(localDate(z, now), date)
  const ago = days >= 0 ? 'today' : dayWord(days)
  return `[said ${ago}; plans in it were as of then, outcome not recorded]`
}

const ISO_DATE = /\b(20\d\d-[01]\d-[0-3]\d)(?:[ T]([0-2]\d:[0-5]\d))?\b(?! ?\[)/g

/**
 * Every YYYY-MM-DD (and optional HH:MM) in free text, followed by its tag. A date inside
 * [brackets], or one already followed by a tag, is left alone, so tagging twice changes nothing.
 */
export function tagDatesInText(text: string, now: number, zone: string): string {
  return text.replace(ISO_DATE, (whole: string, date: string, time: string | undefined, offset: number) => {
    const before = text.slice(0, offset)
    if (before.lastIndexOf('[') > before.lastIndexOf(']')) return whole
    const t = Date.parse(`${date}T00:00:00Z`)
    if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== date) return whole
    return `${whole} ${relationTag(date, time, now, zone)}`
  })
}
