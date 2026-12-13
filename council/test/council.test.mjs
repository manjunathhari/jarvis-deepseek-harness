// The Council bookkeeping tool: definitions in the repo, state in COUNCIL_HOME.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')
const script = join(repo, 'council', 'tools', 'council.mjs')

const run = (home, ...args) => spawnSync(process.execPath, [script, ...args], {
  env: { ...process.env, COUNCIL_HOME: home },
  encoding: 'utf8',
})

const candidate = {
  title: 'A test candidate for the ledger',
  category: 'PROCESS',
  claim: 'A claim that can be checked.',
  whyNow: 'It is a test.',
  mechanism: 'A mechanism with a boundary.',
  smallestTest: 'One day; pass if the ledger has one entry.',
  stopDoing: 'Nothing yet.',
  evidence: [{ url: 'https://example.com', date: '2026-12-13', what: 'example' }],
  score: { impact: 4, evidence: 3, fit: 5, novelty: 3 },
  effort: 'S',
  risk: 'low',
  riskNote: 'None in a test.',
  sourceSeats: ['papers'],
}

test('sync copies definitions, creates state, and leaves the ledger alone', () => {
  const home = mkdtempSync(join(tmpdir(), 'council-'))
  let r = run(home, 'sync')
  assert.equal(r.status, 0, r.stderr)
  for (const file of ['CHARTER.md', 'RUNBOOK.md', 'prompts/papers.md', 'tools/council.mjs', 'ledger.json', 'seats/papers.md']) {
    assert.ok(existsSync(join(home, file)), file)
  }
  const fixture = join(home, 'candidate.json')
  writeFileSync(fixture, JSON.stringify(candidate))
  r = run(home, 'add', fixture)
  assert.equal(r.status, 0, r.stderr)
  const ledger = JSON.parse(readFileSync(join(home, 'ledger.json'), 'utf8'))
  assert.equal(ledger.entries.length, 1)
  assert.match(ledger.entries[0].id, /^OC-\d{4}-W\d{2}-1$/)
  r = run(home, 'sync')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(JSON.parse(readFileSync(join(home, 'ledger.json'), 'utf8')).entries.length, 1, 'sync must not wipe the ledger')
})

test('check fails without a report and passes once one exists', () => {
  const home = mkdtempSync(join(tmpdir(), 'council-'))
  assert.equal(run(home, 'sync').status, 0)
  let r = run(home, 'check')
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /no reports yet/)
  mkdirSync(join(home, 'reports'), { recursive: true })
  writeFileSync(join(home, 'reports', '2026-12-13.md'), '# test report\n')
  r = run(home, 'check')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /definitions in/)
})

test('status names both roots and close moves an idea', () => {
  const home = mkdtempSync(join(tmpdir(), 'council-'))
  assert.equal(run(home, 'sync').status, 0)
  const fixture = join(home, 'candidate.json')
  writeFileSync(fixture, JSON.stringify(candidate))
  assert.equal(run(home, 'add', fixture).status, 0)
  const id = JSON.parse(readFileSync(join(home, 'ledger.json'), 'utf8')).entries[0].id
  let r = run(home, 'status')
  assert.equal(r.status, 0)
  assert.match(r.stdout, /definitions:/)
  assert.match(r.stdout, new RegExp(id))
  r = run(home, 'close', id, 'parked', 'test')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(JSON.parse(readFileSync(join(home, 'ledger.json'), 'utf8')).entries[0].status, 'parked')
})

test('a candidate file cannot set its own id or status', () => {
  const home = mkdtempSync(join(tmpdir(), 'council-'))
  assert.equal(run(home, 'sync').status, 0)
  const fixture = join(home, 'candidate.json')
  writeFileSync(fixture, JSON.stringify([candidate, { ...candidate, id: 'OC-2026-W50-1', status: 'shipped' }]))
  assert.equal(run(home, 'add', fixture).status, 0)
  const entries = JSON.parse(readFileSync(join(home, 'ledger.json'), 'utf8')).entries
  assert.equal(new Set(entries.map(e => e.id)).size, 2)
  assert.ok(entries.every(e => e.status === 'new'))
})

test('sync keeps DECISIONS.md and NEXT.md, and backs up a live definition it replaces', () => {
  const home = mkdtempSync(join(tmpdir(), 'council-'))
  assert.equal(run(home, 'sync').status, 0)
  writeFileSync(join(home, 'DECISIONS.md'), '# my decisions\n')
  writeFileSync(join(home, 'NEXT.md'), '# next\n')
  writeFileSync(join(home, 'prompts', 'upgrade.md'), '# edited on the server\n')
  const r = run(home, 'sync')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(join(home, 'DECISIONS.md'), 'utf8'), '# my decisions\n')
  assert.equal(readFileSync(join(home, 'NEXT.md'), 'utf8'), '# next\n')
  assert.match(r.stdout, /kept in .*prompts\/upgrade\.md/)
  const archive = join(home, 'archive')
  const [dir] = readdirSync(archive)
  assert.equal(readFileSync(join(archive, dir, 'prompts', 'upgrade.md'), 'utf8'), '# edited on the server\n')
  assert.notEqual(readFileSync(join(home, 'prompts', 'upgrade.md'), 'utf8'), '# edited on the server\n')
})
