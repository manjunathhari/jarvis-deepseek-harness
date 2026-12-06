// Unit tests for Dan's artifacts: versions on disk, and the frames that carry them to the screen.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ArtifactStore, MAX_ARTIFACT_CHARS, MAX_FRAME_BYTES, cleanLanguage, openFrame, refuse, updateFrame } from '../src/artifacts.ts'

const dir = () => mkdtempSync(join(tmpdir(), 'dan-artifacts-'))

test('versions are kept, in order, and survive a restart', () => {
  const d = dir()
  const store = new ArtifactStore(d)
  const r = store.create('react', 'Calculator', 'export default () => 1')
  assert.match(r.artifactId, /^art-[a-z0-9]{12}$/)
  store.update(r.artifactId, 'export default () => 2')
  store.update(r.artifactId, 'export default () => 3', 'Better calculator')
  const again = new ArtifactStore(d).get(r.artifactId)
  assert.deepEqual(again.versions.map(v => v.version), [1, 2, 3])
  assert.equal(again.versions[1].content, 'export default () => 2')
  assert.equal(again.title, 'Better calculator')
  assert.equal(new ArtifactStore(d).list()[0].artifactId, r.artifactId)
  assert.equal(store.get('../etc/passwd'), undefined)
  assert.equal(store.update('art-nothere', 'x'), undefined)
  rmSync(d, { recursive: true })
})

test('only code artifacts carry a language, and only a plain one', () => {
  const store = new ArtifactStore(dir())
  assert.equal(store.create('code', 'x', 'print(1)', 'Python').language, 'python')
  assert.equal(store.create('markdown', 'x', '# hi', 'python').language, undefined)
  assert.equal(cleanLanguage('rust"><script>'), undefined)
  assert.equal(cleanLanguage('c++'), 'c++')
})

test('the open frame carries the latest version and as much history as fits', () => {
  const store = new ArtifactStore(dir())
  const r = store.create('markdown', 'Report', '# v1')
  store.update(r.artifactId, '# v2')
  store.update(r.artifactId, '# v3')
  const f = openFrame(store.get(r.artifactId), 'w-1')
  assert.equal(f.kind, 'artifact')
  assert.equal(f.content, '# v3')
  assert.deepEqual(f.artifact, { artifactId: r.artifactId, type: 'markdown', version: 3, older: [{ version: 1, content: '# v1' }, { version: 2, content: '# v2' }] })
  assert.deepEqual(updateFrame(store.get(r.artifactId), 'w-1'), { v: 1, type: 'window.update', windowId: 'w-1', title: 'Report', content: '# v3', artifact: { version: 3 } })
  // Big versions: the oldest are left out so the frame fits through the gate.
  const big = 'x'.repeat(250_000)
  const b = store.create('html', 'Big', big)
  for (let i = 0; i < 12; i++) store.update(b.artifactId, big + i)
  const fb = openFrame(store.get(b.artifactId), 'w-2')
  assert.ok(Buffer.byteLength(JSON.stringify(fb)) <= MAX_FRAME_BYTES)
  assert.equal(fb.artifact.version, 13)
  assert.ok(fb.artifact.older.length >= 5 && fb.artifact.older.length < 12)
  assert.equal(fb.artifact.older.at(-1).version, 12, 'newest history kept first')
})

test('empty and oversized content is refused', () => {
  assert.match(refuse('  '), /empty/)
  assert.match(refuse('x'.repeat(MAX_ARTIFACT_CHARS + 1)), /more than/)
  assert.equal(refuse('<svg/>'), undefined)
})
