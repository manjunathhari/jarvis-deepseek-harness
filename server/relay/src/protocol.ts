/** Jarvis relay wire protocol v1. See docs/relay-protocol.md. */

import type { ActionChip } from './actions.ts'
import type { Where } from './place.ts'
import type { NotifyKind } from './notifications.ts'
import type { Tray, TrayConversation, TrayKind } from './conversations.ts'
import type { TrayFound } from './tray-search.ts'
import type { KeptJob } from './admin-jobs.ts'
import { RAIL_OPEN_PANELS, type RailFrame, type RailOpened, type RailOpenPanel } from './rail.ts'
import { parseListenReport, type ListenReport } from './voice-listen.ts'
import type { DocKind } from './documents.ts'
import type { FileChip } from './uploads.ts'

export const PROTOCOL_VERSION = 1 as const

export type ApprovalAnswer = 'allowed-once' | 'rejected'

export type ClientFrame =
  | { v: 1; type: 'say'; requestId: string; text: string; sentAt?: number; via?: 'voice' | 'text'; screen?: Screen; clock?: Clock; where?: Where; files?: string[] }
  /** A file from the message box (docs/uploads.md): its name and size, then its bytes in chunks. */
  | { v: 1; type: 'upload.start'; uploadId: string; name: string; mime: string; size: number }
  | { v: 1; type: 'upload.chunk'; uploadId: string; seq: number; data: string; last?: boolean }
  | { v: 1; type: 'upload.cancel'; uploadId: string }
  | { v: 1; type: 'settings.set'; voiceModel?: string; textModel?: string; persona?: string }
  | { v: 1; type: 'cancel'; requestId: string }
  | { v: 1; type: 'approval.answer'; approvalId: string; outcome: ApprovalAnswer }
  | { v: 1; type: 'window.ack'; windowId: string; ok: boolean; error?: string }
  | { v: 1; type: 'window.closed'; windowId: string }
  /** The phone app received a `notify` frame; the relay stops sending it (docs/notifications.md). */
  | { v: 1; type: 'notify.ack'; id: string }
  | { v: 1; type: 'client.hello'; platform: string; build: string; commit: string; windowKinds: string[]; notifyKinds: string[] }
  | { v: 1; type: 'desk.result'; requestId: string; ok: boolean; error?: string; data?: Record<string, unknown> }
  | { v: 1; type: 'fs.result'; requestId: string; ok: boolean; error?: string; data?: Record<string, unknown> }
  | { v: 1; type: 'ping'; at?: number }
  | { v: 1; type: 'helper.cancel'; helperId: string }
  | ({ v: 1; type: 'jeeves.set' } & JeevesChange)
  | ({ v: 1; type: 'morning.set'; removeChannel?: string } & MorningChange)
  | ({ v: 1; type: 'reminders.set' } & RemindersChange)
  /** The device finished saying a line of the morning review (its voice queue ran dry). */
  | { v: 1; type: 'spoken'; requestId: string }
  /** The chat lines after `afterSeq` (or the newest `limit`), and what is waiting for the user. */
  | { v: 1; type: 'history.get'; afterSeq?: number; limit?: number; conversationId?: string }
  /** The artefact tray (docs/conversations.md): only the user's taps send these. */
  | { v: 1; type: 'tray.do'; action: TrayAction; conversationId?: string; artifactId?: string; title?: string; query?: string; kind?: TrayKind; month?: string; hours?: number; topic?: string; topics?: string[] }
  /** The quick-access rail (docs/quick-rail.md): the user tapped Morning Room or Jeeves. */
  | { v: 1; type: 'rail.open'; panel: RailOpenPanel; job?: string; open?: 'answer' | 'request' }
  /** The admin's past jobs for the shield's Jobs tab (docs/admin-monitor.md): a search, a filter, how many. */
  | { v: 1; type: 'admin.jobs'; query?: string; filter?: 'answered' | 'failed' | 'week'; limit?: number }
  /** Errors the device kept (a crash, a page error, a refused link), sent when the link is up (docs/errors.md). */
  | { v: 1; type: 'errors.report'; entries: DeviceError[] }
  /** The PC app turned agent-desktop on (with its version) or off (docs/pc-control.md). */
  | { v: 1; type: 'pc.control'; on: boolean; version?: string; reason?: string }
  /** The PC's answer to one pc.call: agent-desktop's answer as the PC trimmed it, or why not. */
  | { v: 1; type: 'pc.result'; requestId: string; ok: boolean; error?: string; text?: string }
  /** The phone's app helper (DanHands) on with the names in Dan's apps, or off (docs/phone-hands.md). */
  | { v: 1; type: 'phone.control'; on: boolean; apps?: string[]; reason?: string }
  /** The phone's answer to one phone.call: what the helper read, trimmed on the phone, or why not. */
  | { v: 1; type: 'phone.result'; requestId: string; ok: boolean; error?: string; text?: string }
  /** The device's listening changed (asleep or awake, docs/voice-sleep.md), or it answers a voice.listen (requestId). */
  | ({ v: 1; type: 'voice.state' } & ListenReport)
  | RoomEventFrame

export const TRAY_ACTIONS = ['get', 'new', 'open', 'rename', 'delete', 'restore', 'show', 'search', 'month', 'gap', 'pin', 'unpin', 'archive', 'unarchive', 'archived', 'topic', 'topics', 'star', 'unstar'] as const
/** What the tray's search can be narrowed to. */
export const TRAY_FIND_KINDS = ['app', 'document', 'picture', 'diagram', 'code', 'note'] as const
export type TrayAction = typeof TRAY_ACTIONS[number]

export const ERROR_SEVERITIES = ['debug', 'info', 'warn', 'error', 'fatal'] as const
/** One error a device kept; it forgets it when the relay answers errors.ack with its id. */
export interface DeviceError {
  id: string; at: number; severity: typeof ERROR_SEVERITIES[number]; kind: string; message: string; detail?: string; version?: string
}

/** A change to Jeeves's settings from the orb's or phone's Settings panel. */
export interface JeevesChange {
  meetingTime?: string
  budgetMinutes?: number
  budgetUsd?: number
  topics?: Record<string, boolean>
  scorecardDay?: number
  paused?: boolean
  timeZone?: string
}

/** A change to the morning review's schedule from the Settings panel. */
export interface MorningChange {
  /** "HH:MM", local time. */
  time?: string
  /** 0 = Sunday ... 6 = Saturday. */
  days?: number[]
  length?: number
  /** speak: Dan asks and starts after 10 s; quiet: the room opens with a Start button; off: nothing. */
  mode?: 'speak' | 'quiet' | 'off'
  device?: 'auto' | 'pc' | 'phone'
  /** Local LLM help on or off (the review's headline lines written ahead by the server's small model). */
  localHelp?: boolean
}

/** Reminder settings from the Settings panel. */
export interface RemindersChange {
  /** "HH:MM", local; equal start and end turns quiet hours off. */
  quietStart?: string
  quietEnd?: string
  device?: 'auto' | 'pc' | 'phone'
  mode?: 'speak' | 'show'
}

export const MORNING_MODES = ['speak', 'quiet', 'off'] as const
export const REVIEW_ACTIONS = ['next', 'back', 'stop', 'more', 'play', 'start', 'pause', 'resume'] as const
export type ReviewAction = typeof REVIEW_ACTIONS[number]

export const JEEVES_TOPICS = ['models', 'harness', 'voice', 'memory', 'safety'] as const

/** The Morning Room window reports: it is ready, the player changed, or the user rearranged its tiles. */
export interface RoomEventFrame {
  v: 1; type: 'room.event'; windowId: string; event: 'ready' | 'player' | 'layout' | 'review' | 'play' | 'tiles'
  /** For event tiles (PC): the tiles out in their own windows, and whether the room is a band. */
  out?: string[]; band?: boolean
  /** Which of the room's players (its tile id); none means the first. */
  player?: string
  /** For event review: a button on the review bar. */
  action?: ReviewAction
  state?: string; videoId?: string; title?: string; channel?: string
  volume?: number; muted?: boolean; live?: boolean; error?: number
  layout?: { tiles: Array<{ id: string; type: string; title: string; scope: string; x: number; y: number; w: number; h: number; state: string }> }
}

/**
 * Player commands, plus the morning review's: focus lights up a tile (and one headline in it),
 * review shows the review bar with the line being read, review_end hides it.
 */
export const ROOM_ACTIONS = ['play', 'cue', 'pause', 'resume', 'stop', 'mute', 'unmute', 'volume', 'offer', 'focus', 'review', 'review_end', 'popout', 'popout_all', 'gather'] as const
/** The room's players are tiles with these ids (a cue shows a video that starts on a tap). */
export const ROOM_PLAYER_IDS = ['t-player', 't-player-2', 't-player-3'] as const
export type RoomAction = typeof ROOM_ACTIONS[number]

/** The asking device's screen, in CSS px (the phone sends it with every request). */
export interface Screen { width: number; height: number; orientation: 'portrait' | 'landscape' }

/** Read an optional screen description; anything odd is dropped rather than refused. */
export function parseScreen(value: unknown): Screen | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const s = value as Record<string, unknown>
  const size = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 20_000
  if (!size(s.width) || !size(s.height)) return undefined
  const orientation = s.orientation === 'landscape' || s.orientation === 'portrait'
    ? s.orientation
    : (s.width as number) > (s.height as number) ? 'landscape' : 'portrait'
  return { width: s.width as number, height: s.height as number, orientation }
}

/** The device's own clock: local time to the minute and its IANA time zone. */
export interface Clock { local: string; tz: string }

export function parseClock(value: unknown): Clock | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const c = value as Record<string, unknown>
  if (typeof c.local !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(c.local)) return undefined
  if (typeof c.tz !== 'string' || c.tz.length > 64 || !/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/.test(c.tz)) return undefined
  return { local: c.local, tz: c.tz }
}

/** Where the device is: off, rounded coordinates (city or precise), or a town the user typed. */
export function parseWhere(value: unknown): Where | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const w = value as Record<string, unknown>
  if (w.mode === 'off') return { mode: 'off' }
  if (w.mode === 'set') {
    if (typeof w.city !== 'string') return undefined
    const city = w.city.replace(/[\[\]\r\n\t]/g, ' ').trim().slice(0, 80)
    return city ? { mode: 'set', city } : undefined
  }
  if (w.mode === 'city' || w.mode === 'precise') {
    const lat = w.lat, lon = w.lon
    if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon)) return undefined
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return undefined
    return { mode: w.mode, lat, lon }
  }
  return undefined
}


export type TurnStatus = 'completed' | 'cancelled' | 'failed'

/** One line of the chat as the devices show it (chat-log.ts). */
export interface HistoryLine {
  seq: number; id: string; who: 'me' | 'dan'; text: string; at: number; device: string
  status?: 'cancelled' | 'failed'; origin?: 'helper'
  /** What Dan did in that reply besides artefacts (actions.ts), for its chips. */
  actions?: ActionChip[]
  /** The user's lines only: the files they attached (names, no bytes). */
  files?: FileChip[]
}

/**
 * Something still waiting when the device (re)connects: Dan's reply that is still being
 * written for this device, or an Alfred job that needs the user (a question, or a plan to approve).
 */
export type PendingItem =
  | { kind: 'reply'; requestId: string; text: string }
  | { kind: 'alfred'; id: string; text: string }

/** note = plain text; web = a page from Dan's browser (screenshot, address, text); artifact = the artifact panel. */
/** Every window kind the harness can send (the gate allows the same list). */
export const WINDOW_KINDS = ['note', 'web', 'artifact', 'morning', 'work'] as const
export type WindowKind = typeof WINDOW_KINDS[number]
/** Kinds the harness sends to the PC only (the app's lib.rs keeps the same rule for the phone). */
export const PC_ONLY_KINDS: readonly WindowKind[] = ['work']

/** What an artifact can be (artifacts.ts; the app renders each in a sandboxed frame). */
export const ARTIFACT_TYPES = ['html', 'react', 'markdown', 'svg', 'mermaid', 'code'] as const
export type ArtifactType = typeof ARTIFACT_TYPES[number]

/** An artifact window's details: `content` carries the latest version, `older` earlier ones. */
export interface ArtifactOpen {
  artifactId: string; type: ArtifactType; version: number; language?: string
  older?: Array<{ version: number; content: string }>
}

/** Text styling for a note window. */
export interface NoteStyle { fontSize?: number; monospace?: boolean; wrap?: boolean }

/** Window-manager commands the PC carries out on Jarvis's own windows. */
export const DESK_OPS = ['move', 'resize', 'snap', 'state', 'focus', 'arrange', 'list', 'screens'] as const
export type DeskOp = typeof DESK_OPS[number]

/** Dan's folder on the PC (docs/pc-folder.md). The PC checks and runs these. */
export const FS_READ_OPS = ['list', 'read', 'search', 'info'] as const
export const FS_CHANGE_OPS = ['write', 'append', 'save', 'move', 'copy', 'delete', 'mkdir'] as const
/** Sync between the PC's and the phone's folders (relay sync.ts); each device runs them only with its own sync switch on. */
export const FS_SYNC_OPS = ['sync_manifest', 'sync_get', 'sync_put', 'sync_mkdir', 'sync_delete', 'sync_rename', 'sync_base'] as const
export type FsOp = typeof FS_READ_OPS[number] | typeof FS_CHANGE_OPS[number] | typeof FS_SYNC_OPS[number]

/**
 * A file change, as put on the approval card. The PC keeps its own copy and
 * carries out a change only if it matches one the user said yes to.
 */
export interface FileAction {
  op: typeof FS_CHANGE_OPS[number]; path: string; dst?: string; content?: string
  /** `save` (a whole file from bytes): the bytes' SHA-256 and size go on the card, the bytes only in the command. */
  sha256?: string; bytes?: number
}

export interface HelperBadge {
  id: string; role: 'researcher' | 'writer' | 'builder' | 'files' | 'scholar'; task: string
  state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; note: string; elapsedS: number
}

export type ServerFrame =
  | { v: 1; type: 'ready'; relayVersion: string; dshVersion: string; sessionId: string; model: string }
  /**
   * origin helper: Dan speaks up unasked because a helper finished (the device did not send a say).
   * origin room: a line of the morning review, read out by the device's voice and shown on the
   * room's review bar rather than in the chat.
   */
  | { v: 1; type: 'turn.start'; requestId: string; origin?: 'helper' | 'room' }
  | { v: 1; type: 'text'; requestId: string; delta: string }
  | {
    v: 1; type: 'turn.end'; requestId: string; status: TurnStatus
    error?: { code: string; message: string }
    timings: { received: number; firstText: number | null; total: number }
  }
  | { v: 1; type: 'approval.request'; approvalId: string; toolName: string; reason: string; expiresAt: number; action?: FileAction; helperId?: string }
  | { v: 1; type: 'approval.closed'; approvalId: string; outcome: string }
  | {
    v: 1; type: 'window.open'; windowId: string; kind: WindowKind; title: string; content: string; style?: NoteStyle
    /** Web windows: the page's address and a screenshot as a data:image/jpeg or image/png URL. */
    url?: string; image?: string
    /** Artifact windows (kind artifact). */
    artifact?: ArtifactOpen
    /** Morning Room windows (kind morning): the room's snapshot (layout, weather, news, channels). */
    room?: Record<string, unknown>
    /** The Work window (kind work): brain, view and panels (work.ts snapshot). */
    work?: Record<string, unknown>
  }
  | {
    v: 1; type: 'window.update'; windowId: string; title?: string; content?: string; style?: NoteStyle; url?: string; image?: string
    /** Artifact windows: `content` is this new version. */
    artifact?: { version: number }
    /** Morning Room windows: the parts of the snapshot that changed (e.g. just the layout). */
    room?: Record<string, unknown>
    /** The Work window: a fresh snapshot. */
    work?: Record<string, unknown>
  }
  /** What the Work window shows (Dan's work_view). */
  | { v: 1; type: 'work.cmd'; windowId: string; action: 'view'; view: Record<string, unknown>; fit?: boolean }
  /** A player command for a Morning Room window ("offer" shows an Open on YouTube button instead). */
  | {
    v: 1; type: 'room.cmd'; windowId: string; action: RoomAction
    videoId?: string; title?: string; channel?: string; live?: boolean; volume?: number; muted?: boolean
    /** Which player (a tile id); none means the first, which is all an older app has. */
    player?: string
    /** focus: the tile id and the headline's place in it. review: the bar's label and step. */
    tile?: string; item?: number; label?: string; step?: number; total?: number
  }
  | { v: 1; type: 'desk.command'; requestId: string; op: DeskOp; args: Record<string, unknown> }
  /** actor: set when a helper sent it ("Helper h1 (files)"), for the PC's audit log. */
  | { v: 1; type: 'fs.command'; requestId: string; op: FsOp; args: Record<string, unknown>; approvalId?: string; actor?: string }
  /** One step for agent-desktop on the PC (pc-control.ts); the PC's guard checks it again. */
  | { v: 1; type: 'pc.call'; requestId: string; tool: string; args: Record<string, unknown> }
  | { v: 1; type: 'phone.call'; requestId: string; tool: 'apps' | 'look' | 'open' | 'tap' | 'type' | 'scroll' | 'back' | 'press' | 'run'; args: { app?: string; ref?: number; text?: string; dir?: 'up' | 'down'; note?: string; steps?: { do: 'tap' | 'type' | 'scroll' | 'back'; ref?: number; find?: string; text?: string; dir?: 'up' | 'down'; expect?: string }[] } }
  /** Dan's helpers for the orb's badges: the ones working, and those that finished in the last minute. */
  | { v: 1; type: 'helpers'; helpers: HelperBadge[] }
  /** Answer to history.get: lines in order; reset when the device's afterSeq was unknown here. */
  | { v: 1; type: 'history'; lines: HistoryLine[]; latestSeq: number; reset: boolean; pending: PendingItem[]; conversationId?: string }
  /** The current conversation's tray, and the earlier conversations (conversations.ts). */
  | ({ v: 1; type: 'tray' } & Tray)
  /** Answer to tray.do search: what matched (tray-search.ts). */
  | ({ v: 1; type: 'tray.found' } & TrayFound)
  /** Answer to tray.do month: that month's earlier conversations, newest first. */
  | { v: 1; type: 'tray.month'; month: string; conversations: TrayConversation[] }
  /** Answer to tray.do archived: the Archive's conversations, newest first. */
  | { v: 1; type: 'tray.archived'; conversations: TrayConversation[] }
  /** A reply's action chips so far (actions.ts): sent each time one is added. */
  | { v: 1; type: 'actions'; requestId: string; actions: ActionChip[] }
  /** The quick-access rail's addresses and badges, and the answer to a rail.open (rail.ts). */
  | RailFrame
  | RailOpened
  /** The shield's Jobs tab (docs/admin-monitor.md): kept jobs, names, times and counts only. */
  | { v: 1; type: 'admin.jobs'; query: string; filter?: 'answered' | 'failed' | 'week'; total: number; matched: number; jobs: KeptJob[] }
  | { v: 1; type: 'window.close'; windowId: string }
  /** Dan asks the device to sleep or wake its listening (voice_listen); it answers with voice.state and the same requestId. */
  | { v: 1; type: 'voice.listen'; requestId: string; action: 'sleep' | 'wake'; minutes?: number }
  /** A holding line is due on this request's device (hold-line.ts): its number only, the device has the words. */
  | { v: 1; type: 'hold'; requestId: string; n: number }
  /** A file the device sent was kept in the library (or refused, with why). */
  | { v: 1; type: 'upload.done'; uploadId: string; ok: boolean; error?: string; kind?: DocKind; docId?: string }
  /** The error book kept these entries of an errors.report: the device may forget them. */
  | { v: 1; type: 'errors.ack'; ids: string[] }
  /** activeRequestId: the reply Dan is busy with, so any device can stop it (cancel with that id). */
  | { v: 1; type: 'busy'; requestId: string; activeRequestId?: string }
  | { v: 1; type: 'error'; code: string; message: string; requestId?: string }
  | { v: 1; type: 'pong'; at: number }
  | {
    v: 1; type: 'settings'; voiceModel: string; textModel: string; persona: string; personaIsDefault: boolean
    models: Array<{ id: string; label: string }>
    /** The admin screen's signed-in link (changes on every restart); absent when there is no web admin. */
    adminUrl?: string
  }
  /** Jeeves's settings, and when he meets next (local time). */
  | {
    v: 1; type: 'jeeves'; meetingTime: string; budgetMinutes: number; budgetUsd: number; topics: Record<string, boolean>
    scorecardDay: number; paused: boolean; timeZone: string; zone: string; next?: string; last?: string
  }

  /** Reminder settings, for the Settings panel. */
  | { v: 1; type: 'reminders'; quietStart: string; quietEnd: string; device: 'auto' | 'pc' | 'phone'; mode: 'speak' | 'show'; zone: string }
  /** Reminders coming due, for the phone's notification (the note window is sent too). */
  | { v: 1; type: 'reminder'; items: Array<{ id: number; kind: 'reminder' | 'todo'; time: string; text: string; late?: string }> }
  /**
   * A buzz for the phone (docs/notifications.md): an approval card waiting, Alfred needing the
   * user, Jeeves's brief, a helper with a result, a new fatal error class. Plain short lines;
   * the gate checks them again. `id` repeats when the record is sent again after a reconnect,
   * so the app shows it once. `tag` is the record's key: the app posts under it, so a card's
   * buzz ("approval:<id>") can be cleared from the shade on approval.closed.
   */
  | { v: 1; type: 'notify'; id: string; tag: string; kind: NotifyKind; title: string; lines: string[]; at: number; urgent: boolean }

  /** The morning review's schedule, and when it runs next (local time). */
  | {
    v: 1; type: 'morning'; time: string; days: number[]; length: number; mode: 'speak' | 'quiet' | 'off'
    device: 'auto' | 'pc' | 'phone'; zone: string; next?: string; active: boolean
    /** Local LLM help: the switch, and one plain line on how it is doing. */
    localHelp: boolean; localHelpNote?: string
    /** The room's YouTube channels, for Settings (the user's own can be removed, built-ins hidden). */
    channels?: Array<{ key: string; name: string; mine: boolean }>
  }

const MAX_TEXT = 8_000
const MAX_PERSONA = 8_000
const MAX_MODEL_ID = 80
const MAX_ID = 128

function str(value: unknown, max = MAX_ID): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

/**
 * Validate one client frame. Anything malformed throws, so the caller can
 * answer with a protocol error instead of acting on it.
 */
export function parseClientFrame(raw: string): ClientFrame {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('frame is not JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('frame is not an object')
  const f = value as Record<string, unknown>
  if (f.v !== 1) throw new Error('unsupported protocol version')
  switch (f.type) {
    case 'say': {
      const files = f.files === undefined ? undefined : f.files
      if (files !== undefined && (!Array.isArray(files) || files.length === 0 || files.length > 10 || !files.every(x => typeof x === 'string' && /^up-[0-9a-f]{32}$/.test(x)) || new Set(files).size !== files.length)) throw new Error('invalid say files')
      if (!str(f.requestId) || typeof f.text !== 'string' || f.text.length > MAX_TEXT || (f.text.trim() === '' && files === undefined)) throw new Error('invalid say')
      return {
        v: 1, type: 'say', requestId: f.requestId, text: f.text,
        ...(files === undefined ? {} : { files: files as string[] }),
        ...(typeof f.sentAt === 'number' ? { sentAt: f.sentAt } : {}),
        ...(f.via === 'voice' || f.via === 'text' ? { via: f.via } : {}),
        ...(parseScreen(f.screen) === undefined ? {} : { screen: parseScreen(f.screen) }),
        ...(parseClock(f.clock) === undefined ? {} : { clock: parseClock(f.clock) }),
        ...(parseWhere(f.where) === undefined ? {} : { where: parseWhere(f.where) }),
      }
    }
    case 'upload.start':
      if (typeof f.uploadId !== 'string' || !/^up-[0-9a-f]{32}$/.test(f.uploadId) || !str(f.name, 200) || typeof f.mime !== 'string' || f.mime.length > 100
        || typeof f.size !== 'number' || !Number.isInteger(f.size) || f.size < 1 || f.size > 25 * 1024 * 1024) throw new Error('invalid upload.start')
      return { v: 1, type: 'upload.start', uploadId: f.uploadId, name: f.name, mime: f.mime, size: f.size }
    case 'upload.chunk':
      if (typeof f.uploadId !== 'string' || !/^up-[0-9a-f]{32}$/.test(f.uploadId) || typeof f.seq !== 'number' || !Number.isInteger(f.seq) || f.seq < 0 || f.seq >= 1000
        || typeof f.data !== 'string' || f.data.length > 60_000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.data) || (f.last !== undefined && typeof f.last !== 'boolean')) throw new Error('invalid upload.chunk')
      return { v: 1, type: 'upload.chunk', uploadId: f.uploadId, seq: f.seq, data: f.data, ...(f.last === true ? { last: true } : {}) }
    case 'upload.cancel':
      if (typeof f.uploadId !== 'string' || !/^up-[0-9a-f]{32}$/.test(f.uploadId)) throw new Error('invalid upload.cancel')
      return { v: 1, type: 'upload.cancel', uploadId: f.uploadId }
    case 'settings.set': {
      const out: { v: 1; type: 'settings.set'; voiceModel?: string; textModel?: string; persona?: string } = { v: 1, type: 'settings.set' }
      for (const key of ['voiceModel', 'textModel'] as const) {
        if (f[key] === undefined) continue
        if (!str(f[key], MAX_MODEL_ID)) throw new Error('invalid settings.set')
        out[key] = f[key]
      }
      if (f.persona !== undefined) {
        // An empty prompt means "back to the default".
        if (typeof f.persona !== 'string' || f.persona.length > MAX_PERSONA) throw new Error('invalid settings.set')
        out.persona = f.persona
      }
      return out
    }
    case 'cancel':
      if (!str(f.requestId)) throw new Error('invalid cancel')
      return { v: 1, type: 'cancel', requestId: f.requestId }
    case 'approval.answer':
      if (!str(f.approvalId) || (f.outcome !== 'allowed-once' && f.outcome !== 'rejected')) {
        throw new Error('invalid approval.answer')
      }
      return { v: 1, type: 'approval.answer', approvalId: f.approvalId, outcome: f.outcome }
    case 'window.ack':
      if (!str(f.windowId) || typeof f.ok !== 'boolean') throw new Error('invalid window.ack')
      return {
        v: 1, type: 'window.ack', windowId: f.windowId, ok: f.ok,
        ...(typeof f.error === 'string' ? { error: f.error.slice(0, 500) } : {}),
      }
    case 'notify.ack':
      if (!str(f.id)) throw new Error('invalid notify.ack')
      return { v: 1, type: 'notify.ack', id: f.id }
    // The app says which build it is and what it can show, once per link (docs/sightglass.md, "ui").
    case 'client.hello': {
      const name = (x: unknown, max: number) => typeof x === 'string' && x.length > 0 && x.length <= max && /^[A-Za-z0-9._-]+$/.test(x)
      const list = (x: unknown) => Array.isArray(x) && x.length <= 16 && x.every(k => name(k, 32))
      if (!name(f.platform, 20) || !name(f.build, 40) || !name(f.commit, 40) || !list(f.windowKinds) || !(f.notifyKinds === undefined || list(f.notifyKinds))) throw new Error('invalid client.hello')
      return {
        v: 1, type: 'client.hello', platform: f.platform as string, build: f.build as string, commit: f.commit as string,
        windowKinds: [...new Set(f.windowKinds as string[])], notifyKinds: [...new Set((f.notifyKinds as string[] | undefined) ?? [])],
      }
    }
    case 'window.closed':
      if (!str(f.windowId)) throw new Error('invalid window.closed')
      return { v: 1, type: 'window.closed', windowId: f.windowId }
    case 'desk.result':
    case 'fs.result': {
      if (!str(f.requestId) || typeof f.ok !== 'boolean') throw new Error(`invalid ${f.type}`)
      if (f.data !== undefined && (typeof f.data !== 'object' || f.data === null || Array.isArray(f.data))) {
        throw new Error(`invalid ${f.type}`)
      }
      return {
        v: 1, type: f.type, requestId: f.requestId, ok: f.ok,
        ...(typeof f.error === 'string' ? { error: f.error.slice(0, 500) } : {}),
        ...(f.data === undefined ? {} : { data: f.data as Record<string, unknown> }),
      }
    }
    case 'ping':
      return { v: 1, type: 'ping', ...(typeof f.at === 'number' ? { at: f.at } : {}) }
    case 'pc.control': {
      if (typeof f.on !== 'boolean') throw new Error('invalid pc.control')
      if (!f.on) return { v: 1, type: 'pc.control', on: false, ...(typeof f.reason === 'string' ? { reason: f.reason.slice(0, 200) } : {}) }
      if (typeof f.version !== 'string' || !/^[0-9][0-9A-Za-z.+-]{0,30}$/.test(f.version)) throw new Error('invalid pc.control')
      return { v: 1, type: 'pc.control', on: true, version: f.version }
    }
    case 'pc.result': {
      if (!str(f.requestId) || typeof f.ok !== 'boolean') throw new Error('invalid pc.result')
      if (f.text !== undefined && typeof f.text !== 'string') throw new Error('invalid pc.result')
      return {
        v: 1, type: 'pc.result', requestId: f.requestId, ok: f.ok,
        ...(typeof f.error === 'string' ? { error: f.error.slice(0, 500) } : {}),
        ...(typeof f.text === 'string' ? { text: f.text.slice(0, 64 * 1024) } : {}),
      }
    }
    case 'phone.control': {
      if (typeof f.on !== 'boolean') throw new Error('invalid phone.control')
      if (!f.on) return { v: 1, type: 'phone.control', on: false, ...(typeof f.reason === 'string' ? { reason: f.reason.slice(0, 200) } : {}) }
      if (!Array.isArray(f.apps) || f.apps.length > 40 || !f.apps.every(a => typeof a === 'string' && a.trim() !== '' && [...a].length <= 60)) throw new Error('invalid phone.control')
      return { v: 1, type: 'phone.control', on: true, apps: (f.apps as string[]).map(a => a.trim()) }
    }
    case 'phone.result': {
      if (!str(f.requestId) || typeof f.ok !== 'boolean') throw new Error('invalid phone.result')
      if (f.text !== undefined && typeof f.text !== 'string') throw new Error('invalid phone.result')
      return {
        v: 1, type: 'phone.result', requestId: f.requestId, ok: f.ok,
        ...(typeof f.error === 'string' ? { error: f.error.slice(0, 500) } : {}),
        ...(typeof f.text === 'string' ? { text: f.text.slice(0, 64 * 1024) } : {}),
      }
    }
    case 'helper.cancel':
      if (typeof f.helperId !== 'string' || !/^(h\d{1,6}|all)$/.test(f.helperId)) throw new Error('invalid helper.cancel')
      return { v: 1, type: 'helper.cancel', helperId: f.helperId }
    case 'jeeves.set': {
      // Shape only; the relay checks ranges and answers with a readable message.
      const out: { v: 1; type: 'jeeves.set' } & JeevesChange = { v: 1, type: 'jeeves.set' }
      const bad = () => { throw new Error('invalid jeeves.set') }
      for (const k of Object.keys(f)) if (!['v', 'type', 'meetingTime', 'budgetMinutes', 'budgetUsd', 'topics', 'scorecardDay', 'paused', 'timeZone'].includes(k)) bad()
      if (f.meetingTime !== undefined) { if (typeof f.meetingTime !== 'string' || !/^\d{1,2}:\d{2}$/.test(f.meetingTime)) bad(); out.meetingTime = f.meetingTime as string }
      if (f.budgetMinutes !== undefined) { if (!Number.isInteger(f.budgetMinutes)) bad(); out.budgetMinutes = f.budgetMinutes as number }
      if (f.budgetUsd !== undefined) { if (typeof f.budgetUsd !== 'number' || !Number.isFinite(f.budgetUsd)) bad(); out.budgetUsd = f.budgetUsd as number }
      if (f.scorecardDay !== undefined) { if (!Number.isInteger(f.scorecardDay)) bad(); out.scorecardDay = f.scorecardDay as number }
      if (f.paused !== undefined) { if (typeof f.paused !== 'boolean') bad(); out.paused = f.paused as boolean }
      if (f.timeZone !== undefined) { if (typeof f.timeZone !== 'string' || f.timeZone.length > 64) bad(); out.timeZone = f.timeZone as string }
      if (f.topics !== undefined) {
        if (typeof f.topics !== 'object' || f.topics === null || Array.isArray(f.topics)) bad()
        const topics: Record<string, boolean> = {}
        for (const [k, v] of Object.entries(f.topics as Record<string, unknown>)) {
          if (!(JEEVES_TOPICS as readonly string[]).includes(k) || typeof v !== 'boolean') bad()
          topics[k] = v as boolean
        }
        out.topics = topics
      }
      return out
    }
    case 'morning.set': {
      const out: { v: 1; type: 'morning.set'; removeChannel?: string } & MorningChange = { v: 1, type: 'morning.set' }
      const bad = () => { throw new Error('invalid morning.set') }
      for (const k of Object.keys(f)) if (!['v', 'type', 'time', 'days', 'length', 'mode', 'device', 'removeChannel', 'localHelp'].includes(k)) bad()
      if (f.removeChannel !== undefined) { if (typeof f.removeChannel !== 'string' || !/^[a-z0-9:-]{1,32}$/.test(f.removeChannel)) bad(); out.removeChannel = f.removeChannel as string }
      if (f.time !== undefined) { if (typeof f.time !== 'string' || !/^([01]?\d|2[0-3]):[0-5]\d$/.test(f.time)) bad(); out.time = f.time as string }
      if (f.days !== undefined) {
        if (!Array.isArray(f.days) || f.days.length > 7 || !f.days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) bad()
        out.days = [...new Set(f.days as number[])].sort()
      }
      if (f.length !== undefined) { if (![3, 5, 10].includes(f.length as number)) bad(); out.length = f.length as number }
      if (f.mode !== undefined) { if (!(MORNING_MODES as readonly unknown[]).includes(f.mode)) bad(); out.mode = f.mode as MorningChange['mode'] }
      if (f.device !== undefined) { if (!['auto', 'pc', 'phone'].includes(f.device as string)) bad(); out.device = f.device as MorningChange['device'] }
      if (f.localHelp !== undefined) { if (typeof f.localHelp !== 'boolean') bad(); out.localHelp = f.localHelp as boolean }
      return out
    }
    case 'reminders.set': {
      const out: { v: 1; type: 'reminders.set' } & RemindersChange = { v: 1, type: 'reminders.set' }
      const bad = () => { throw new Error('invalid reminders.set') }
      for (const k of Object.keys(f)) if (!['v', 'type', 'quietStart', 'quietEnd', 'device', 'mode'].includes(k)) bad()
      for (const k of ['quietStart', 'quietEnd'] as const) {
        if (f[k] !== undefined) { if (typeof f[k] !== 'string' || !/^([01]?\d|2[0-3]):[0-5]\d$/.test(f[k])) bad(); out[k] = f[k] as string }
      }
      if (f.device !== undefined) { if (!['auto', 'pc', 'phone'].includes(f.device as string)) bad(); out.device = f.device as RemindersChange['device'] }
      if (f.mode !== undefined) { if (!['speak', 'show'].includes(f.mode as string)) bad(); out.mode = f.mode as RemindersChange['mode'] }
      return out
    }
    case 'spoken':
      if (!str(f.requestId)) throw new Error('invalid spoken')
      return { v: 1, type: 'spoken', requestId: f.requestId }
    case 'history.get': {
      const count = (n: unknown, max: number) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= max
      if (f.afterSeq !== undefined && !count(f.afterSeq, Number.MAX_SAFE_INTEGER)) throw new Error('invalid history.get')
      if (f.limit !== undefined && (!count(f.limit, 300) || f.limit === 0)) throw new Error('invalid history.get')
      if (f.conversationId !== undefined && (typeof f.conversationId !== 'string' || !/^c-\d{8}-[a-z0-9]{1,16}$/.test(f.conversationId))) throw new Error('invalid history.get')
      return {
        v: 1, type: 'history.get',
        ...(f.afterSeq === undefined ? {} : { afterSeq: f.afterSeq as number }),
        ...(f.limit === undefined ? {} : { limit: f.limit as number }),
        ...(f.conversationId === undefined ? {} : { conversationId: f.conversationId as string }),
      }
    }
    case 'tray.do': {
      const bad = () => { throw new Error('invalid tray.do') }
      for (const k of Object.keys(f)) if (!['v', 'type', 'action', 'conversationId', 'artifactId', 'title', 'query', 'kind', 'month', 'hours', 'topic', 'topics'].includes(k)) bad()
      if (!(TRAY_ACTIONS as readonly unknown[]).includes(f.action)) bad()
      const action = f.action as TrayAction
      const conv = f.conversationId, art = f.artifactId, title = f.title
      const query = f.query, kind = f.kind, month = f.month, hours = f.hours, topic = f.topic, topics = f.topics
      // A topic name: one line of up to 24 characters ('' clears a conversation's topic).
      const topicOk = (t: unknown) => typeof t === 'string' && [...t].length <= 24 && !/[\u0000-\u001f\u007f]/.test(t)
      if (topic !== undefined && !topicOk(topic)) bad()
      if (topics !== undefined && (!Array.isArray(topics) || topics.length < 1 || topics.length > 12 || !topics.every(t => topicOk(t) && (t as string).trim() !== ''))) bad()
      if (action === 'topic' && topic === undefined) bad()
      if (action === 'topics' && topics === undefined) bad()
      if (['pin', 'unpin', 'archive', 'unarchive', 'topic'].includes(action) && f.conversationId === undefined) bad()
      if ((action === 'star' || action === 'unstar') && f.artifactId === undefined) bad()
      if (query !== undefined && (typeof query !== 'string' || query.length > 200)) bad()
      if (kind !== undefined && !(TRAY_FIND_KINDS as readonly unknown[]).includes(kind)) bad()
      if (month !== undefined && (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))) bad()
      if (hours !== undefined && (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 0 || hours > 24)) bad()
      if (action === 'month' && month === undefined) bad()
      if (action === 'gap' && hours === undefined) bad()
      if (conv !== undefined && (typeof conv !== 'string' || !/^c-\d{8}-[a-z0-9]{1,16}$/.test(conv))) bad()
      // An artefact, or one of Dan's kept notes (notes.ts): both are listed in the tray.
      if (art !== undefined && (typeof art !== 'string' || !/^(art|note)-[a-z0-9]{1,40}$/.test(art))) bad()
      if (title !== undefined && (typeof title !== 'string' || title.length > 200)) bad()
      if ((action === 'open' || action === 'rename') && conv === undefined) bad()
      if (action === 'rename' && title === undefined) bad()
      if ((action === 'delete' || action === 'restore' || action === 'show') && art === undefined) bad()
      return {
        v: 1, type: 'tray.do', action,
        ...(conv === undefined ? {} : { conversationId: conv as string }),
        ...(art === undefined ? {} : { artifactId: art as string }),
        ...(title === undefined ? {} : { title: title as string }),
        ...(query === undefined ? {} : { query: query as string }),
        ...(kind === undefined ? {} : { kind: kind as TrayKind }),
        ...(month === undefined ? {} : { month: month as string }),
        ...(hours === undefined ? {} : { hours: hours as number }),
        ...(topic === undefined ? {} : { topic: topic as string }),
        ...(topics === undefined ? {} : { topics: [...topics as string[]] }),
      }
    }
    case 'rail.open': {
      for (const k of Object.keys(f)) if (!['v', 'type', 'panel', 'job', 'open'].includes(k)) throw new Error('invalid rail.open')
      if (!(RAIL_OPEN_PANELS as readonly unknown[]).includes(f.panel)) throw new Error('invalid rail.open')
      // A past job's answer or request: the admin panel only.
      if ((f.job !== undefined || f.open !== undefined) && f.panel !== 'admin') throw new Error('invalid rail.open')
      if (f.job !== undefined && (typeof f.job !== 'string' || !/^aj-[a-z0-9-]{1,60}$/.test(f.job))) throw new Error('invalid rail.open')
      if (f.open !== undefined && f.open !== 'answer' && f.open !== 'request') throw new Error('invalid rail.open')
      return {
        v: 1, type: 'rail.open', panel: f.panel as RailOpenPanel,
        ...(typeof f.job === 'string' ? { job: f.job } : {}),
        ...(f.open === 'answer' || f.open === 'request' ? { open: f.open } : {}),
      }
    }
    case 'admin.jobs': {
      for (const k of Object.keys(f)) if (!['v', 'type', 'query', 'filter', 'limit'].includes(k)) throw new Error('invalid admin.jobs')
      if (f.query !== undefined && (typeof f.query !== 'string' || f.query.length > 80 || /[\u0000-\u001f]/.test(f.query))) throw new Error('invalid admin.jobs')
      if (f.filter !== undefined && f.filter !== 'answered' && f.filter !== 'failed' && f.filter !== 'week') throw new Error('invalid admin.jobs')
      if (f.limit !== undefined && (!Number.isInteger(f.limit) || (f.limit as number) < 1 || (f.limit as number) > 200)) throw new Error('invalid admin.jobs')
      return {
        v: 1, type: 'admin.jobs',
        ...(typeof f.query === 'string' ? { query: f.query } : {}),
        ...(f.filter === 'answered' || f.filter === 'failed' || f.filter === 'week' ? { filter: f.filter } : {}),
        ...(typeof f.limit === 'number' ? { limit: f.limit } : {}),
      }
    }
    case 'errors.report':
      return { v: 1, type: 'errors.report', entries: parseErrorEntries(f.entries) }
    case 'voice.state': {
      for (const k of Object.keys(f)) if (!['v', 'type', 'asleep', 'voice', 'since', 'until', 'by', 'requestId'].includes(k)) throw new Error('invalid voice.state')
      return { v: 1, type: 'voice.state', ...parseListenReport(f) }
    }
    case 'room.event':
      return parseRoomEvent(f)
    default:
      throw new Error('unknown frame type')
  }
}

/** The same limits as the gate's (server/gate/src/frames.rs). */
function parseErrorEntries(raw: unknown): DeviceError[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) throw new Error('invalid errors.report')
  return raw.map((e: unknown) => {
    if (typeof e !== 'object' || e === null || Array.isArray(e)) throw new Error('invalid errors.report')
    const r = e as Record<string, unknown>
    const ok = str(r.id) && typeof r.at === 'number' && Number.isInteger(r.at) && r.at > 0
      && ERROR_SEVERITIES.includes(r.severity as DeviceError['severity'])
      && typeof r.kind === 'string' && /^[a-z0-9._-]{1,64}$/.test(r.kind)
      && typeof r.message === 'string' && r.message.trim() !== '' && [...r.message].length <= 400
      && (r.detail === undefined || (typeof r.detail === 'string' && [...r.detail].length <= 1000))
      && (r.version === undefined || str(r.version, 40))
    if (!ok) throw new Error('invalid errors.report')
    return {
      id: r.id as string, at: r.at as number, severity: r.severity as DeviceError['severity'], kind: r.kind as string, message: r.message as string,
      ...(r.detail === undefined ? {} : { detail: r.detail as string }), ...(r.version === undefined ? {} : { version: r.version as string }),
    }
  })
}

const PLAYER_STATES = ['idle', 'unstarted', 'playing', 'paused', 'buffering', 'cued', 'ended', 'error']
const TILE_TYPES = ['weather', 'top-story', 'headlines', 'ticker', 'player', 'search']

function parseRoomEvent(f: Record<string, unknown>): RoomEventFrame {
  const bad = () => new Error('invalid room.event')
  if (!str(f.windowId) || (f.event !== 'ready' && f.event !== 'player' && f.event !== 'layout' && f.event !== 'review' && f.event !== 'play' && f.event !== 'tiles')) throw bad()
  const out: RoomEventFrame = { v: 1, type: 'room.event', windowId: f.windowId, event: f.event }
  if (f.event === 'tiles') {
    if (!Array.isArray(f.out) || f.out.length > 24 || !f.out.every(t => typeof t === 'string' && /^[A-Za-z0-9-]{1,40}$/.test(t)) || typeof f.band !== 'boolean') throw bad()
    out.out = f.out as string[]
    out.band = f.band
  } else if (f.out !== undefined || f.band !== undefined) throw bad()
  if (f.event === 'review') {
    if (!(REVIEW_ACTIONS as readonly unknown[]).includes(f.action)) throw bad()
    out.action = f.action as ReviewAction
  } else if (f.action !== undefined) throw bad()
  if (f.state !== undefined) {
    if (typeof f.state !== 'string' || !PLAYER_STATES.includes(f.state)) throw bad()
    out.state = f.state
  }
  if (f.player !== undefined) {
    if (typeof f.player !== 'string' || !(ROOM_PLAYER_IDS as readonly string[]).includes(f.player)) throw bad()
    out.player = f.player
  }
  if (f.videoId !== undefined) {
    if (typeof f.videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(f.videoId)) throw bad()
    out.videoId = f.videoId
  }
  for (const [key, max] of [['title', 200], ['channel', 100]] as const) {
    if (f[key] === undefined) continue
    if (typeof f[key] !== 'string') throw bad()
    out[key] = (f[key] as string).slice(0, max)
  }
  if (f.volume !== undefined) {
    if (!Number.isInteger(f.volume) || (f.volume as number) < 0 || (f.volume as number) > 100) throw bad()
    out.volume = f.volume as number
  }
  for (const key of ['muted', 'live'] as const) {
    if (f[key] === undefined) continue
    if (typeof f[key] !== 'boolean') throw bad()
    out[key] = f[key] as boolean
  }
  if (f.error !== undefined) {
    if (!Number.isInteger(f.error) || (f.error as number) < 0 || (f.error as number) >= 1000) throw bad()
    out.error = f.error as number
  }
  if (f.layout !== undefined) {
    const l = f.layout as { tiles?: unknown }
    if (typeof l !== 'object' || l === null || !Array.isArray(l.tiles) || l.tiles.length > 24) throw bad()
    const tiles = l.tiles.map((raw: unknown) => {
      const t = raw as Record<string, unknown>
      if (typeof t !== 'object' || t === null || !str(t.id, 40) || !/^[A-Za-z0-9-]+$/.test(t.id) || typeof t.type !== 'string' || !TILE_TYPES.includes(t.type)) throw bad()
      const n = (k: string) => {
        const v = t[k]
        if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 200) throw bad()
        return v as number
      }
      const state = t.state === undefined ? 'normal' : t.state
      if (state !== 'normal' && state !== 'expanded' && state !== 'collapsed') throw bad()
      return {
        id: t.id, type: t.type, title: typeof t.title === 'string' ? t.title.slice(0, 40) : '',
        scope: typeof t.scope === 'string' ? t.scope.slice(0, 40) : '', x: n('x'), y: n('y'), w: n('w'), h: n('h'), state,
      }
    })
    out.layout = { tiles }
  }
  // A tap on a search result or a channel in the room: something to play.
  if (f.event === 'play' && out.videoId === undefined && !out.channel) throw bad()
  return out
}
