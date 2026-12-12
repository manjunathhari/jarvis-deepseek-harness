// Unit tests for Alfred's job books on Dan's side: ids, plan versions, approval hash, settings.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { JobStore, alfredOff, isLiveCheck, planBranch, planTitle, readAlfredSettings, sha256, statusLine, approvalMarkdown } from '../src/alfred.ts'

const plan = '# Dark mode for the sketch pad\n\n## Goal\nx\n\n## Branch\nalfred/j1-sketch-dark-mode\n'

test('job ids count up and are never reused, even after a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-'))
  const a = new JobStore(dir)
  assert.equal(a.create('one', undefined, false).id, 'j1')
  assert.equal(a.create('two', 'ctx', true).id, 'j2')
  const b = new JobStore(dir)
  assert.equal(b.all().length, 2)
  assert.equal(b.get('J2').trusted, true)
  assert.equal(b.create('three', undefined, false).id, 'j3')
  assert.match(readFileSync(join(dir, 'jobs', 'j2', 'request.md'), 'utf8'), /Context from Dan[\s\S]*ctx/)
})

test('plan versions are all kept, plan.md is the latest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-'))
  const s = new JobStore(dir)
  const j = s.create('dark mode', undefined, false)
  s.savePlan(j, 1, plan)
  s.savePlan(j, 2, plan.replace('x', 'y'))
  assert.equal(s.latestPlan(j), 2)
  assert.equal(s.readPlan(j, 1), plan)
  assert.equal(readFileSync(s.path(j.id, 'plan.md'), 'utf8'), plan.replace('x', 'y'))
  assert.ok(existsSync(s.path(j.id, 'plan.v1.md')))
})

test('approval records the hash; an edit after approval is caught', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-'))
  const s = new JobStore(dir)
  const j = s.create('dark mode', undefined, false)
  s.savePlan(j, 1, plan)
  const rec = { version: 1, sha256: sha256(plan), branch: 'alfred/j1-sketch-dark-mode', trusted: false, approver: 'testpc', at: '2026-12-06T09:00:00Z' }
  s.saveApproval(j, rec)
  assert.equal(s.approvedPlanIntact(j), true)
  const md = readFileSync(s.path(j.id, 'plan.approved.md'), 'utf8')
  assert.match(md, new RegExp(`sha256: ${sha256(plan)}`))
  assert.match(md, /approver: testpc/)
  assert.equal(md, approvalMarkdown(j.id, rec))
  writeFileSync(s.path(j.id, 'plan.v1.md'), `${plan}\nSneaky extra step.\n`)
  assert.equal(s.approvedPlanIntact(j), false)
})

test('plan title and branch', () => {
  assert.equal(planTitle(plan), 'Dark mode for the sketch pad')
  assert.equal(planBranch('j1', plan), 'alfred/j1-sketch-dark-mode')
  assert.equal(planBranch('j2', plan), undefined)
  assert.equal(planBranch('j1', plan.replace('alfred/j1-sketch-dark-mode', 'main')), undefined)
})

test('settings: off until the worker and the secret are set', () => {
  assert.match(alfredOff(readAlfredSettings('/h', {})), /ALFRED_URL/)
  assert.match(alfredOff(readAlfredSettings('/h', { ALFRED_URL: 'http://alfred:8800' })), /ALFRED_SECRET/)
  const s = readAlfredSettings('/h', { ALFRED_URL: 'http://alfred:8800/', ALFRED_SECRET: 'x'.repeat(24), ALFRED_MAX_ROUNDS: '4', ALFRED_AUTO_MERGE: '1' })
  assert.equal(alfredOff(s), undefined)
  assert.equal(s.workerUrl, 'http://alfred:8800')
  assert.equal(s.maxRounds, 4)
  assert.equal(s.autoMerge, true)
  assert.equal(s.dir, '/h/jarvis-alfred')
  assert.equal(s.budgetUsd, 5)
})

test('status line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-'))
  const s = new JobStore(dir)
  const j = s.create('add dark mode', undefined, false)
  s.savePlan(j, 1, plan)
  j.state = 'done'; j.note = 'PR 42 is open'; j.pr = { number: 42, url: 'u' }
  assert.equal(statusLine(j), 'j1 "add dark mode" done: PR 42 is open, plan v1, PR 42')
  // The plan phase is measured: the status says what the discussion cost before the build.
  j.planCost = { version: 1, tokens: 183_000, usd: 0.41, minutes: 9 }
  assert.equal(statusLine(j), 'j1 "add dark mode" done: PR 42 is open, plan v1, PR 42, plan phase 183,000 tokens / $0.41 / 9 min')
})

test('J-18: an exact copy of an open request is found; revised, ended or empty requests are not', async () => {
  const { openDuplicate, requestKey } = await import('../src/alfred.ts')
  assert.equal(requestKey('  Add a SPORT tile, to the Morning Room!  '), requestKey('add a sport tile to the morning room'))
  const open = [
    { id: 'j11', request: 'Add a sport tile to the Morning Room', state: 'discussing' },
    { id: 'j12', request: 'Fix the weather tile', state: 'building' },
  ]
  assert.equal(openDuplicate(open, 'add a sport tile to the morning room.')?.id, 'j11')
  assert.equal(openDuplicate(open, 'Add a sport tile to the Morning Room, with cricket scores'), undefined, 'a revised request is a new job')
  assert.equal(openDuplicate(open, '  !! '), undefined)
  assert.equal(openDuplicate([], 'Fix the weather tile'), undefined)
})

test('live-website checks are told apart by job name (no fix round for them)', () => {
  const live = readAlfredSettings('/tmp', {}).liveChecks
  assert.deepEqual(live, ['lookout-live', 'morning-live'])
  for (const name of ['lookout-live', 'Lookout-Live', 'CI / lookout-live', 'Server (gate, relay, image) / morning-live', 'lookout-live (ubuntu-latest)']) assert.equal(isLiveCheck(name, live), true, name)
  for (const name of ['test', 'alfred-test', 'lookout-livex', 'my-lookout-live', 'lookout-live-extra', '', undefined]) assert.equal(isLiveCheck(name, live), false, String(name))
  assert.deepEqual(readAlfredSettings('/tmp', { ALFRED_LIVE_CHECKS: '' }).liveChecks, [])
  assert.deepEqual(readAlfredSettings('/tmp', { ALFRED_LIVE_CHECKS: ' Lookout-Live , ' }).liveChecks, ['lookout-live'])
})
