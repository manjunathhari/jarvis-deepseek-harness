/**
 * A daily check that YouTube still takes the server's cookies (docs/video-tools.md).
 *
 * The cookies in DSH_VIDEO_COOKIES come from a spare account and YouTube can end that session
 * long before the sign-in cookie's own expiry. Until now the first sign was Dan failing a video
 * ("needs a signed-in session", "token rejected"). This asks yt-dlp, with the cookies, for the
 * id of one long-lived public video (no download) once a day, and:
 *   - refused by YouTube   -> an error in the book, a phone buzz once (when it turns bad), and
 *                             health_check's video.cookies item fails with the reason;
 *   - works                -> nothing, and a later refusal buzzes again;
 *   - anything else (no network, yt-dlp missing, timed out) -> "unknown": an info line, no buzz.
 * Off with JARVIS_YT_COOKIE_CHECK_HOURS=0. Never reads, logs or sends a cookie value.
 */

import { execFile } from 'node:child_process'
import { programPath } from './video-tools.ts'

/** "Me at the zoo": public since 2005, the oldest video on the site. */
export const PROBE_VIDEO = 'jNQXAC9IVRw'

export type ProbeState = 'ok' | 'refused' | 'unknown'
export interface ProbeResult { at: number; state: ProbeState; why: string }

/** What yt-dlp's output says about the cookies. */
export function classify(code: number | null, stdout: string, stderr: string): { state: ProbeState; why: string } {
  if (code === 0 && stdout.split('\n').some(l => l.trim() === PROBE_VIDEO)) return { state: 'ok', why: 'YouTube accepted the cookies' }
  const text = `${stderr}\n${stdout}`
  const line = (re: RegExp) => (text.split('\n').find(l => re.test(l)) ?? '').replace(/^ERROR:\s*/, '').replace(/\[youtube\]\s*\S+:\s*/, '').trim().slice(0, 200)
  const refused = /sign in to confirm|not a bot|cookies (?:are|is) no longer valid|cookies.*(?:invalid|expired|rotated)|token (?:was )?rejected|login required|use --cookies/i
  if (refused.test(text)) return { state: 'refused', why: line(refused) || 'YouTube asked for a signed-in session' }
  const net = /unable to download|timed? ?out|name resolution|connection|network|http error 5\d\d|temporary failure/i
  if (net.test(text)) return { state: 'unknown', why: `could not reach YouTube: ${line(net) || 'network error'}` }
  return { state: 'unknown', why: (line(/ERROR/) || `yt-dlp exited with ${String(code)}`).slice(0, 200) }
}

export type Runner = (path: string, args: string[], timeoutMs: number) => Promise<{ code: number | null; stdout: string; stderr: string; error?: string }>

const runFile: Runner = (path, args, timeoutMs) => new Promise((resolve) => {
  try {
    execFile(path, args, { timeout: timeoutMs, maxBuffer: 512 * 1024 }, (error, stdout, stderr) => {
      const e = error as (NodeJS.ErrnoException & { code?: unknown; killed?: boolean }) | null
      const code = e === null ? 0 : typeof e.code === 'number' ? e.code : null
      const why = e === null ? undefined : e.code === 'ENOENT' ? 'yt-dlp not found' : e.killed ? 'timed out' : undefined
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), ...(why === undefined ? {} : { error: why }) })
    })
  } catch (error) {
    resolve({ code: null, stdout: '', stderr: '', error: error instanceof Error ? error.message : String(error) })
  }
})

export interface CookieCheckDeps {
  env?: NodeJS.ProcessEnv
  now?: () => number
  run?: Runner
  /** A refusal: one entry in the error book. */
  book?: (entry: { severity: 'error' | 'info'; kind: string; message: string }) => void
  /** The cookies just stopped working (once per bad spell). */
  buzz?: (why: string) => void
  log?: (message: string) => void
}

export class CookieCheck {
  private result: ProbeResult | undefined
  private timer: NodeJS.Timeout | undefined
  private running: Promise<ProbeResult | undefined> | undefined
  private readonly deps: CookieCheckDeps
  constructor(deps: CookieCheckDeps = {}) { this.deps = deps }

  /** Hours between checks (JARVIS_YT_COOKIE_CHECK_HOURS, default 24; 0 = off). */
  hours(): number {
    const raw = (this.deps.env ?? process.env).JARVIS_YT_COOKIE_CHECK_HOURS?.trim()
    const n = raw === undefined || raw === '' ? 24 : Number(raw)
    return Number.isFinite(n) && n >= 0 ? Math.min(n, 24 * 7) : 24
  }

  /** The last check, if one has run. */
  last(): ProbeResult | undefined { return this.result }

  /** Checks once, now. Undefined when there are no cookies to check. */
  check(): Promise<ProbeResult | undefined> {
    this.running ??= this.checkInner().finally(() => { this.running = undefined })
    return this.running
  }

  private async checkInner(): Promise<ProbeResult | undefined> {
    const env = this.deps.env ?? process.env
    const cookies = env.DSH_VIDEO_COOKIES?.trim()
    if (!cookies) return undefined
    const now = this.deps.now ?? Date.now
    const r = await (this.deps.run ?? runFile)(programPath('yt-dlp', env), [
      '--cookies', cookies, '--simulate', '--no-warnings', '--no-playlist', '--no-progress',
      '--print', 'id', '--', `https://www.youtube.com/watch?v=${PROBE_VIDEO}`,
    ], 90_000)
    const c = r.error !== undefined ? { state: 'unknown' as const, why: r.error } : classify(r.code, r.stdout, r.stderr)
    const before = this.result?.state
    this.result = { at: now(), ...c }
    this.deps.log?.(`video cookies check: ${c.state} (${c.why})`)
    if (c.state === 'refused') {
      this.deps.book?.({ severity: 'error', kind: 'video.cookies', message: `YouTube refused the server's cookies: ${c.why}` })
      if (before !== 'refused') this.deps.buzz?.(c.why)
    } else if (c.state === 'unknown') {
      this.deps.book?.({ severity: 'info', kind: 'video.cookies.unknown', message: `the YouTube cookie check could not tell: ${c.why}` })
    }
    return this.result
  }

  /** First check 10 min after start (off the boot path), then every hours(). */
  start(): void {
    const hours = this.hours()
    if (hours === 0 || this.timer !== undefined) return
    const every = hours * 3_600_000
    const tick = (wait: number) => {
      this.timer = setTimeout(() => { void this.check().finally(() => tick(every)) }, wait)
      this.timer.unref()
    }
    tick(10 * 60_000)
  }

  stop(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }
}
