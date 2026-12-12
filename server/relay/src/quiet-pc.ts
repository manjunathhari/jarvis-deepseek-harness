/**
 * J-14: a window command to a PC whose link is open but silent fails at once and says so,
 * instead of after the command's own timeout. The app pings every 15 s, so a PC heard from in
 * the last 30 s (two pings) is not checked at all. A quieter one gets one quick check (a window
 * list, up to 3 s); any frame from it during the check (its ping, an answer to anything) proves
 * the link, as does the list's answer. A phone is never checked.
 */

/** Two missed 15 s pings. */
export const QUIET_PC_MS = 30_000
/** How long the quick check waits. */
export const PC_CHECK_MS = 3_000
const STEP_MS = 100

export interface QuietTarget { phone: boolean; device: string; lastSeen: number }

export interface QuietIo {
  now(): number
  /** Send the quick check; calls `answered` on its reply. Returns a cancel, or undefined if it could not be sent. */
  send(answered: () => void): (() => void) | undefined
  sleep(ms: number): Promise<void>
}

/** Undefined when the command may go; otherwise why it should not. */
export async function quietCheck(t: QuietTarget | undefined, io: QuietIo): Promise<string | undefined> {
  if (t === undefined || t.phone) return undefined
  const start = io.now()
  const quietMs = start - t.lastSeen
  if (quietMs < QUIET_PC_MS) return undefined
  let answered = false
  const cancel = io.send(() => { answered = true })
  // Not sent (the link is closing): the command's own path reports that.
  if (cancel === undefined) return undefined
  try {
    for (let waited = 0; waited < PC_CHECK_MS; waited += STEP_MS) {
      if (answered || t.lastSeen > start) return undefined
      await io.sleep(STEP_MS)
    }
    if (answered || t.lastSeen > start) return undefined
  } finally {
    cancel()
  }
  return `the PC is connected but not answering: nothing heard from it for ${Math.round(quietMs / 1000)} s, and no answer to a quick check in ${PC_CHECK_MS / 1000} s (its app may be frozen or its network stuck). The command was not sent`
}

/** A timeout names the device, its budget and when it was last heard from, so a slow answer and a dead link read differently. */
export function timeoutText(t: QuietTarget, timeoutMs: number, now: number): string {
  const who = t.phone ? 'the phone' : 'the PC'
  return `${who} did not answer in time (${Math.round(timeoutMs / 100) / 10} s; ${who} was last heard from ${Math.max(0, Math.round((now - t.lastSeen) / 1000))} s ago and its link is still open)`
}
