// Unit tests for the video tools' program lookup (health_check's video.* checks), with fake programs.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cookiesInfo, programPath, programVersion, VIDEO_RULES, videoPluginVersion } from '../src/video-tools.ts'
import { VIDEO_TOOLS } from '../src/health.ts'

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

test('the plugin version is read from Dan\'s profile; missing or unreadable is no version', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-home-'))
  assert.deepEqual(videoPluginVersion({ DSH_HOME: home }), {})
  assert.deepEqual(videoPluginVersion({}), {})
  const pkg = join(home, 'profiles', 'jarvis', 'node_modules', 'dsh-video-storyboard')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'package.json'), 'not json')
  assert.deepEqual(videoPluginVersion({ DSH_HOME: home }), {})
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'dsh-video-storyboard', version: '0.8.5' }))
  assert.deepEqual(videoPluginVersion({ DSH_HOME: home }), { plugin: '0.8.5' })
})

test('the prompt names only the video tools health_check checks', () => {
  const named = [...new Set(VIDEO_RULES.match(/\bvideo_[a-z]+/g))].sort()
  assert.deepEqual(named, [...VIDEO_TOOLS].sort())
})

test('cookies: counts youtube.com cookies and the latest sign-in expiry, never a value', () => {
  assert.deepEqual(cookiesInfo({}), { set: false })
  assert.deepEqual(cookiesInfo({ DSH_VIDEO_COOKIES: join(dir, 'none.txt') }), { set: true, error: 'the file is missing' })
  const path = join(dir, 'cookies.txt')
  writeFileSync(path, [
    '# Netscape HTTP Cookie File',
    '.youtube.com\tTRUE\t/\tTRUE\t1800000000\tPREF\tsecret-pref',
    '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1830000000\t__Secure-3PSID\tsecret-sid',
    '.youtube.com\tTRUE\t/\tTRUE\t1820000000\tLOGIN_INFO\tsecret-login',
    '.google.com\tTRUE\t/\tTRUE\t1900000000\tSID\tsecret-google',
    'not a cookie line',
    '',
  ].join('\n'))
  const info = cookiesInfo({ DSH_VIDEO_COOKIES: path })
  assert.deepEqual(info, { set: true, youtube: 3, loginExpiresMs: 1830000000 * 1000 })
  assert.doesNotMatch(JSON.stringify(info), /secret/)
})
