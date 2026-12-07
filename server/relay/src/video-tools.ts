/**
 * The programs Dan's video tools run (video_probe, video_storyboard: the dsh-video-storyboard plugin).
 * The image ships them (server/Dockerfile, docs/video-tools.md); health_check asks for their versions here.
 */

import { execFile } from 'node:child_process'
import type { ToolVersion } from './health.ts'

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
