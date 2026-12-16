/**
 * The quick-access rail (docs/quick-rail.md): the buttons on the right of the conversation on
 * the phone and the PC (Morning Room, Jeeves, Board, Errors). Places to go, not things made:
 * the tray on the left is untouched.
 *
 * The server sends one small `rail` frame: where the board and the Errors panel are served
 * (addresses only, read at runtime), the keys of recent new error classes (the device counts
 * the ones it has not seen since it last opened the panel), and how many of Jeeves's ideas
 * wait on a yes or no. A tap on Morning Room or Jeeves comes back as `rail.open`; the relay
 * opens what already exists on the device that tapped (the room, the latest brief) and
 * answers `rail.opened` with the window, so the button can stay selected while it is open.
 *
 * Nothing here opens the board: the board is only ever opened by the user, in a browser.
 */

import { adminRail, type AdminJob, type AdminRail } from './admin-monitor.ts'

export const RAIL_OPEN_PANELS = ['morning', 'jeeves', 'admin'] as const
export type RailOpenPanel = typeof RAIL_OPEN_PANELS[number]

export interface RailFrame {
  v: 1
  type: 'rail'
  /** Sightglass's address, when the page is served. Shown with a copy action; never opened for the user. */
  board?: string
  /** The Errors panel's address, when it is served. The app keeps it and opens it on a tap. */
  errors?: string
  /** Keys of the error classes first seen in the last 14 days, newest first. */
  errorClasses: string[]
  /** Jeeves, when he is on: ideas waiting on the user, and whether a brief exists to show. */
  jeeves?: { undecided: number; brief: boolean }
  /** The admin monitor's job (admin-monitor.ts), when there has been one since the server started. */
  admin?: AdminRail
}

export interface RailOpened {
  v: 1
  type: 'rail.opened'
  panel: RailOpenPanel
  ok: boolean
  windowId?: string
  message?: string
}

export interface RailSources {
  board(): string | undefined
  errors(): string | undefined
  errorClasses(): string[]
  jeeves(): { undecided: number; briefArtifactId?: string } | undefined
  admin?(): { job?: AdminJob; waiting: number; kept?: number } | undefined
}

const MAX_ADDRESS = 512
const ADDRESS = /^https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/

/** An http(s) address with URL-safe characters only, or undefined. */
export function railAddress(a: string | undefined): string | undefined {
  return typeof a === 'string' && a.length <= MAX_ADDRESS && ADDRESS.test(a) ? a : undefined
}

/** The rail frame from what is true now. A source that throws counts as absent. */
export function railFrame(src: RailSources): RailFrame {
  const safe = <T>(f: () => T): T | undefined => { try { return f() } catch { return undefined } }
  const board = railAddress(safe(src.board))
  const errors = railAddress(safe(src.errors))
  const keys = (safe(src.errorClasses) ?? []).filter(k => typeof k === 'string' && /^[a-z0-9]{1,32}$/.test(k)).slice(0, 99)
  const j = safe(src.jeeves)
  const a = src.admin === undefined ? undefined : safe(src.admin)
  const admin = a === undefined ? undefined : adminRail(a.job, a.waiting, a.kept)
  return {
    v: 1, type: 'rail',
    ...(board === undefined ? {} : { board }),
    ...(errors === undefined ? {} : { errors }),
    errorClasses: keys,
    ...(j === undefined ? {} : { jeeves: { undecided: Math.max(0, Math.min(999, Math.floor(j.undecided) || 0)), brief: j.briefArtifactId !== undefined } }),
    ...(admin === undefined ? {} : { admin }),
  }
}

export interface RailOpenHost {
  /** Open (or bring up) the Morning Room on the device that tapped. */
  openRoom(): Promise<{ ok: boolean; windowId?: string; error?: string }>
  /** Show an artefact on the device that tapped; its window id, or undefined. */
  showArtifact(artifactId: string): Promise<string | undefined>
  jeeves(): { undecided: number; briefArtifactId?: string } | undefined
  /** The admin job's answer file (or its request), the current job's or a kept one's, shown on the device that tapped: its window id, or why not. */
  adminAnswer?(job?: string, open?: 'answer' | 'request'): Promise<{ windowId?: string; message?: string }>
}

/** What a tap on Morning Room, Jeeves or the admin's answer opens: what already exists, nothing new. */
export async function railOpen(panel: RailOpenPanel, host: RailOpenHost, pick: { job?: string; open?: 'answer' | 'request' } = {}): Promise<RailOpened> {
  const answer = (ok: boolean, extra: { windowId?: string; message?: string } = {}): RailOpened => ({ v: 1, type: 'rail.opened', panel, ok, ...extra })
  if (panel === 'morning') {
    const r = await host.openRoom()
    return r.ok && r.windowId !== undefined ? answer(true, { windowId: r.windowId }) : answer(false, { message: `The Morning Room did not open${r.error ? ` (${r.error.slice(0, 160)})` : ''}.` })
  }
  if (panel === 'admin') {
    if (host.adminAnswer === undefined) return answer(false, { message: 'The admin monitor is off on this server.' })
    const r = await host.adminAnswer(pick.job, pick.open)
    return r.windowId !== undefined ? answer(true, { windowId: r.windowId }) : answer(false, { message: (r.message ?? "The admin's answer could not be opened.").slice(0, 240) })
  }
  const j = host.jeeves()
  if (j === undefined) return answer(false, { message: 'Jeeves is switched off on this server.' })
  if (j.briefArtifactId === undefined) return answer(false, { message: 'Jeeves has not written a brief yet.' })
  const windowId = await host.showArtifact(j.briefArtifactId)
  return windowId !== undefined ? answer(true, { windowId }) : answer(false, { message: "Jeeves's brief could not be opened." })
}
