#!/usr/bin/env node
/**
 * Outside Council bookkeeping.
 *
 * Definitions (charter, runbook, seat briefs, this tool) live in the repository's `council/`
 * directory. Runtime state (ledger, weekly reports, seat notebooks) lives in COUNCIL_HOME,
 * default /data/dsh/jarvis-council, and is never committed.
 *
 *   node council/tools/council.mjs sync            copy definitions into COUNCIL_HOME
 *   node council/tools/council.mjs status          current week, ledger counts, newest report
 *   node council/tools/council.mjs add <file.json> validate and append candidates
 *   node council/tools/council.mjs close <id> <status> [reason]
 *   node council/tools/council.mjs search <text>
 *   node council/tools/council.mjs check           validate definitions and state
 *
 * Set COUNCIL_HOME to use another state directory (tests do).
 */

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const STATE = resolve(process.env.COUNCIL_HOME ?? '/data/dsh/jarvis-council')
const LEDGER = join(STATE, 'ledger.json')
const REPORTS = join(STATE, 'reports')
const SEATS = join(STATE, 'seats')
const STATUSES = ['new', 'raised', 'building', 'shipped', 'rejected', 'parked', 'recurring']
const CATEGORIES = ['CORE', 'JARVIS', 'PROCESS', 'ECOSYSTEM']
const EFFORTS = ['S', 'M', 'L']
const RISKS = ['low', 'medium', 'high']
const REQUIRED = [
  'CHARTER.md', 'RUNBOOK.md',
  'prompts/papers.md', 'prompts/systems.md', 'prompts/models.md', 'prompts/human.md',
  'prompts/wild.md', 'prompts/red-team.md', 'prompts/upgrade.md',
  'tools/council.mjs',
]

const die = message => {
  console.error(`council: ${message}`)
  process.exit(1)
}

function isoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const day = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - day)
  const year = d.getUTCFullYear()
  const week = Math.ceil(((d - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7)
  return { year, week }
}

const today = () => new Date().toISOString().slice(0, 10)

function load() {
  if (!existsSync(LEDGER)) return { version: 1, entries: [] }
  try {
    const ledger = JSON.parse(readFileSync(LEDGER, 'utf8'))
    if (!Array.isArray(ledger.entries)) throw new Error('entries is not an array')
    return ledger
  } catch (error) {
    die(`ledger.json is not valid: ${error.message}`)
  }
}

function save(ledger) {
  mkdirSync(STATE, { recursive: true })
  const tmp = `${LEDGER}.tmp`
  writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`)
  renameSync(tmp, LEDGER)
}

const strings = value => typeof value === 'string' && value.trim().length > 0

function validate(entry, index) {
  const where = `entry ${index + 1}`
  if (!strings(entry.title) || entry.title.length > 140) die(`${where}: title must be 1-140 characters`)
  if (!CATEGORIES.includes(entry.category)) die(`${where}: category must be one of ${CATEGORIES.join(', ')}`)
  for (const key of ['claim', 'whyNow', 'mechanism', 'smallestTest', 'stopDoing']) {
    if (!strings(entry[key])) die(`${where}: ${key} is required`)
  }
  if (!Array.isArray(entry.evidence) || entry.evidence.length === 0) die(`${where}: evidence must be a non-empty array`)
  for (const [i, item] of entry.evidence.entries()) {
    if (!strings(item?.url) || !/^https?:\/\//.test(item.url)) die(`${where}: evidence[${i}].url must be http(s)`)
    if (!strings(item?.date) || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) die(`${where}: evidence[${i}].date must be YYYY-MM-DD`)
    if (!strings(item?.what)) die(`${where}: evidence[${i}].what is required`)
  }
  if (!entry.score || typeof entry.score !== 'object') die(`${where}: score object is required`)
  for (const key of ['impact', 'evidence', 'fit', 'novelty']) {
    const n = entry.score[key]
    if (!Number.isInteger(n) || n < 1 || n > 5) die(`${where}: score.${key} must be 1-5`)
  }
  if (!EFFORTS.includes(entry.effort)) die(`${where}: effort must be S, M or L`)
  if (!RISKS.includes(entry.risk)) die(`${where}: risk must be low, medium or high`)
  if (!strings(entry.riskNote)) die(`${where}: riskNote is required`)
  if (!Array.isArray(entry.sourceSeats) || entry.sourceSeats.length === 0) die(`${where}: sourceSeats is required`)
}

function nextIds(ledger, count) {
  const { year, week } = isoWeek()
  const prefix = `OC-${year}-W${String(week).padStart(2, '0')}-`
  const used = ledger.entries
    .map(entry => entry.id)
    .filter(id => typeof id === 'string' && id.startsWith(prefix))
    .map(id => Number.parseInt(id.slice(prefix.length), 10))
    .filter(Number.isInteger)
  const n = used.length === 0 ? 1 : Math.max(...used) + 1
  return Array.from({ length: count }, (_, i) => `${prefix}${n + i}`)
}

function add(file) {
  if (!file) die('usage: council.mjs add <file.json>')
  let parsed
  try {
    parsed = JSON.parse(readFileSync(resolve(file), 'utf8'))
  } catch (error) {
    die(`cannot read ${file}: ${error.message}`)
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed]
  if (entries.length === 0) die('nothing to add')
  const ledger = load()
  const ids = nextIds(ledger, entries.length)
  entries.forEach((entry, i) => {
    validate(entry, i)
    if (entry.recurringOf && !ledger.entries.some(existing => existing.id === entry.recurringOf)) {
      die(`entry ${i + 1}: recurringOf ${entry.recurringOf} does not exist`)
    }
    // The tool assigns the id, dates and status: a candidate file cannot set them (an `id` in the
    // file would otherwise replace the assigned one and could duplicate an existing idea).
    ledger.entries.push({
      ...entry,
      id: ids[i],
      created: today(),
      updated: today(),
      status: 'new',
      title: entry.title.trim(),
      score: { ...entry.score },
    })
    console.log(`added ${ids[i]} — ${entry.title}`)
  })
  save(ledger)
  console.log(`${ledger.entries.length} entries in ledger (${LEDGER})`)
}

function close(id, status, reason) {
  if (!id || !status) die('usage: council.mjs close <id> <status> [reason]')
  if (!STATUSES.includes(status)) die(`status must be one of ${STATUSES.join(', ')}`)
  if (status === 'rejected' && !strings(reason)) die('a rejected idea needs a reason')
  const ledger = load()
  const entry = ledger.entries.find(item => item.id === id)
  if (!entry) die(`no entry ${id}`)
  entry.status = status
  entry.updated = today()
  if (strings(reason)) entry.reason = reason.trim()
  save(ledger)
  console.log(`${id} → ${status}`)
}

function status() {
  const ledger = load()
  const { year, week } = isoWeek()
  const count = Object.fromEntries(STATUSES.map(s => [s, 0]))
  for (const entry of ledger.entries) count[entry.status] = (count[entry.status] ?? 0) + 1
  console.log(`date: ${today()}  ·  ISO week ${year}-W${String(week).padStart(2, '0')}  ·  id prefix OC-${year}-W${String(week).padStart(2, '0')}-`)
  console.log(`definitions: ${ROOT}`)
  console.log(`state: ${STATE}${existsSync(LEDGER) ? '' : ' (not initialised — run sync)'}`)
  console.log(`ledger: ${ledger.entries.length} entries — ${STATUSES.map(s => `${s} ${count[s] ?? 0}`).join(', ')}`)
  if (ledger.entries.length > 0) {
    console.log('recent:')
    for (const entry of ledger.entries.slice(-6)) console.log(`  ${entry.id} [${entry.status}] ${entry.title}`)
  }
  const reports = existsSync(REPORTS) ? readdirSync(REPORTS).filter(f => f.endsWith('.md')).sort() : []
  console.log(`reports: ${reports.length}${reports.length ? ` — newest ${reports.at(-1)}` : ''}`)
  const seats = existsSync(SEATS) ? readdirSync(SEATS).filter(f => f.endsWith('.md')) : []
  console.log(`seat notebooks: ${seats.length ? seats.join(', ') : 'none yet'}`)
  if (reports.length > 0) console.log(`read last: ${join(REPORTS, reports.at(-1))}`)
}

function search(text) {
  if (!strings(text)) die('usage: council.mjs search <text>')
  const needle = text.toLowerCase()
  const hits = load().entries.filter(entry =>
    [entry.id, entry.title, entry.claim, entry.mechanism, entry.category]
      .filter(Boolean)
      .some(value => value.toLowerCase().includes(needle)),
  )
  if (hits.length === 0) return console.log('no match')
  for (const entry of hits) console.log(`${entry.id} [${entry.status}] ${entry.title}`)
}

function sync() {
  for (const file of REQUIRED) {
    if (!existsSync(join(ROOT, file))) die(`definition missing: ${file}`)
  }
  mkdirSync(STATE, { recursive: true })
  mkdirSync(REPORTS, { recursive: true })
  mkdirSync(SEATS, { recursive: true })
  mkdirSync(join(STATE, 'tools'), { recursive: true })
  // DECISIONS.md and NEXT.md are state: never copied over. A live definition that differs from the
  // repo's (edited in place on the server) is kept in archive/sync-<time>/ before it is replaced.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = join(STATE, 'archive', `sync-${stamp}`)
  const kept = []
  const place = (from, rel) => {
    const to = join(STATE, rel)
    if (existsSync(to) && statSync(to).isFile() && !readFileSync(to).equals(readFileSync(from))) {
      mkdirSync(dirname(join(backup, rel)), { recursive: true })
      cpSync(to, join(backup, rel))
      kept.push(rel)
    }
    mkdirSync(dirname(to), { recursive: true })
    cpSync(from, to, { force: true })
  }
  for (const file of ['CHARTER.md', 'RUNBOOK.md', 'README.md']) {
    if (existsSync(join(ROOT, file))) place(join(ROOT, file), file)
  }
  for (const file of readdirSync(join(ROOT, 'prompts')).filter(f => statSync(join(ROOT, 'prompts', f)).isFile())) {
    place(join(ROOT, 'prompts', file), join('prompts', file))
  }
  place(join(ROOT, 'tools', 'council.mjs'), join('tools', 'council.mjs'))
  if (!existsSync(LEDGER)) save({ version: 1, entries: [] })
  for (const seat of ['papers', 'systems', 'models', 'human', 'wild']) {
    const path = join(SEATS, `${seat}.md`)
    if (!existsSync(path)) {
      writeFileSync(path, `# ${seat} seat — notebook\n\nWhat this seat proposed, what it learned about the project, and what it will look for next week. Appended by the chair; never a transcript.\n`)
    }
  }
  console.log(`synced definitions from ${ROOT} to ${STATE}`)
  if (kept.length > 0) console.log(`live copies that differed, kept in ${backup}: ${kept.join(', ')}`)
  console.log('state kept: ledger.json, reports/, seats/, DECISIONS.md, NEXT.md, archive/')
}

function check() {
  const errors = []
  for (const file of REQUIRED) if (!existsSync(join(ROOT, file))) errors.push(`missing definition ${file}`)
  if (!existsSync(LEDGER)) errors.push(`no ledger at ${LEDGER} (run sync)`)
  const ledger = load()
  const seen = new Set()
  for (const entry of ledger.entries) {
    if (seen.has(entry.id)) errors.push(`duplicate id ${entry.id}`)
    seen.add(entry.id)
    for (const key of ['id', 'created', 'title', 'category', 'claim', 'mechanism', 'smallestTest', 'status']) {
      if (!entry[key]) errors.push(`${entry.id}: missing ${key}`)
    }
    if (!STATUSES.includes(entry.status)) errors.push(`${entry.id}: bad status ${entry.status}`)
    if (!Array.isArray(entry.evidence) || entry.evidence.length === 0) errors.push(`${entry.id}: no evidence`)
  }
  const reports = existsSync(REPORTS) ? readdirSync(REPORTS).filter(f => f.endsWith('.md')) : []
  if (reports.length === 0) errors.push('no reports yet')
  if (errors.length > 0) {
    for (const error of errors) console.error(`FAIL ${error}`)
    process.exit(1)
  }
  console.log(`OK — ${ledger.entries.length} entries, ${reports.length} report(s), definitions in ${ROOT}, state in ${STATE}`)
  console.log(`newest report: ${reports.sort().at(-1)}`)
}

const [command, ...args] = process.argv.slice(2)
if (command === 'sync') sync()
else if (command === 'status') status()
else if (command === 'add') add(args[0])
else if (command === 'close') close(args[0], args[1], args.slice(2).join(' '))
else if (command === 'search') search(args.join(' '))
else if (command === 'check') check()
else {
  console.log(`Outside Council bookkeeping

Definitions live in the repository's council/ directory; state lives in COUNCIL_HOME
(default /data/dsh/jarvis-council).

  sync                           copy definitions into COUNCIL_HOME (state is kept)
  status                         current week, ledger counts, newest report
  add <file.json>                validate and append candidates (assigns ids)
  close <id> <status> [reason]   move an idea (rejected needs a reason)
  search <text>                  find an earlier idea
  check                          validate definitions and state`)
  process.exit(command ? 1 : 0)
}
