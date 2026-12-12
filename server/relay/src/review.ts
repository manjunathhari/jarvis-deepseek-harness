/**
 * The spoken morning review (docs/morning-room.md, phase 2).
 *
 * The script comes from the jarvis-morning service, built by code from the room's cache:
 * segments (weather, most covered, world, India, Bengaluru, a live channel offer), each a
 * few short lines tied to a tile. This runner reads it out line by line:
 *
 * - each line goes to the device as a small turn of its own (origin "room"): the device's
 *   voice reads it, the room's review bar shows it, and the tile it is about lights up;
 * - the device says when it finished a line ("spoken"); if it never does (voice off), a
 *   timer worked out from the words moves on;
 * - skip, back, stop, pause and carry on are handled here, with no model turn, so they act
 *   at once; "more on that" is the one step that asks Dan (a normal turn that reads the
 *   article), and the review carries on after it.
 *
 * No DSH imports here except for the tool, so the runner is unit-tested with fake timers.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Device } from './morning.js'
import type { ReviewAction } from './protocol.js'

export interface ReviewLine { text: string; item?: number | null; title: string; url: string; source: string }
export interface ReviewSegment {
  kind: string; label: string; tile: string; lines: ReviewLine[]; channel: string
  /** Wait for "carry on" after this part (the written brief is read tile by tile). */
  hold?: boolean
}
export interface Review { length: number; segments: ReviewSegment[]; seconds: number; asOf: number }

export type ReviewPhase = 'idle' | 'starting' | 'asking' | 'reading' | 'paused' | 'more' | 'offer'

/** What the runner needs from the relay. */
export interface ReviewHost {
  fetch(device: Device, length: number): Promise<Review>
  /** Open (or refresh) the Morning Room on the device. */
  show(device: Device): Promise<{ ok: boolean; windowId?: string; error?: string }>
  /** Play a channel's live stream in the room. */
  play(channel: string, device: Device): Promise<{ ok: boolean; message: string }>
  /** Read a line out on the device; the request id, or undefined when the device is gone. */
  speak(device: Device, text: string): string | undefined
  /** A focus / review / review_end command for the room window. */
  room(windowId: string, cmd: { action: 'focus' | 'review' | 'review_end'; tile?: string; item?: number; label?: string; step?: number; total?: number; title?: string }): boolean
  /** Ask Dan for more on a headline (a normal turn); resolves when he has answered. */
  more(device: Device, line: ReviewLine): Promise<void>
  /** Stop a turn Dan is in the middle of (the user skipped past "more on that"). */
  cancelTurn(): void
  /** Parts added when the reading reaches the end (the brief's "since seven" additions); asked once per review. */
  late?(): ReviewSegment[]
  log(message: string): void
}

/**
 * Put a spoken part of the user's own into a review, right after the last part of the kinds in
 * `after` (else the start): one part with no tile and no pause. No lines, no part. The seconds
 * estimate grows to match, and the review given is left alone.
 */
export function withPart(review: Review, kind: string, label: string, lines: readonly string[], after: readonly string[]): Review {
  if (lines.length === 0) return review
  const part: ReviewSegment = {
    kind, label, tile: '', channel: '',
    lines: lines.map(text => ({ text, item: null, title: '', url: '', source: '' })),
  }
  let at = -1
  review.segments.forEach((s, i) => { if (after.includes(s.kind)) at = i })
  const segments = [...review.segments]
  segments.splice(at + 1, 0, part)
  const words = lines.reduce((n, l) => n + l.split(/\s+/).length, 0)
  return { ...review, segments, seconds: review.seconds + Math.round(words / 150 * 60 + lines.length * 0.6) }
}

/** The due missions, right after the weather (before the news). */
export function withMissions(review: Review, lines: readonly string[]): Review {
  return withPart(review, 'missions', 'Missions', lines, ['weather'])
}

/** Monday's "what moved" in the Quality loop, after the weather and the missions. */
export function withWeek(review: Review, lines: readonly string[]): Review {
  return withPart(review, 'week', 'The week', lines, ['weather', 'missions'])
}

export interface Timers {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}
const realTimers: Timers = {
  set: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t },
  clear: h => clearTimeout(h as NodeJS.Timeout),
}

/** Pause between lines once the device says it finished one. */
export const GAP_MS = 500
/** How long Dan waits after "shall I begin?" before he starts anyway. */
export const ASK_MS = 10_000
/** How long the closing offer ("shall I put on NDTV?") stays open. */
export const OFFER_MS = 12_000

/** If the device never says it finished a line (voice off), move on after about this long. */
export function lineFallbackMs(text: string): number {
  const words = text.split(/\s+/).filter(Boolean).length
  return Math.round((words / 2.5) * 1000 * 1.3 + 2_500)
}

/**
 * A short spoken command while a review is running ("skip", "go back", "more on that"),
 * or undefined for anything else (which goes to Dan as usual).
 */
export function matchCommand(text: string, phase: ReviewPhase): ReviewAction | 'yes' | 'no' | undefined {
  const t = text.toLowerCase().replace(/[^a-z' ]+/g, ' ').replace(/\b(dan|please|okay dan|hey dan)\b/g, ' ').replace(/\s+/g, ' ').trim()
  if (!t || t.split(' ').length > 6) return undefined
  const is = (...forms: string[]) => forms.includes(t)
  if (is('skip', 'next', 'skip that', 'skip it', 'skip this', 'next one', 'next story', 'move on', 'skip ahead', 'next section')) return 'next'
  if (is('back', 'go back', 'again', 'repeat', 'repeat that', 'say that again', 'previous', 'one more time')) return 'back'
  if (is('stop', 'stop the review', 'stop review', 'enough', "that's enough", 'thats enough', 'end the review', 'end review', 'quit', 'cancel the review', 'stop it')) return 'stop'
  if (is('more', 'more on that', 'tell me more', 'more about that', 'more on this', 'tell me more about that', "what's that about", 'whats that about', 'details', 'go deeper')) return 'more'
  if (is('play that', 'play it', 'put it on', 'play', 'put that on', 'play the channel')) return 'play'
  if (is('pause', 'hold on', 'wait', 'pause the review', 'one moment', 'hang on')) return 'pause'
  if (is('carry on', 'continue', 'resume', 'go on', 'keep going', 'go ahead', 'carry on please')) return 'resume'
  if (phase === 'asking' || phase === 'offer' || phase === 'paused') {
    if (is('yes', 'yeah', 'yep', 'sure', 'ok', 'okay', 'go ahead', 'begin', 'start', 'yes please', 'please do', 'alright', 'all right')) return 'yes'
    if (is('no', 'not now', 'later', 'no thanks', 'no thank you', 'nope', 'not today', 'skip it', 'maybe later')) return 'no'
  }
  return undefined
}

export class ReviewRunner {
  phase: ReviewPhase = 'idle'
  device: Device | undefined
  windowId: string | undefined
  review: Review | undefined
  seg = 0
  line = 0
  /** The request id of the line being read; its "spoken" moves the review on. */
  private waiting: string | undefined
  /** Paused at a part boundary of a tile-by-tile review: "carry on" or "next" reads the part ahead. */
  private held = false
  /** The late parts were asked for (once per review). */
  private extended = false
  private timer: unknown
  private generation = 0

  private readonly host: ReviewHost
  private readonly timers: Timers
  constructor(host: ReviewHost, timers: Timers = realTimers) {
    this.host = host
    this.timers = timers
  }

  get active(): boolean { return this.phase !== 'idle' }

  /**
   * Begin a review on a device. ask: Dan asks first and starts after 10 s unless told not to.
   * quiet: only the room and its Start button. deferred: wait for the current turn to end
   * (Dan called the tool mid-reply) before the first line.
   */
  async start(device: Device, length: number, opts: { ask?: boolean; quiet?: boolean; deferred?: boolean } = {}): Promise<{ ok: boolean; message: string }> {
    if (this.active) this.finish('replaced')
    const gen = ++this.generation
    let review: Review
    try {
      review = await this.host.fetch(device, length)
    } catch (e) {
      return { ok: false, message: `The morning review is not available: ${e instanceof Error ? e.message : String(e)}.` }
    }
    const shown = await this.host.show(device)
    if (gen !== this.generation) return { ok: false, message: 'Another review started.' }
    if (!shown.ok || !shown.windowId) return { ok: false, message: `Could not open the Morning Room: ${shown.error ?? 'the device did not answer'}.` }
    Object.assign(this, { device, windowId: shown.windowId, review, seg: 0, line: 0, held: false, extended: false })
    const minutes = Math.max(1, Math.round(review.seconds / 60))
    const about = `about ${minutes} minute${minutes === 1 ? '' : 's'}, ${review.segments.map(s => s.label).join(', ')}`
    if (opts.quiet) {
      this.phase = 'paused'
      this.bar('Morning review ready', 0, 'Say "start the review", or press Start.')
      return { ok: true, message: `The Morning Room is open with the review ready (${about}).` }
    }
    if (opts.ask) {
      this.phase = 'asking'
      this.bar('Morning review', 0, 'Good morning. Shall I begin your morning review?')
      this.waiting = this.host.speak(device, 'Good morning. Shall I begin your morning review?')
      this.arm(ASK_MS, () => { if (this.phase === 'asking') this.read() })
      return { ok: true, message: `Asked whether to begin (${about}).` }
    }
    if (opts.deferred) {
      this.phase = 'starting'
      return { ok: true, message: `The morning review starts as soon as you finish this reply (${about}). Keep the reply to a few words; the review itself does the talking.` }
    }
    this.read()
    return { ok: true, message: `Started the morning review (${about}).` }
  }

  /** A turn of Dan's ended: a deferred review starts now. */
  turnEnded(): void {
    if (this.phase === 'starting') this.read()
  }

  /** The user asked Dan something else mid-review: hold the review until they say carry on. */
  interrupt(): void {
    if (this.phase === 'reading' || this.phase === 'asking' || this.phase === 'offer' || this.phase === 'more') this.pause()
  }

  /** The device finished saying a line. */
  spoken(requestId: string): void {
    if (requestId !== this.waiting) return
    this.waiting = undefined
    if (this.phase === 'reading') this.arm(GAP_MS, () => this.advance())
  }

  /** A command from the review bar, a short spoken command, or Dan's tool. */
  async command(action: ReviewAction | 'yes' | 'no'): Promise<string> {
    if (!this.active || !this.review) {
      if (action === 'stop') return 'No review is running.'
      return 'No review is running. Start one with morning_review start.'
    }
    switch (action) {
      case 'next':
        if (this.phase === 'more') this.host.cancelTurn()
        if (this.phase === 'asking') { this.read(); return 'Starting.' }
        if (this.held && this.phase === 'paused') { this.held = false; this.read(); return `On to ${this.current()?.label ?? 'the next part'}.` }
        return this.go(this.seg + 1, 0) ? `Skipped to ${this.current()?.label ?? 'the next part'}.` : 'That was the last part.'
      case 'back': {
        if (this.phase === 'more') this.host.cancelTurn()
        const target = this.held && this.phase === 'paused' ? Math.max(0, this.seg - 1) : this.line > 1 || this.phase === 'paused' ? this.seg : Math.max(0, this.seg - 1)
        this.go(target, 0)
        return `Back to ${this.current()?.label ?? 'the start'}.`
      }
      case 'stop':
        if (this.phase === 'more') this.host.cancelTurn()
        this.finish('stopped')
        return 'Stopped the morning review.'
      case 'pause':
        this.pause()
        return 'Paused. Say "carry on" to resume.'
      case 'start':
      case 'resume':
        if (this.phase === 'paused' || this.phase === 'asking' || this.phase === 'starting') { this.read(); return 'Carrying on.' }
        if (this.phase === 'offer') return this.command('yes')
        return 'The review is already running.'
      case 'yes':
        if (this.phase === 'asking' || this.phase === 'paused') { this.read(); return 'Starting.' }
        if (this.phase === 'offer') return this.command('play')
        return 'Carrying on.'
      case 'no':
        if (this.phase === 'asking') { this.finish('declined'); return 'Very good, no review this morning.' }
        this.finish('done')
        return 'That is the morning review.'
      case 'more':
        return this.more()
      case 'play':
        return this.play()
    }
  }

  status(): string {
    if (!this.active || !this.review) return 'No morning review is running.'
    const s = this.current()
    return `Morning review ${this.phase} on the ${this.device}: part ${this.seg + 1} of ${this.review.segments.length} (${s?.label ?? ''}), line ${this.line + 1}.`
  }

  // ── inside ──

  private current(): ReviewSegment | undefined { return this.review?.segments[this.seg] }

  private arm(ms: number, fn: () => void): void {
    this.disarm()
    const gen = this.generation
    this.timer = this.timers.set(() => { this.timer = undefined; if (gen === this.generation) fn() }, ms)
  }
  private disarm(): void {
    if (this.timer !== undefined) this.timers.clear(this.timer)
    this.timer = undefined
  }

  private bar(label: string, step: number, title: string): void {
    if (!this.windowId || !this.review) return
    this.host.room(this.windowId, { action: 'review', label, step, total: this.review.segments.length, title: title.slice(0, 200) })
  }

  private read(): void {
    this.phase = 'reading'
    this.held = false
    this.lateParts(this.seg)
    this.sayCurrent()
  }

  /** On reaching the closing part (or the end), add the late parts in front of it, once. */
  private lateParts(seg: number): void {
    if (!this.review || this.extended || !this.host.late) return
    const at = this.review.segments[seg]
    if (seg < this.review.segments.length && at?.kind !== 'close') return
    this.extended = true
    let extra: ReviewSegment[] = []
    try { extra = this.host.late() } catch (e) { this.host.log(`morning review: late parts failed: ${e instanceof Error ? e.message : String(e)}`) }
    if (extra.length) this.review = { ...this.review, segments: [...this.review.segments.slice(0, seg), ...extra, ...this.review.segments.slice(seg)] }
  }

  /** Jump to a segment and line and read it; false past the end (the review finishes). */
  private go(seg: number, line: number): boolean {
    if (this.review) this.lateParts(seg)
    if (!this.review || seg >= this.review.segments.length) { this.finish('done'); return false }
    this.seg = seg
    this.line = line
    this.read()
    return true
  }

  private sayCurrent(): void {
    const seg = this.current()
    const line = seg?.lines[this.line]
    if (!seg || !line || !this.device || !this.windowId) { this.finish('done'); return }
    if (seg.tile) this.host.room(this.windowId, { action: 'focus', tile: seg.tile, ...(typeof line.item === 'number' ? { item: line.item } : {}) })
    this.bar(seg.label, this.seg + 1, line.text)
    const id = this.host.speak(this.device, line.text)
    if (id === undefined) { this.host.log('morning review: the device went away; stopping'); this.finish('lost'); return }
    this.waiting = id
    this.arm(lineFallbackMs(line.text), () => { this.waiting = undefined; this.advance() })
  }

  private advance(): void {
    if (this.phase !== 'reading' || !this.review) return
    const seg = this.current()!
    if (this.line + 1 < seg.lines.length) { this.line++; this.sayCurrent(); return }
    if (seg.kind === 'close' && seg.channel) {
      this.phase = 'offer'
      this.arm(OFFER_MS, () => { if (this.phase === 'offer') this.finish('done') })
      return
    }
    if (seg.hold && this.seg + 1 < this.review.segments.length) {
      // Tile by tile: stand at the start of the next part until the user says carry on.
      this.seg++
      this.line = 0
      this.pause()
      this.held = true
      this.bar(this.current()?.label ?? 'Morning review', this.seg + 1, `Next: ${this.current()?.label ?? ''}. Say "carry on" when you are ready.`)
      return
    }
    this.go(this.seg + 1, 0)
  }

  private pause(): void {
    if (!this.active) return
    this.held = false
    this.disarm()
    this.waiting = undefined
    this.phase = 'paused'
    const seg = this.current()
    this.bar(seg?.label ?? 'Morning review', this.seg + 1, 'Paused. Say "carry on" to resume.')
  }

  private async more(): Promise<string> {
    const seg = this.current()
    if (!seg || !this.device) return 'No review is running.'
    const line = (seg.lines[this.line]?.url ? seg.lines[this.line] : undefined) ?? seg.lines.find(l => l.url)
    if (!line) return 'There is no article behind that part.'
    this.disarm()
    this.waiting = undefined
    this.phase = 'more'
    const gen = this.generation
    this.bar(seg.label, this.seg + 1, `More on: ${line.title}`)
    try {
      await this.host.more(this.device, line)
    } catch (e) {
      this.host.log(`morning review: more on that failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    // Carry on with the next line, unless the user moved on, paused or stopped meanwhile.
    if (gen === this.generation && this.phase === 'more') {
      this.phase = 'reading'
      this.advance()
    }
    return `Reading more on "${line.title}".`
  }

  private async play(): Promise<string> {
    if (!this.review || !this.device) return 'No review is running.'
    const seg = this.current()
    const channel = seg?.channel || this.review.segments.find(s => s.channel)?.channel
    if (!channel) return 'There is no live channel to put on.'
    const atClose = seg?.kind === 'close'
    const device = this.device
    if (atClose) this.finish('played')
    else this.pause()
    const r = await this.host.play(channel, device)
    return r.message
  }

  private finish(why: string): void {
    this.generation++
    this.disarm()
    this.waiting = undefined
    if (this.windowId && why !== 'replaced') {
      this.host.room(this.windowId, { action: 'review_end' })
    }
    this.host.log(`morning review: ended (${why})`)
    this.phase = 'idle'
    this.review = undefined
  }
}

export const REVIEW_RULES = `Morning review: morning_review start reads the user a short spoken briefing from the Morning Room (weather, the most-covered story, world, India, Bengaluru, then an offer of a live channel), highlighting each tile as it goes. Call it when the user asks for the morning review, the briefing, the news brief, "read me the news" or "catch me up". It is built from the cache and starts as soon as your reply ends: reply in a few words only ("Very good."), never read the news yourself as well. While it runs, the user's short commands (skip, back, stop, more on that, play that, carry on) are handled without you. The written brief pauses after each part and says what is next; "carry on" reads it. When asked for more on a headline during the review, follow the note that comes with the request: for a story of the written brief, answer from its passage and gathered text only and do not open the page (if they lack the exact thing asked, say so plainly and offer one fresh look; read the page only if the user then says yes); otherwise read the article with your reading tool. Give three or four sentences, then stop: the review carries on by itself. morning_schedule shows or changes when the review runs on its own each morning.`

/** Dan's tool for the review. */
export function registerReviewTool(ctx: Context, runner: ReviewRunner, askerDevice: () => Device | undefined): void {
  const result = {
    type: 'object', additionalProperties: false,
    properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
  } as const
  ctx.tools.register(defineTool({
    name: 'morning_review',
    description: 'The spoken morning review: start it (on the device the user is using), or skip, go back, stop, pause, resume, '
      + 'ask for more on the current headline, play the offered live channel, or get its status.',
    parameters: {
      action: { type: 'string', required: true, enum: ['start', 'next', 'back', 'stop', 'pause', 'resume', 'more', 'play', 'status'], description: 'What to do.' },
      length: { type: 'integer', enum: [3, 5, 10], description: 'For start: short (3), standard (5) or full (10). Default: the user\'s setting.' },
    },
    output: { schema: result, render: (_a: unknown, v: { message: string }) => [{ type: 'text' as const, text: v.message }] },
    async execute(args) {
      if (args.action === 'status') return { ok: true, message: runner.status() }
      if (args.action === 'start') {
        const device = askerDevice()
        if (!device) return { ok: false, message: 'No device is connected.' }
        return runner.start(device, args.length ?? defaultLength(), { deferred: true })
      }
      return { ok: true, message: await runner.command(args.action as ReviewAction) }
    },
  }))
}

let lengthSetting = 10
/** The user's chosen length (Settings > Morning), used when Dan does not name one. */
export function defaultLength(): number { return lengthSetting }
export function setDefaultLength(n: number): void { lengthSetting = n }
