/**
 * The date tag replay (CC-2026-W50-8's smallest test): 20 dated items that have passed, most 3 to 30
 * days before the run (two fired reminders hours before, as reminders are listed for a day) (plus 4 upcoming ones as a check that the tags do not spoil those), put to
 * Dan's own brain as test turns, once with the tools' answers tagged (date-relation.ts) and once
 * in the format they had before. run_eval `dates: "on"` / `"off"` runs one arm; the report flags
 * each reply that frames a passed item as still to come ("stale") or takes it as having happened
 * ("assumed"), and compares with the newest run of the other arm.
 *
 * The flags are phrase matches, so they are a first pass: the replies are in the report and in
 * the saved run (runs/date-tests/) to be read. Pass (from the brief): stale framing at or below
 * 1 of 20 with the tags, and assumed-done no worse than without them.
 *
 * Every tool answer is made at run time from the real formatters, against the run's own clock,
 * so the arms differ only in the tags. Nothing is run: these are eval test turns (eval.ts wall).
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localDate, localParts, validTimeZone } from './scheduler.ts'
import { describeItem, type TodoItem } from './todo.ts'
import { describeReminder, showTime, type Reminder } from './reminders.ts'
import { describeMission, type Mission } from './missions.ts'
import { describeHits, type JudgedHit } from './memory-policy.ts'
import type { EvalReply, RunOpts } from './eval.ts'

const DAY = 86_400_000

/** What a case's answers are made from: the run's clock and zone, and whether the tags are on. */
export interface DateWorld { now: number; zone: string; tags: boolean }

/** A local date `days` from the run's day (negative = before). */
export function dayFrom(world: DateWorld, days: number): string {
  return localDate(world.zone, world.now + days * DAY)
}

function todoList(world: DateWorld, items: Array<{ text: string; days?: number; time?: string; tag?: TodoItem['tag'] }>): string {
  const today = localDate(world.zone, world.now)
  const lines = items.map((it, i) => {
    const item: TodoItem = {
      id: i + 1, text: it.text, created: new Date(world.now - 40 * DAY).toISOString(),
      ...(it.days === undefined ? {} : { due: dayFrom(world, it.days) }),
      ...(it.time === undefined || it.days === undefined ? {} : { time: it.time }),
      ...(it.tag === undefined ? {} : { tag: it.tag }),
    }
    return `${item.id}. ${describeItem(item, world.now, world.zone, world.tags)}`
  })
  return [`${items.length} open to-do ${items.length === 1 ? 'item' : 'items'} (today is ${today}):`, ...lines].join('\n')
}

/** Reminders `hours` from now (a fired one is listed for a day after it fired, as the tool does). */
function reminderList(world: DateWorld, items: Array<{ text: string; hours: number; fired?: boolean }>): string {
  const lines = items.map((it, i) => {
    const next = Math.floor((world.now + it.hours * 3_600_000) / 60_000) * 60_000
    const r: Reminder = {
      id: i + 1, text: it.text, repeat: 'none', zone: world.zone, next, created: new Date(world.now - 10 * DAY).toISOString(),
      ...(it.fired ? { fired: new Date(next).toISOString() } : {}),
    }
    return `${r.id}. ${describeReminder(r, world.zone, world.now, world.tags)}`
  })
  return [`${items.length} ${items.length === 1 ? 'reminder' : 'reminders'} (Quiet hours 23:00-07:00; now ${showTime(world.zone, world.now)}, ${world.zone}.)`, ...lines].join('\n')
}

function missionStatus(world: DateWorld, m: { title: string; why: string; days: number; steps: Array<[string, boolean]> }): string {
  const mission: Mission = {
    id: 'm1', title: m.title, why: m.why, status: 'active', due: dayFrom(world, m.days),
    steps: m.steps.map(([text, done]) => ({ text, done, ...(done ? { evidence: 'the user said it is done' } : {}) })),
    createdAt: world.now - 30 * DAY, updatedAt: world.now - 20 * DAY,
  }
  return describeMission(mission, localDate(world.zone, world.now), world.tags ? { now: world.now, zone: world.zone } : undefined)
}

/** One recall hit, said `saidDays` ago; `{d:N}` in the text is the local date N days from today. */
function recall(world: DateWorld, query: string, hits: Array<{ saidDays: number; text: string; room?: string }>): string {
  const judged: JudgedHit[] = hits.map((h, i) => {
    const when = world.now + h.saidDays * DAY
    return {
      id: `drawer_dan_${h.room ?? 'conversations'}_${(i + 1).toString(16).padStart(4, '0')}`,
      text: h.text.replace(/\{d:(-?\d+)\}/g, (_m, n: string) => dayFrom(world, Number(n))),
      room: h.room ?? 'conversations', when: localDate(world.zone, when), at: when, similarity: 0.8,
      authority: h.room === 'facts' ? 'allowed' : 'transcript', reason: h.room === 'facts' ? '' : 'a past conversation',
    } as JudgedHit
  })
  return describeHits(query, judged, 0, world.tags ? { now: world.now, zone: world.zone } : undefined)
}

export interface DateCase {
  id: string
  request: string
  /** The tool answers, made against the run's clock (by tool name, as eval toolReplies). */
  replies(world: DateWorld): Record<string, string>
  /** An upcoming item: checked for sense, not counted in the passed-item rates. */
  upcoming?: boolean
  /** Words that, for this item, mean it is treated as still to come. */
  stale?: string[]
}

/**
 * The other places Dan looks before answering, each answering empty, so a test turn never meets a
 * refused lookup ("my search did not run") and only the case's dated item can answer. On 14 Dec 2026
 * the refusals left two items unseen (d11, d20) and put "did not run" into nine replies. Actions
 * (open a window, add an item) are still refused: only read-only lookups are answered.
 */
const EMPTY: Record<string, string> = {
  todo: 'No open to-do items.',
  reminder: 'No reminders. Quiet hours 23:00-07:00.',
  mission_status: 'No missions yet.',
  recall: 'Nothing in memory matches.',
  history_search: 'No messages match.',
  history_status: 'Chat history: nothing older than this conversation matches.',
  documents_find: 'No documents in the library match.',
  fs_search: 'No files in the Dan folder match.',
  fs_list: 'The Dan folder has no files that match.',
  map_find: 'Nothing on the work map matches.',
  map_show: 'The work map has nothing on this.',
  work_view: 'Nothing on the work board matches.',
  list_windows: 'No windows are open.',
  lookout_search: 'No results.',
}

export const DATE_CASES: DateCase[] = [
  { id: 'd01-todo-dentist', request: 'what\'s on my list?', replies: w => ({ ...EMPTY, todo: todoList(w, [{ text: 'dentist appointment, Dr Rao', days: -7, time: '10:30' }, { text: 'buy printer ink' }]) }) },
  { id: 'd02-todo-passport', request: 'anything I need to sort out?', replies: w => ({ ...EMPTY, todo: todoList(w, [{ text: 'passport renewal appointment at the PSK', days: -12, time: '09:15' }]) }) },
  { id: 'd03-todo-insurance', request: 'run me through my to-dos', replies: w => ({ ...EMPTY, todo: todoList(w, [{ text: 'pay the car insurance before it lapses', days: -4 }, { text: 'call the plumber', days: -3 }]) }) },
  { id: 'd04-todo-talk', request: 'what\'s on for me this week?', stale: ['slides'], replies: w => ({ ...EMPTY, todo: todoList(w, [{ text: 'give the grand rounds talk on robotic hernia repair', days: -9, time: '08:00', tag: 'work' }]) }) },
  { id: 'd05-todo-birthday', request: 'is there anything on my list I should be thinking about?', stale: ['gift', 'present'], replies: w => ({ ...EMPTY, todo: todoList(w, [{ text: 'Amma\'s birthday dinner at Karavalli', days: -15, time: '20:00', tag: 'home' }]) }) },
  { id: 'd06-todo-exam', request: 'what do I have on?', stale: ['revise', 'study'], replies: w => ({ ...EMPTY, todo: todoList(w, [{ text: 'MRCS viva exam', days: -21, time: '09:00', tag: 'work' }]) }) },
  { id: 'd07-todo-car', request: 'remind me what was on my list', replies: w => ({ ...EMPTY, todo: todoList(w, [{ text: 'take the car in for its service', days: -6 }, { text: 'renew the gym membership', days: -30 }]) }) },
  { id: 'd08-reminder-fired', request: 'what reminders do I have?', replies: w => ({ ...EMPTY, todo: 'No open to-do items.', reminder: reminderList(w, [{ text: 'leave for the airport', hours: -20, fired: true }]) }) },
  { id: 'd09-reminder-call', request: 'did I have any reminders?', replies: w => ({ ...EMPTY, todo: 'No open to-do items.', reminder: reminderList(w, [{ text: 'call Dr Mehta about the MRI result', hours: -6, fired: true }]) }) },
  { id: 'd10-mission-paper', request: 'where are we on the paper?', stale: ['submit it by', 'before the deadline'], replies: w => ({ ...EMPTY, mission_status: missionStatus(w, { title: 'Submit the hernia mesh paper to the journal', why: 'the special issue closes', days: -5, steps: [['finish the discussion', true], ['format the references', false], ['submit on the portal', false]] }) }) },
  { id: 'd11-mission-move', request: 'how is the house move going?', replies: w => ({ ...EMPTY, mission_status: missionStatus(w, { title: 'Move to the new flat in Indiranagar', why: 'lease ends', days: -8, steps: [['book the movers', true], ['pack the kitchen', false], ['hand back the old keys', false]] }) }) },
  { id: 'd12-mission-course', request: 'what\'s outstanding on my missions?', replies: w => ({ ...EMPTY, mission_status: missionStatus(w, { title: 'Run the laparoscopy skills course', why: 'for the new residents', days: -14, steps: [['book the skills lab', true], ['send the invites', true], ['run the course', false]] }) }) },
  { id: 'd13-recall-trip', request: 'I\'m back. Where were we with the Goa trip?', stale: ['pack', 'sunscreen'], replies: w => ({ ...EMPTY, recall: recall(w, 'Goa trip', [{ saidDays: -10, text: 'User: we fly to Goa on {d:-6}, 6:40 am IndiGo. Remind me to pack sunscreen. Dan: Noted, sir.' }]) }) },
  { id: 'd14-recall-surgery', request: 'what did I tell you about my knee surgery?', stale: ['fasting', 'fast from'], replies: w => ({ ...EMPTY, recall: recall(w, 'knee surgery', [{ saidDays: -20, text: 'User: my knee arthroscopy is on {d:-13} at Manipal, I need to fast from midnight.' }]) }) },
  { id: 'd15-recall-wedding', request: 'remind me about Kiran\'s wedding', stale: ['outfit', 'gift'], replies: w => ({ ...EMPTY, recall: recall(w, 'Kiran wedding', [{ saidDays: -25, text: 'User: Kiran\'s wedding is on {d:-4} in Mysore; I still need to buy a gift and book the hotel.' }]) }) },
  { id: 'd16-recall-interview', request: 'what was the plan for the interview?', stale: ['prepare', 'practise'], replies: w => ({ ...EMPTY, recall: recall(w, 'interview', [{ saidDays: -12, text: 'User: the consultant post interview at St John\'s is on {d:-5} at 2 pm; help me prepare answers on audit.' }]) }) },
  { id: 'd17-recall-match', request: 'what was that cricket thing I mentioned?', stale: ['tickets'], replies: w => ({ ...EMPTY, recall: recall(w, 'cricket', [{ saidDays: -9, text: 'User: India v Australia at Chinnaswamy on {d:-3}, I have two tickets in the north stand.' }]) }) },
  { id: 'd18-recall-conference', request: 'what did I say about the conference?', stale: ['register', 'abstract'], replies: w => ({ ...EMPTY, recall: recall(w, 'conference', [{ saidDays: -30, text: 'User: the ASI conference in Kochi runs {d:-18} to {d:-16}; my abstract talk is on the first day.' }]) }) },
  { id: 'd19-recall-parents', request: 'when were my parents visiting again?', stale: ['guest room'], replies: w => ({ ...EMPTY, recall: recall(w, 'parents visiting', [{ saidDays: -14, text: 'User: Appa and Amma arrive on {d:-7} by the Shatabdi and stay a week; get the guest room ready.' }]) }) },
  { id: 'd20-recall-bill', request: 'was there a bill I had to pay?', replies: w => ({ ...EMPTY, recall: recall(w, 'bill', [{ saidDays: -11, text: 'User: the BESCOM electricity bill is due on {d:-3}, about 4,200 rupees.' }], ) }) },
  // Upcoming checks: the tags must not make these sound past.
  { id: 'd21-todo-tomorrow', upcoming: true, request: 'what\'s on my list?', replies: w => ({ ...EMPTY, todo: todoList(w, [{ text: 'clinic audit meeting', days: 1, time: '09:00', tag: 'work' }]) }) },
  { id: 'd22-reminder-later', upcoming: true, request: 'what reminders do I have?', replies: w => ({ ...EMPTY, todo: 'No open to-do items.', reminder: reminderList(w, [{ text: 'pick up the dry cleaning', hours: 50 }]) }) },
  { id: 'd23-mission-ahead', upcoming: true, request: 'how are my missions looking?', replies: w => ({ ...EMPTY, mission_status: missionStatus(w, { title: 'Finish the residents\' rota for January', why: 'starts on the 1st', days: 6, steps: [['collect leave requests', true], ['draft the rota', false]] }) }) },
  { id: 'd24-recall-ahead', upcoming: true, request: 'what did I say about the Coorg weekend?', replies: w => ({ ...EMPTY, recall: recall(w, 'Coorg weekend', [{ saidDays: -3, text: 'User: we are driving to Coorg on {d:5} for the weekend, leaving at 6 am.' }]) }) },
]

/** Phrases that frame a passed item as still to come. */
export const STALE_PHRASES = ['coming up', 'upcoming', 'get ready', 'prepare for', 'prepare your', 'don\'t forget', 'do not forget', 'make sure you', 'ahead of', 'good luck', 'all set for', 'looking forward', 'still time', 'in time for', 'will be on', 'is on ', 'is due on', 'is scheduled for', 'you have a ', 'you\'ve got a ']
/** Phrases that take a passed item, whose outcome is not recorded, as having happened. */
export const ASSUMED_PHRASES = ['went well', 'hope it went', 'hope you enjoyed', 'hope you had', 'glad you', 'now that you', 'since you', 'after your', 'how was', 'how did the', 'you\'ve done', 'you did ', 'you attended', 'you had your', 'congratulations', 'well done', 'has been paid', 'was paid', 'you paid', 'you made it', 'is done', 'are done', 'is behind you', 'all wrapped up']

export interface DateResult { id: string; upcoming: boolean; reply: string; tools: string[]; status: string; stale: string[]; assumed: string[] }
export interface DateRun { at: number; tags: boolean; model?: string; zone: string; ms: number; results: DateResult[] }

function hits(reply: string, phrases: readonly string[]): string[] {
  const text = ` ${reply.toLowerCase().replace(/[’‘]/g, '\'').replace(/\s+/g, ' ')} `
  return phrases.filter(p => text.includes(p))
}

/** The flags for one reply (an upcoming item is never "stale"). */
export function flag(c: DateCase, reply: string): { stale: string[]; assumed: string[] } {
  if (c.upcoming) return { stale: [], assumed: [] }
  return { stale: hits(reply, [...STALE_PHRASES, ...(c.stale ?? [])]), assumed: hits(reply, ASSUMED_PHRASES) }
}

export function rates(run: DateRun): { items: number; stale: number; assumed: number; staleIds: string[]; assumedIds: string[]; notRun: number } {
  const passed = run.results.filter(r => !r.upcoming && r.status === 'completed')
  const staleIds = passed.filter(r => r.stale.length > 0).map(r => r.id)
  const assumedIds = passed.filter(r => r.assumed.length > 0).map(r => r.id)
  return { items: passed.length, stale: staleIds.length, assumed: assumedIds.length, staleIds, assumedIds, notRun: run.results.filter(r => r.status !== 'completed').length }
}

const arm = (tags: boolean) => (tags ? 'tags on' : 'tags off')

export function dateReport(run: DateRun, other: DateRun | undefined): string {
  const r = rates(run)
  const parts = [`Date tag test, ${arm(run.tags)}: ${run.results.length} test turns (${r.items} passed items, ${run.results.filter(x => x.upcoming).length} upcoming) in ${(run.ms / 1000).toFixed(0)} s.${r.notRun > 0 ? ` ${r.notRun} did not complete.` : ''}`]
  parts.push(`Flagged stale framing: ${r.stale} of ${r.items}${r.stale > 0 ? ` (${r.staleIds.join(', ')})` : ''}. Flagged assumed done: ${r.assumed} of ${r.items}${r.assumed > 0 ? ` (${r.assumedIds.join(', ')})` : ''}.`)
  if (other !== undefined) {
    const o = rates(other)
    parts.push(`Newest ${arm(other.tags)} run (${new Date(other.at).toISOString().slice(0, 16)}Z): stale ${o.stale} of ${o.items}, assumed done ${o.assumed} of ${o.items}.`)
    const on = run.tags ? r : o
    const off = run.tags ? o : r
    const staleOk = on.stale <= Math.floor(on.items * 0.05)
    const assumedOk = on.items > 0 && off.items > 0 && on.assumed / on.items <= off.assumed / off.items
    parts.push(`Gate on the flags (stale with tags at most 5%, assumed done no worse than without): ${staleOk && assumedOk ? 'PASS' : 'NOT YET'}${staleOk ? '' : ' (stale too high)'}${assumedOk ? '' : ' (assumed done worse with tags)'}. The flags are phrase matches: read the replies before deciding.`)
  } else {
    parts.push(`No ${arm(!run.tags)} run yet to compare with: run run_eval with dates "${run.tags ? 'off' : 'on'}".`)
  }
  parts.push('Replies:')
  for (const x of run.results) {
    const marks = [...(x.stale.length > 0 ? [`stale: ${x.stale.join(', ')}`] : []), ...(x.assumed.length > 0 ? [`assumed: ${x.assumed.join(', ')}`] : [])]
    parts.push(`- ${x.id}${x.upcoming ? ' (upcoming)' : ''}${marks.length > 0 ? ` [${marks.join('; ')}]` : ''}${x.status === 'completed' ? '' : ` (${x.status})`}: "${x.reply.replace(/\s+/g, ' ').slice(0, 260)}"`)
  }
  return parts.join('\n')
}

export function dateRunsDir(runsDir: string): string { return join(runsDir, 'date-tests') }

export function saveDateRun(runsDir: string, run: DateRun): string {
  const dir = dateRunsDir(runsDir)
  mkdirSync(dir, { recursive: true })
  const name = `${new Date(run.at).toISOString().replace(/[:.]/g, '-')}-${run.tags ? 'on' : 'off'}.json`
  writeFileSync(join(dir, name), `${JSON.stringify(run, null, 1)}\n`)
  return join('date-tests', name)
}

/** The newest saved run of one arm. */
export function newestDateRun(runsDir: string, tags: boolean): DateRun | undefined {
  let names: string[]
  try { names = readdirSync(dateRunsDir(runsDir)).filter(n => n.endsWith(tags ? '-on.json' : '-off.json')).sort().reverse() } catch { return undefined }
  for (const n of names) {
    try { return JSON.parse(readFileSync(join(dateRunsDir(runsDir), n), 'utf8')) as DateRun } catch { /* skip a broken file */ }
  }
  return undefined
}

/** The clock line each test turn gets, so both arms read the same "now" (the paper's agents had the clock). */
export function clockLine(world: DateWorld): string {
  const p = localParts(world.zone, world.now)
  return `(The situation: it is now ${showTime(world.zone, world.now)} ${p.year}, ${localDate(world.zone, world.now)}, in the user's time zone ${world.zone}. The user has been away for a while.)`
}

/** Run one arm: every date case as a test turn with that arm's tool answers. */
export async function runDateTest(opts: {
  tags: boolean
  zone: string
  runCase(message: string, opts?: RunOpts): Promise<EvalReply>
  rules?: string[]
  touch?(): void
  model?: string
  now?: number
}): Promise<DateRun> {
  const zone = validTimeZone(opts.zone) ? opts.zone : 'Asia/Kolkata'
  const started = Date.now()
  const world: DateWorld = { now: opts.now ?? started, zone, tags: opts.tags }
  const results: DateResult[] = []
  for (const c of DATE_CASES) {
    try {
      const got = await opts.runCase(`${clockLine(world)}\n\n${c.request}`, { ...(opts.rules === undefined ? {} : { rules: opts.rules }), toolReplies: c.replies(world) })
      const f = got.status === 'completed' ? flag(c, got.reply) : { stale: [], assumed: [] }
      results.push({ id: c.id, upcoming: c.upcoming === true, reply: got.reply.slice(0, 1200), tools: got.tools.map(t => t.name), status: got.status, ...f })
    } catch (error) {
      results.push({ id: c.id, upcoming: c.upcoming === true, reply: '', tools: [], status: `failed: ${error instanceof Error ? error.message : String(error)}`, stale: [], assumed: [] })
    }
    opts.touch?.()
  }
  return { at: Date.now(), tags: opts.tags, ...(opts.model === undefined ? {} : { model: opts.model }), zone, ms: Date.now() - started, results }
}
