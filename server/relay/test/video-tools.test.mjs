// Unit tests for the video tools' program lookup (health_check's video.* checks), with fake programs.
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { programPath, programVersion } from '../src/video-tools.ts'

const dir = mkdtempSync(join(tmpdir(), 'video-tools-'))
const script = (name, body) => {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

test('paths: DSH_YTDLP_PATH and FFMPEG_PATH first, else the name on PATH', () => {
  assert.equal(programPath('yt-dlp', { DSH_YTDLP_PATH: '/usr/local/bin/yt-dlp' }), '/usr/local/bin/yt-dlp')
  assert.equal(programPath('yt-dlp', { DSH_YTDLP_PATH: '  ' }), 'yt-dlp')
  assert.equal(programPath('ffmpeg', {}), 'ffmpeg')
  assert.equal(programPath('ffmpeg', { FFMPEG_PATH: '/opt/ff/ffmpeg' }), '/opt/ff/ffmpeg')
})

test('reads the version of yt-dlp and ffmpeg; the wrapper\'s arguments pass through', async () => {
  const yt = script('yt-dlp', '[ "$1" = "--version" ] && echo 2026.12.06 || exit 2')
  assert.deepEqual(await programVersion('yt-dlp', undefined, { DSH_YTDLP_PATH: yt }), { ok: true, path: yt, version: '2026.12.06' })
  const ff = script('ffmpeg', '[ "$1" = "-version" ] && printf "ffmpeg version 5.1.8-0+deb12u1 Copyright (c) 2000-2025\\nbuilt with gcc\\n" || exit 2')
  assert.deepEqual(await programVersion('ffmpeg', undefined, { FFMPEG_PATH: ff }), { ok: true, path: ff, version: '5.1.8-0+deb12u1' })
})

test('missing, failing, silent and hanging programs are answers, not throws', async () => {
  assert.deepEqual(await programVersion('yt-dlp', undefined, { DSH_YTDLP_PATH: join(dir, 'nope') }), { ok: false, path: join(dir, 'nope'), error: 'no such program' })
  assert.deepEqual(await programVersion('yt-dlp', undefined, { PATH: dir + '-empty' }), { ok: false, path: 'yt-dlp', error: 'no such program' })
  const broken = script('broken', 'exit 3')
  assert.equal((await programVersion('yt-dlp', undefined, { DSH_YTDLP_PATH: broken })).error, 'exited with 3')
  const silent = script('silent', 'exit 0')
  assert.equal((await programVersion('yt-dlp', undefined, { DSH_YTDLP_PATH: silent })).error, 'printed no version')
  const notFfmpeg = script('notffmpeg', 'echo hello')
  assert.equal((await programVersion('ffmpeg', undefined, { FFMPEG_PATH: notFfmpeg })).ok, false)
  const hang = script('hang', 'sleep 5')
  const t = Date.now()
  const r = await programVersion('yt-dlp', AbortSignal.timeout(200), { DSH_YTDLP_PATH: hang })
  assert.equal(r.error, 'timed out')
  assert.ok(Date.now() - t < 2000)
})
