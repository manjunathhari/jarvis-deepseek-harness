/**
 * The programs Dan's video tools run (video_probe, video_storyboard: the dsh-video-storyboard plugin).
 * The image ships them (server/Dockerfile, docs/video-tools.md); health_check asks for their versions here.
 */

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CookiesInfo, ToolVersion } from './health.ts'

/** Where the video plugin looks first: DSH_YTDLP_PATH for yt-dlp, FFMPEG_PATH for ffmpeg; else the name on PATH. */
export function programPath(tool: 'yt-dlp' | 'ffmpeg', env: NodeJS.ProcessEnv = process.env): string {
  return (tool === 'yt-dlp' ? env.DSH_YTDLP_PATH : env.FFMPEG_PATH)?.trim() || tool
}

/** Runs `yt-dlp --version` or `ffmpeg -version` (argv, no shell) and reads the version. Never throws. */
export function programVersion(tool: 'yt-dlp' | 'ffmpeg', signal?: AbortSignal, env: NodeJS.ProcessEnv = process.env): Promise<ToolVersion> {
  const path = programPath(tool, env)
  return new Promise((resolve) => {
    try {
      execFile(path, [tool === 'yt-dlp' ? '--version' : '-version'], { ...(signal === undefined ? {} : { signal }), timeout: 15_000, maxBuffer: 256 * 1024, env }, (error, stdout) => {
        const first = String(stdout ?? '').trim().split('\n')[0]?.trim() ?? ''
        const version = tool === 'ffmpeg' ? (/^ffmpeg version (\S+)/.exec(first)?.[1] ?? '') : first
        if (error === null && version !== '') return resolve({ ok: true, path, version: version.slice(0, 60) })
        const code = (error as NodeJS.ErrnoException | null)?.code
        const why = error === null ? 'printed no version'
          : code === 'ENOENT' ? 'no such program'
          : code === 'EACCES' ? 'not executable'
          : code === 'ABORT_ERR' || error.killed ? 'timed out'
          : `exited with ${String(code ?? 'an error')}`
        resolve({ ok: false, path, error: why })
      })
    } catch (error) {
      resolve({ ok: false, path, error: error instanceof Error ? error.message : String(error) })
    }
  })
}

/** YouTube's login cookies: while one of these is valid, the session is signed in. */
const LOGIN_COOKIES = new Set(['SID', '__Secure-1PSID', '__Secure-3PSID', 'LOGIN_INFO', 'SAPISID'])

/**
 * What the cookies.txt in DSH_VIDEO_COOKIES holds, by count and expiry only: never a value.
 * Lines are Netscape format: domain, subdomains, path, secure, expiry (unix s), name, value.
 */
export function cookiesInfo(env: NodeJS.ProcessEnv = process.env): CookiesInfo {
  const path = env.DSH_VIDEO_COOKIES?.trim()
  if (!path) return { set: false }
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return { set: true, error: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'the file is missing' : 'the file cannot be read' }
  }
  let youtube = 0
  let loginExpires: number | undefined
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^#HttpOnly_/, '').trim()
    if (line === '' || line.startsWith('#')) continue
    const f = line.split('\t')
    if (f.length < 7 || !/(^|\.)youtube\.com$/.test(f[0]!)) continue
    youtube++
    const expires = Number(f[4])
    if (LOGIN_COOKIES.has(f[5]!) && Number.isFinite(expires) && expires > 0) loginExpires = Math.max(loginExpires ?? 0, expires * 1000)
  }
  return { set: true, youtube, ...(loginExpires === undefined ? {} : { loginExpiresMs: loginExpires }) }
}

/** The video plugin's version in Dan's profile ($DSH_HOME/profiles/jarvis), if it is installed. */
export function videoPluginVersion(env: NodeJS.ProcessEnv = process.env): { plugin?: string } {
  const home = env.DSH_HOME?.trim()
  if (!home) return {}
  try {
    const pkg = JSON.parse(readFileSync(join(home, 'profiles', 'jarvis', 'node_modules', 'dsh-video-storyboard', 'package.json'), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' ? { plugin: pkg.version.slice(0, 40) } : {}
  } catch {
    return {}
  }
}

export const VIDEO_RULES = `Video: to watch or read a video (a YouTube or Bilibili link, or a video file on the server), call video_probe first for its length, size and title, then video_storyboard for a grid of frames with the transcript; video_zoom looks closer at a shorter stretch, video_subtitles gives the words alone. Transcripts come from the video's own captions only: a video without captions gets frames and no words, so say so. If a link answers that it needs a signed-in session, say plainly that the site refused the server and that the fix is a cookies file the user sets up. If a video tool is missing or fails to start, call health_check with scope video and say which part is missing.`
