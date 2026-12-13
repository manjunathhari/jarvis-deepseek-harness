// Which device a window command goes to, and what to do when a window.open times out
// (Jeeves's brief of 13 Dec 2026, J-29 and J-30).
//
// J-29: a window lives on the device that opened it. When that device came back on a new link,
// the window still pointed at the old link, so close_window found "no device" and refused in a
// few hundred ms while the PC was plainly connected. A window now names its device, and a
// command for it goes to that device's live link, never to the other device by guessing.
//
// J-30: an open that times out has often landed anyway (the ack was late). Before calling it a
// failure: look once at the device's window list (the PC can answer that), then send the same
// open once more with the SAME window id. The app refuses a second window with an id it already
// has, so the retry can never make a copy, and that refusal itself says the window is up.

export interface AckLike { ok: boolean; error?: string }

/** The app's answer to a window.open for an id it already shows (app/src-tauri/src/lib.rs). */
export const ALREADY_OPEN = 'a window with that id is already open'

/** A window's device, for a person: "the PC" or "the phone". */
export function deviceWord(phone: boolean): string {
  return phone ? 'the phone' : 'the PC'
}

/** Why a window's own device cannot take a command for it (it has no live link). */
export function staleWindowText(windowId: string, device: string, phone: boolean): string {
  return `window ${windowId} is on ${deviceWord(phone)} (${device}), which has no live link right now, so it is probably stale; it was not sent anywhere else`
}

export type Route<C> = { target: C | undefined } | { error: string }

/**
 * Where a command for a window goes. A window that names its device goes to that device's live
 * link or nowhere (with the reason). A window the relay knows nothing about goes where new
 * windows go (the asking device, else the PC).
 */
export function routeWindow<C>(
  w: { device?: string; phone?: boolean } | undefined,
  windowId: string,
  live: (device: string) => C | undefined,
  fallback: () => C | undefined,
): Route<C> {
  if (w?.device === undefined) return { target: fallback() }
  const target = live(w.device)
  if (target !== undefined) return { target }
  return { error: staleWindowText(windowId, w.device, w.phone === true) }
}

export interface ConfirmSteps {
  /** The device's own window list: true when it shows the window, undefined when it cannot say. */
  probe?: () => Promise<boolean | undefined>
  /** The same open again, same window id. */
  retry: () => Promise<AckLike>
}

export type Confirmed =
  | { ok: true; how: 'listed' | 'retry' | 'already' }
  | { ok: false; error?: string }

/** After a timed-out open: look once, then try once. Never more. */
export async function confirmOpen(steps: ConfirmSteps): Promise<Confirmed> {
  if (steps.probe !== undefined) {
    const seen = await steps.probe().catch(() => undefined)
    if (seen === true) return { ok: true, how: 'listed' }
  }
  const again = await steps.retry().catch((e: unknown) => ({ ok: false, error: String(e) }))
  if (again.ok) return { ok: true, how: 'retry' }
  if (again.error === ALREADY_OPEN) return { ok: true, how: 'already' }
  return { ok: false, ...(again.error === undefined ? {} : { error: again.error }) }
}

/** How every "not confirmed" result starts, so renders and Dan can tell it from a refusal. */
export const NOT_CONFIRMED = 'not confirmed on screen yet'

/**
 * What Dan says when an artifact or web window was not confirmed: it may still be up, look before
 * saying otherwise; showing it again reuses that window. looked: the PC's list was read first.
 */
export function unconfirmedText(error: string | undefined, looked = true): string {
  return `${NOT_CONFIRMED}: ${error ?? 'the device did not answer in time'}, and still nothing after ${looked ? 'one look at its window list and ' : ''}one retry. `
    + 'It may still appear. Check list_windows before saying it is not on screen; showing it again reuses the same window, never a second copy'
}
