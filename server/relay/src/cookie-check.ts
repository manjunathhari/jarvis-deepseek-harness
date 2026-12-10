/**
 * A daily check that YouTube still takes the server's cookies (docs/video-tools.md).
 *
 * The cookies in DSH_VIDEO_COOKIES come from a spare account and YouTube can end that session
 * long before the sign-in cookie's own expiry. Until now the first sign was Dan failing a video.
 * This asks yt-dlp, with the cookies, for the id of one long-lived public video (no download):
 *   - ok        YouTube took them: nothing booked; a later failure buzzes again.
 *   - refused   yt-dlp says the account cookies are no longer valid (or the token was rejected):
 *               an error in the book, one phone buzz per bad spell, health_check fails.
 *   - botcheck  "Sign in to confirm you're not a bot": dead cookies look like this, and so does a
 *               flagged server IP with good cookies, so one result proves nothing. Booked as warn;
 *               the buzz (worded as either) comes only when two checks in a row say it.
 *   - unknown   no network, timeout, yt-dlp missing: info only.
 *
 * The cookies file: yt-dlp writes refreshed cookies back to the file it is given, and that
 * write-back is wanted (refreshed cookies survive restarts). The probe runs on a copy, so a probe
 * killed mid-write never damages the real file, and only a whole, valid refreshed copy replaces
 * it (by rename, after the old one is kept as .bak). A missing or broken file is put back from
 * .bak at the next check. The probe waits while one of Dan's video tools is running.
 *
 * Runs only while the video tools are registered. The last result is kept on disk, so a restart
 * neither re-probes early nor forgets a bad spell. Off with JARVIS_YT_COOKIE_CHECK_HOURS=0.
 * Never reads, logs or sends a cookie value.
 */

import { execFile } from 'node:child_process'
import { copyFileSync, chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { programPath } from './video-tools.ts'

/** "Me at the zoo": public since 2005, the oldest video on the site. */
export const PROBE_VIDEO = 'jNQXAC9IVRw'

export type ProbeState = 'ok' | 'refused' | 'botcheck' | 'unknown'
export interface ProbeResult { at: number; state: ProbeState; why: string }
interface Saved extends ProbeResult { streak: number; buzzed: boolean }

const DEAD = /cookies (?:are|is) no longer valid|likely been rotated|token (?:was )?rejected|cookies (?:are|is) (?:invalid|expired)/i
const BOT = /sign in to confirm|not a bot|login required|use --cookies/i
const NET = /unable to download|timed? ?out|name resolution|connection (?:refused|reset)|network is unreachable|http error 5\d\d|temporary failure/i
const WRITE = /(?:writing|saving|save) cookies? (?:file )?failed|unable to (?:write|save) cookies?|cookie ?jar.*(?:error|failed)/i

/** What yt-dlp's output says about the cookies. */
export function classify(code: number | null, stdout: string, stderr: string): { state: ProbeState; why: string } {
  const text = `${stderr}\n${stdout}`
  const line = (re: RegExp) => (text.split('\n').find(l => re.test(l)) ?? '').replace(/^(?:ERROR|WARNING):\s*/, '').replace(/\[youtube\]\s*\S+:\s*/, '').trim().slice(0, 200)
  // The warning that the account cookies are dead can come with a run that still worked (signed out).
  if (DEAD.test(text)) return { state: 'refused', why: line(DEAD) || 'YouTube says the cookies are no longer valid' }
  if (code === 0 && stdout.split('\n').some(l => l.trim() === PROBE_VIDEO)) return { state: 'ok', why: 'YouTube accepted the cookies' }
  if (BOT.test(text)) return { state: 'botcheck', why: line(BOT) || 'YouTube asked for a signed-in session' }
  if (NET.test(text)) return { state: 'unknown', why: `could not reach YouTube: ${line(NET) || 'network error'}` }
  return { state: 'unknown', why: (line(/ERROR/) || `yt-dlp exited with ${String(code)}`).slice(0, 200) }
}

/** Whether a file's text is a cookies.txt (the same test the entrypoint uses). */
export function looksLikeCookies(text: string): boolean {
  return /^# (?:Netscape )?HTTP Cookie File/.test(text) && text.includes('youtube.com')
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
  /** Where the last result is kept (survives restarts). */
  stateFile?: string
  /** Whether Dan has the video tools at all (no tools, nothing to warn about). */
  enabled?: () => boolean
  /** Whether one of Dan's video tools is running now (the probe waits). */
  busy?: () => boolean
  book?: (entry: { severity: 'error' | 'warn' | 'info'; kind: string; message: string }) => void
  /** One buzz per bad spell. `sure`: the cookies are dead; otherwise cookies or the server's IP. */
  buzz?: (why: string, sure: boolean) => void
  log?: (message: string) => void
}

export class CookieCheck {
  private readonly deps: CookieCheckDeps
  private saved: Saved | undefined
  private timer: NodeJS.Timeout | undefined
  private running: Promise<ProbeResult | undefined> | undefined
  constructor(deps: CookieCheckDeps = {}) {
    this.deps = deps
    this.saved = this.load()
  }

  /** Hours between checks (JARVIS_YT_COOKIE_CHECK_HOURS, default 24; 0 = off; anything else unreadable = 24). */
  hours(): number {
    const raw = (this.deps.env ?? process.env).JARVIS_YT_COOKIE_CHECK_HOURS?.trim()
    const n = raw === undefined || raw === '' ? 24 : Number(raw)
    return Number.isFinite(n) && n >= 0 ? Math.min(n, 24 * 7) : 24
  }

  /** The last check, if one has run (also from before a restart). */
  last(): ProbeResult | undefined {
    return this.saved === undefined ? undefined : { at: this.saved.at, state: this.saved.state, why: this.saved.why }
  }

  /** Checks once, now. Undefined when there is nothing to check (no cookies, no video tools). */
  check(): Promise<ProbeResult | undefined> {
    this.running ??= this.checkInner().finally(() => { this.running = undefined })
    return this.running
  }

  private now(): number { return (this.deps.now ?? Date.now)() }

  private async checkInner(): Promise<ProbeResult | undefined> {
    const env = this.deps.env ?? process.env
    const cookies = env.DSH_VIDEO_COOKIES?.trim()
    if (!cookies || this.deps.enabled?.() === false) return undefined
    this.restoreIfBroken(cookies)
    const copy = `${cookies}.probe`
    let r: Awaited<ReturnType<Runner>>
    try {
      copyFileSync(cookies, copy)
      chmodSync(copy, 0o600)
    } catch (error) {
      rmSync(copy, { force: true })
      return this.record('unknown', `the cookies file cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`)
    }
    try {
      r = await (this.deps.run ?? runFile)(programPath('yt-dlp', env), [
        '--cookies', copy, '--simulate', '--no-playlist', '--no-progress',
        '--print', 'id', '--', `https://www.youtube.com/watch?v=${PROBE_VIDEO}`,
      ], 90_000)
      this.keepRefreshed(cookies, copy)
    } finally {
      rmSync(copy, { force: true })
    }
    if (WRITE.test(r.stderr)) {
      this.deps.log?.('video cookies check: yt-dlp could not write the refreshed cookies')
      this.deps.book?.({ severity: 'warn', kind: 'video.cookies.write', message: 'yt-dlp could not write the refreshed YouTube cookies' })
    }
    const c = r.error !== undefined ? { state: 'unknown' as const, why: r.error } : classify(r.code, r.stdout, r.stderr)
    return this.record(c.state, c.why)
  }

  private record(state: ProbeState, why: string): ProbeResult {
    const before = this.saved
    const bad = state === 'refused' || state === 'botcheck'
    const wasBad = before !== undefined && (before.state === 'refused' || before.state === 'botcheck')
    // A check that cannot tell leaves the spell as it was.
    const streak = bad ? (wasBad ? before!.streak + 1 : 1) : state === 'ok' ? 0 : before?.streak ?? 0
    let buzzed = state === 'ok' ? false : before?.buzzed ?? false
    this.deps.log?.(`video cookies check: ${state} (${why})`)
    if (state === 'refused') {
      this.deps.book?.({ severity: 'error', kind: 'video.cookies', message: `YouTube refused the server's cookies: ${why}` })
    } else if (state === 'botcheck') {
      this.deps.book?.({ severity: 'warn', kind: 'video.cookies.botcheck', message: `YouTube asked the server to sign in (dead cookies or a flagged IP): ${why}` })
    } else if (state === 'unknown') {
      this.deps.book?.({ severity: 'info', kind: 'video.cookies.unknown', message: `the YouTube cookie check could not tell: ${why}` })
    }
    if (!buzzed && (state === 'refused' || (state === 'botcheck' && streak >= 2))) {
      this.deps.buzz?.(why, state === 'refused')
      buzzed = true
    }
    this.saved = { at: this.now(), state, why, streak, buzzed }
    this.save()
    return { at: this.saved.at, state, why }
  }

  /** A refreshed copy replaces the file only when whole and valid; the old one is kept as .bak. */
  private keepRefreshed(cookies: string, copy: string): void {
    try {
      const fresh = readFileSync(copy, 'utf8')
      if (!looksLikeCookies(fresh) || fresh === readFileSync(cookies, 'utf8')) return
      copyFileSync(cookies, `${cookies}.bak`)
      chmodSync(`${cookies}.bak`, 0o600)
      renameSync(copy, cookies)
    } catch (error) {
      this.deps.log?.(`video cookies check: refreshed cookies not kept (${(error as NodeJS.ErrnoException).code ?? 'error'})`)
    }
  }

  /** A missing or broken cookies file is put back from the copy kept before the last refresh. */
  private restoreIfBroken(cookies: string): void {
    let ok = false
    try { ok = looksLikeCookies(readFileSync(cookies, 'utf8')) } catch { ok = false }
    if (ok) return
    try {
      if (!looksLikeCookies(readFileSync(`${cookies}.bak`, 'utf8'))) return
      copyFileSync(`${cookies}.bak`, cookies)
      chmodSync(cookies, 0o600)
      this.deps.log?.('video cookies check: the cookies file was missing or broken; put back from .bak')
      this.deps.book?.({ severity: 'warn', kind: 'video.cookies.restored', message: 'the YouTube cookies file was missing or broken and was put back from its last good copy' })
    } catch { /* no good copy: the probe says what is wrong */ }
  }

  private load(): Saved | undefined {
    if (this.deps.stateFile === undefined) return undefined
    try {
      const s = JSON.parse(readFileSync(this.deps.stateFile, 'utf8')) as Partial<Saved>
      const states: ProbeState[] = ['ok', 'refused', 'botcheck', 'unknown']
      if (typeof s.at !== 'number' || !states.includes(s.state as ProbeState)) return undefined
      return { at: s.at, state: s.state as ProbeState, why: String(s.why ?? '').slice(0, 200), streak: Number(s.streak) || 0, buzzed: s.buzzed === true }
    } catch { return undefined }
  }

  private save(): void {
    if (this.deps.stateFile === undefined || this.saved === undefined) return
    try {
      mkdirSync(dirname(this.deps.stateFile), { recursive: true })
      const tmp = `${this.deps.stateFile}.tmp`
      writeFileSync(tmp, JSON.stringify(this.saved))
      renameSync(tmp, this.deps.stateFile)
    } catch (error) {
      this.deps.log?.(`video cookies check: state not saved (${(error as NodeJS.ErrnoException).code ?? 'error'})`)
    }
  }

  /** How long until the next check: the daily rhythm across restarts, never sooner than 10 min after start. */
  firstWait(): number {
    const every = this.hours() * 3_600_000
    const due = this.saved === undefined ? 0 : this.saved.at + every - this.now()
    return Math.min(Math.max(every, 10 * 60_000), Math.max(10 * 60_000, due))
  }

  start(): void {
    const hours = this.hours()
    if (hours === 0 || this.timer !== undefined) return
    const every = hours * 3_600_000
    const tick = (wait: number) => {
      this.timer = setTimeout(() => {
        // A video tool is using the cookies: try again in 5 min.
        if (this.deps.busy?.() === true) { tick(5 * 60_000); return }
        void this.check().finally(() => tick(every))
      }, wait)
      this.timer.unref()
    }
    tick(this.firstWait())
  }

  stop(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }
}
