// Seeds Dan's server data for jeeves-e2e.mjs: an idea Jeeves suggested last week that shipped
// three days ago (J-1, "make listing the Dan folder reliable"), and an activity log where fs_list
// failed before it shipped and works since. Usage: node jeeves-seed.mjs <DSH_HOME>
import { mkdirSync, appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const home = process.argv[2]
const DAY = 86_400_000
const now = Date.now()
const shippedAt = now - 3 * DAY
const day = ms => new Date(ms).toISOString().slice(0, 10)
const jeeves = join(home, 'jarvis-jeeves')
const activity = join(home, 'jarvis-activity')
mkdirSync(jeeves, { recursive: true })
mkdirSync(activity, { recursive: true })

const created = day(shippedAt - 4 * DAY)
writeFileSync(join(jeeves, 'backlog.json'), JSON.stringify({ entries: [{
  id: 'J-1', created, updated: day(shippedAt), what: 'Retry listing the Dan folder once when the PC is slow to answer',
  why: 'fs_list timed out several times a day.', evidence: [`log:${created}#1`], benefit: 'Fewer "could not list" replies.',
  effort: 'S', risk: 'low', riskNote: 'A retry could double a slow wait.', next: 'alfred job', topic: 'inward', tags: [],
  measure: { kind: 'failures', tool: 'fs_list' }, status: 'shipped', raised: [created], shippedAt,
  history: [{ date: created, status: 'new' }, { date: created, status: 'building' }, { date: day(shippedAt), status: 'shipped' }],
}] }, null, 2))

const log = (t, event) => appendFileSync(join(activity, `${day(t)}.jsonl`), `${JSON.stringify({ t, ...event })}\n`)
// Before: 3 of 4 fs_list calls failed. After: 0 of 4.
for (let i = 0; i < 4; i++) log(shippedAt - (4 - i) * 6 * 3_600_000, { kind: 'tool', name: 'fs_list', ok: i === 3, ms: 900, ...(i === 3 ? {} : { error: 'The PC did not answer in time.' }) })
for (let i = 0; i < 4; i++) log(shippedAt + (i + 1) * 12 * 3_600_000, { kind: 'tool', name: 'fs_list', ok: true, ms: 120 })
console.log(`seeded J-1 (shipped ${day(shippedAt)}) and 8 fs_list events`)
