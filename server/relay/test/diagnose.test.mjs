// The startup identity check finds leftovers of George without reading them out.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { findOldIdentity } from '../src/diagnose.ts'

test('finds instruction files and notes that mention the old names', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-'))
  const ws = join(home, 'workspace')
  mkdirSync(join(ws, 'memory'), { recursive: true })
  writeFileSync(join(home, 'AGENTS.md'), 'I am Jarvis, voiced as George. The user is Manj.')
  writeFileSync(join(ws, 'memory', 'notes.md'), 'Manj likes tea.')
  writeFileSync(join(ws, 'plain.md'), 'nothing here')
  process.env.DSH_AGENTS_HOME = join(home, 'no-agents-home')
  const found = findOldIdentity(home, ws)
  const agents = found.find(f => f.path.endsWith('AGENTS.md'))
  assert.deepEqual(agents.mentions, ['George', 'Jarvis', 'Manj'])
  assert.equal(agents.autoLoaded, true)
  const note = found.find(f => f.path.endsWith('notes.md'))
  assert.deepEqual(note.mentions, ['Manj'])
  assert.equal(note.autoLoaded, false)
  assert.ok(!found.some(f => f.path.endsWith('plain.md')))
})
