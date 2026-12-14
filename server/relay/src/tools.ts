/**
 * Window tools: what the brain calls to open, change and close windows on the
 * PC. Each future window type (news, video, canvas, artifacts) adds a kind here
 * or ships as its own plugin using the same bridge.
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import * as fmt from './format.ts'
import { NOT_CONFIRMED } from './window-route.ts'
import type { DeskOp, NoteStyle, ServerFrame } from './protocol.js'

type WindowFrame = Extract<ServerFrame, { type: 'window.open' | 'window.update' | 'window.close' }>

export interface DeskAnswer {
  ok: boolean
  error?: string
  data?: Record<string, unknown>
  /** Set when the request came from the phone, where windows are full-screen cards and cannot be arranged. */
  onPhone?: boolean
}

/** What arranging tools report on the phone: a calm "nothing to do", not an error to retry. */
export const PHONE_NOTHING_TO_ARRANGE = 'Nothing to do: the user is on the phone, where windows are full-screen cards they swipe through. '
  + 'There is nothing to move, size or arrange there, so do not try again.'

/**
 * A connected device as the relay knows it, handed through code that must not look inside
 * (the room, the rail). Only the relay makes one (from its own client record) and reads it back.
 */
export interface DeviceTarget { readonly __deviceTarget: unique symbol }

export interface WindowBridge {
  connected(): boolean
  /** Whether the PC itself is connected (connected() is any device). Absent: same as connected(). */
  pcConnected?(): boolean
  /** phone: the window is on the phone (the relay's own record), so the PC's list never shows it. */
  openWindows(): Array<{ windowId: string; kind: string; title: string; phone?: boolean }>
  /** The device a new window would go to now (to, else the asker, else the PC); for reusing an id only there. */
  whereNew?(to?: DeviceTarget): string | undefined
  /**
   * to: the device to open a new window on (the relay's own handle for a connected device), when
   * the caller knows it, as a tap on the quick-access rail does. Otherwise the asking device or the PC.
   */
  /**
   * unconfirmed: a window.open that timed out and was still not confirmed after one look at the
   * device's window list and one retry with the same id (J-30): it may still be on screen.
   * already: a window.open for an id the device already shows (it is up, maybe with older content).
   * looked: whether the device's window list was read before the retry (the PC only).
   * device: the device the command went to.
   */
  command(frame: WindowFrame, timeoutMs?: number, to?: DeviceTarget): Promise<{ ok: boolean; error?: string; unconfirmed?: boolean; already?: boolean; looked?: boolean; device?: string }>
  /** Ask the PC's window manager to act on Jarvis's own windows. */
  desk(op: DeskOp, args: Record<string, unknown>, timeoutMs?: number): Promise<DeskAnswer>
  /** Note a window the PC reports that the relay had lost track of. */
  remember(windowId: string, kind: string, title: string): void
}

const MAX_CONTENT = 20_000

const styleParams = {
  fontSize: { type: 'integer', description: 'Text size in px, 10 to 40 (default 15).' },
  monospace: { type: 'boolean', description: 'Fixed-width font, for code or tables.' },
  wrap: { type: 'boolean', description: 'Wrap long lines (default true).' },
} as const

function styleOf(args: { fontSize?: number; monospace?: boolean; wrap?: boolean }): NoteStyle | undefined {
  const style: NoteStyle = {
    ...(args.fontSize === undefined ? {} : { fontSize: Math.min(40, Math.max(10, Math.round(args.fontSize))) }),
    ...(args.monospace === undefined ? {} : { monospace: args.monospace }),
    ...(args.wrap === undefined ? {} : { wrap: args.wrap }),
  }
  return Object.keys(style).length === 0 ? undefined : style
}

/** A Morning Room tile out in its own window on the PC: "<room window>--<tile id>". */
export function isTileWindowId(id: string): boolean {
  return /^w-[A-Za-z0-9-]*?--t-[A-Za-z0-9-]+$/.test(id)
}

const windowIdParam = {
  type: 'string',
  description: 'Id from open_window or list_windows. Omit, or pass "focused", for your window in front.',
} as const

const monitorParam = {
  oneOf: [{ type: 'integer' }, { type: 'string', enum: ['primary'] }],
  description: 'Monitor index from get_screens, or "primary". Default: the window\'s current monitor.',
} as const

const deskResult = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    message: { type: 'string', required: true },
  },
} as const

const deskOutput = {
  schema: deskResult,
  render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
}

function failed(verb: string, windowId: string | undefined, error: string | undefined) {
  const target = windowId === undefined || windowId === 'focused' ? '' : ` ${windowId}`
  return { ok: false, message: `Could not ${verb}${target}: ${error ?? 'unknown error'}.` }
}

/** Drop arguments the model left out, so the PC sees only what was asked. */
function defined(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined))
}

function screenCount(data: unknown): number | undefined {
  const n = (data as { screenCount?: unknown } | undefined)?.screenCount
  return typeof n === 'number' ? n : undefined
}

const windowResult = {
  type: 'object',
  additionalProperties: false,
  properties: {
    windowId: { type: 'string', required: true },
    ok: { type: 'boolean', required: true },
    error: { type: 'string' },
  },
} as const

/** Where Dan's notes are kept (notes.ts), so either device can open them again. */
export interface NoteKeeper {
  opened(windowId: string, title: string, content: string, style?: NoteStyle): void
  updated(windowId: string, change: { title?: string; content?: string; style?: NoteStyle }): void
}

export function registerWindowTools(ctx: Context, bridge: WindowBridge, notes?: NoteKeeper): void {
  // Every window Jarvis has open: what the relay knows plus what the PC reports
  // (the PC keeps its windows if the brain restarts).
  async function allWindowIds(): Promise<string[]> {
    const ids = new Set(bridge.openWindows().map(w => w.windowId))
    if (bridge.pcConnected ? bridge.pcConnected() : bridge.connected()) {
      const answer = await bridge.desk('list', {})
      for (const w of fmt.asWindows(answer.data)) {
        ids.add(w.windowId)
        // Known from now on, as the PC's: a close for it goes to the PC, never to the phone.
        if (!isTileWindowId(w.windowId)) bridge.remember(w.windowId, 'note', w.title)
      }
    }
    return [...ids]
  }

  ctx.tools.register(defineTool({
    name: 'open_window',
    description: 'Open a new window on the device the user is using (a desktop window on the PC, a swipeable full-screen card on the phone) and show content in it. '
      + 'Use it whenever the answer is longer than two sentences, is a list, or the user asks to see something. '
      + 'Keep your spoken reply short and put the detail in the window. '
      + 'Kind "note" shows plain text (line breaks kept). Put anything the user may want to copy (a prompt, code, a command, an address) in its own ``` block: the phone shows a copy button on each block. '
      + 'Returns the windowId to update or close it later.',
    parameters: {
      kind: { type: 'string', required: true, enum: ['note'], description: 'Window type: "note". For an app, chart, formatted document, diagram or code, use open_artifact instead.' },
      title: { type: 'string', required: true, description: 'Short window title, at most 60 characters.' },
      content: { type: 'string', required: true, description: 'Text to show in the window.' },
      ...styleParams,
    },
    output: {
      schema: windowResult,
      render: (args, value) => [{
        type: 'text',
        text: value.ok ? `Opened window ${value.windowId} ("${args.title}").`
          : value.error?.startsWith(NOT_CONFIRMED) ? `Window ${value.windowId}: ${value.error}` : `Could not open the window: ${value.error ?? 'unknown error'}`,
      }],
    },
    async execute(args) {
      const windowId = `w-${randomUUID().slice(0, 8)}`
      const title = args.title.slice(0, 60), content = args.content.slice(0, MAX_CONTENT), style = styleOf(args)
      const result = await bridge.command({
        v: 1, type: 'window.open', windowId, kind: 'note', title, content,
        ...(style === undefined ? {} : { style }),
      })
      // Kept whether or not this device showed it: the tray and the reply's chip open it on either device.
      try { notes?.opened(windowId, title, content, style) } catch { /* keeping is best effort */ }
      if (result.ok) return { windowId, ok: true }
      // M3 (review of PR 169): a note window is never reopened under its id, so the advice is update_window, not open again.
      if (result.unconfirmed) return { windowId, ok: false, error: `${NOT_CONFIRMED}: ${result.error ?? 'the device did not answer in time'}. It may still appear. Check list_windows; to change it, use update_window on ${windowId}. A new open_window makes a second window.` }
      return { windowId, ok: false, error: result.error ?? 'unknown error' }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'update_window',
    description: 'Replace the title, content or text style of a window already open on the user\'s PC.',
    parameters: {
      windowId: { type: 'string', required: true, description: 'Id returned by open_window.' },
      title: { type: 'string', description: 'New title.' },
      content: { type: 'string', description: 'New content.' },
      ...styleParams,
    },
    output: {
      schema: windowResult,
      render: (_args, value) => [{ type: 'text', text: value.ok ? `Updated ${value.windowId}.` : `Could not update: ${value.error ?? 'unknown error'}` }],
    },
    async execute(args) {
      if (bridge.openWindows().some(w => w.windowId === args.windowId && w.kind === 'artifact')) {
        return { windowId: args.windowId, ok: false, error: 'that window is an artifact: revise it with update_artifact' }
      }
      const result = await bridge.command({
        v: 1, type: 'window.update', windowId: args.windowId,
        ...(args.title === undefined ? {} : { title: args.title.slice(0, 60) }),
        ...(args.content === undefined ? {} : { content: args.content.slice(0, MAX_CONTENT) }),
        ...(styleOf(args) === undefined ? {} : { style: styleOf(args) }),
      })
      if (result.ok) {
        try {
          notes?.updated(args.windowId, {
            ...(args.title === undefined ? {} : { title: args.title.slice(0, 60) }),
            ...(args.content === undefined ? {} : { content: args.content.slice(0, MAX_CONTENT) }),
            ...(styleOf(args) === undefined ? {} : { style: styleOf(args)! }),
          })
        } catch { /* keeping is best effort */ }
      }
      return { windowId: args.windowId, ...result }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'close_window',
    description: 'Close a window on the user\'s PC. Use list_windows first if you do not know its id. '
      + 'Pass "all" to clear the screen.',
    parameters: {
      windowId: { type: 'string', required: true, description: 'Id returned by open_window, or "all".' },
    },
    output: {
      schema: windowResult,
      render: (_args, value) => [{ type: 'text', text: value.ok ? `Closed ${value.windowId}.` : value.error?.startsWith('Closed ') ? value.error : `Could not close: ${value.error ?? 'unknown error'}` }],
    },
    async execute(args) {
      // A window the relay does not know is looked up on the PC first, so its close goes there
      // and not to the phone (which would answer ok for a window it does not have).
      if (args.windowId !== 'all' && !bridge.openWindows().some(w => w.windowId === args.windowId)) await allWindowIds()
      const ids = args.windowId === 'all' ? await allWindowIds() : [args.windowId]
      // "all" tries every window, and says which (if any) would not close and why (J-29).
      const failed: string[] = []
      let firstError: string | undefined
      for (const windowId of ids) {
        const result = await bridge.command({ v: 1, type: 'window.close', windowId })
        if (result.ok) continue
        failed.push(windowId)
        firstError ??= result.error
      }
      if (failed.length === 0) return { windowId: args.windowId, ok: true }
      if (ids.length === 1) return { windowId: args.windowId, ok: false, ...(firstError === undefined ? {} : { error: firstError }) }
      return { windowId: args.windowId, ok: false, error: `Closed ${ids.length - failed.length} of ${ids.length} windows; ${failed.join(', ')} did not close (${firstError ?? 'unknown error'}).` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'list_windows',
    description: 'List your windows on the PC: id, title, position and size, state, monitor, and which has focus. '
      + 'Reflects windows the user moved by hand. Morning Room tiles out in their own windows are listed too '
      + '(kind "room tile", id "<room>--<tile>", title "Morning Room · <tile>"): move, resize, snap, focus/pin '
      + 'and minimise them with the window tools like any window.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pcConnected: { type: 'boolean', required: true },
          /** false: the PC is connected but did not answer the list, so the windows are the relay's own record. */
          listed: { type: 'boolean' },
          note: { type: 'string' },
          screenCount: { type: 'integer' },
          windows: {
            type: 'array', required: true,
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                windowId: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                title: { type: 'string', required: true },
                device: { type: 'string' },
                x: { type: 'integer' },
                y: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
                state: { type: 'string' },
                monitor: { type: 'integer' },
                focused: { type: 'boolean' },
                alwaysOnTop: { type: 'boolean' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: !value.pcConnected
          ? `The PC is offline.${value.windows.length > 0 ? ` Last known windows (unverified): ${value.windows.map(w => `${w.windowId} "${w.title}"${w.device === 'phone' ? ' (on the phone)' : ''}`).join(', ')}.` : ''}`
          : value.listed === false
            ? `${value.note ?? 'The PC did not answer the list.'}${value.windows.length > 0 ? ` ${value.windows.map(w => `${w.windowId} "${w.title}"${w.device === 'phone' ? ' (on the phone)' : ''}`).join(', ')}.` : ''}`
            : value.windows.length === 0
              ? 'No windows are open.'
              : value.windows.map(w => w.x === undefined
                ? `${w.windowId}: "${w.title}" (${w.kind})${w.device === 'phone' ? ' on the phone' : ''}`
                : fmt.windowLine(w as fmt.WindowInfo, value.screenCount)).join('\n'),
      }],
    },
    async execute() {
      const row = (w: { windowId: string; kind: string; title: string; phone?: boolean }) =>
        ({ windowId: w.windowId, kind: w.kind, title: w.title, device: w.phone ? 'phone' : 'pc' })
      const known = new Map(bridge.openWindows().map(w => [w.windowId, w]))
      // The phone's windows are the relay's own record (the PC's list never shows them).
      const onPhone = [...known.values()].filter(w => w.phone).map(row)
      // M4 (review of PR 169): "connected" means the PC here, not whichever device asked.
      if (!(bridge.pcConnected ? bridge.pcConnected() : bridge.connected())) return { pcConnected: false, windows: [...known.values()].map(row) }
      const answer = await bridge.desk('list', {})
      if (!answer.ok) {
        return { pcConnected: true, listed: false, note: `The PC is connected but did not answer the window list (${answer.error ?? 'no answer'}), so this is only what I last knew of, unverified:`, windows: [...known.values()].map(row) }
      }
      const windows = fmt.asWindows(answer.data).map((w) => {
        // A Morning Room tile out in its own window ("<room>--<tile>"): placed like any window,
        // but it belongs to its room (closing it brings the tile home), so it is not kept here.
        const tile = isTileWindowId(w.windowId)
        const kind = tile ? 'room tile' : known.get(w.windowId)?.kind ?? 'note'
        if (!tile) bridge.remember(w.windowId, kind, w.title)
        return {
          windowId: w.windowId, kind, title: w.title,
          x: w.x, y: w.y, width: w.width, height: w.height,
          state: w.state, monitor: w.monitor, focused: w.focused, alwaysOnTop: w.alwaysOnTop,
        }
      })
      const count = screenCount(answer.data)
      return { pcConnected: true, listed: true, ...(count === undefined ? {} : { screenCount: count }), windows: [...windows, ...onPhone] }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'move_window',
    description: 'Move one of your windows to x/y (logical px from the top-left of the monitor\'s work area, above the taskbar) '
      + 'or to a named position. Corners and center keep the size; halves fill that half.',
    parameters: {
      windowId: windowIdParam,
      position: {
        type: 'string',
        enum: ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center', 'left-half', 'right-half', 'top-half', 'bottom-half'],
        description: 'Named position. Use instead of x/y.',
      },
      x: { type: 'integer', description: 'Left edge in logical px.' },
      y: { type: 'integer', description: 'Top edge in logical px.' },
      monitor: monitorParam,
    },
    output: deskOutput,
    async execute(args) {
      const answer = await bridge.desk('move', defined(args))
      if (answer.onPhone) return { ok: true, message: PHONE_NOTHING_TO_ARRANGE }
      const w = fmt.asWindow(answer.data)
      if (!answer.ok || w === undefined) return failed('move', args.windowId, answer.error)
      return { ok: true, message: fmt.moved(w, args.position, screenCount(answer.data)) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'resize_window',
    description: 'Resize one of your windows to width x height (logical px) or a preset: small 400x300, medium 640x480, large 960x720, '
      + 'or "bigger"/"smaller" to step from its current size. Keeps the top-left corner and stays on screen.',
    parameters: {
      windowId: windowIdParam,
      preset: { type: 'string', enum: ['small', 'medium', 'large', 'bigger', 'smaller'], description: 'Size preset. Use instead of width/height.' },
      width: { type: 'integer', description: 'Width in logical px (minimum 240).' },
      height: { type: 'integer', description: 'Height in logical px (minimum 160).' },
    },
    output: deskOutput,
    async execute(args) {
      const answer = await bridge.desk('resize', defined(args))
      if (answer.onPhone) return { ok: true, message: PHONE_NOTHING_TO_ARRANGE }
      const w = fmt.asWindow(answer.data)
      if (!answer.ok || w === undefined) return failed('resize', args.windowId, answer.error)
      const preset = (answer.data as { preset?: unknown }).preset
      return { ok: true, message: fmt.resized(w, typeof preset === 'string' ? preset : undefined) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'set_window_state',
    description: 'Minimize, maximize or restore one of your windows ("normal" and "restored" both bring it back to its normal size).',
    parameters: {
      windowId: windowIdParam,
      state: { type: 'string', required: true, enum: ['normal', 'minimized', 'maximized', 'restored'] },
    },
    output: deskOutput,
    async execute(args) {
      const answer = await bridge.desk('state', defined(args))
      if (answer.onPhone) return { ok: true, message: PHONE_NOTHING_TO_ARRANGE }
      const w = fmt.asWindow(answer.data)
      if (!answer.ok || w === undefined) return failed(`set the window to ${args.state}`, args.windowId, answer.error)
      return { ok: true, message: fmt.stateChanged(w) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'focus_window',
    description: 'Bring one of your windows to the front and give it focus. Optionally pin it always on top (or unpin it).',
    parameters: {
      windowId: windowIdParam,
      alwaysOnTop: { type: 'boolean', description: 'true pins the window above others, false unpins it.' },
    },
    output: deskOutput,
    async execute(args) {
      const answer = await bridge.desk('focus', defined(args))
      if (answer.onPhone) return { ok: true, message: PHONE_NOTHING_TO_ARRANGE }
      const w = fmt.asWindow(answer.data)
      if (!answer.ok || w === undefined) return failed('focus', args.windowId, answer.error)
      return { ok: true, message: fmt.focused(w, args.alwaysOnTop) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'snap_window',
    description: 'Snap one of your windows like Windows does: left or right half, a quarter (top-left, top-right, bottom-left, bottom-right), or maximize.',
    parameters: {
      windowId: windowIdParam,
      to: { type: 'string', required: true, enum: ['left', 'right', 'top-left', 'top-right', 'bottom-left', 'bottom-right', 'maximize'] },
      monitor: monitorParam,
    },
    output: deskOutput,
    async execute(args) {
      const answer = await bridge.desk('snap', defined(args))
      if (answer.onPhone) return { ok: true, message: PHONE_NOTHING_TO_ARRANGE }
      const w = fmt.asWindow(answer.data)
      if (!answer.ok || w === undefined) return failed('snap', args.windowId, answer.error)
      return { ok: true, message: fmt.snapped(w, args.to, screenCount(answer.data)) }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'arrange_windows',
    description: 'Arrange every window you have open. tile-vertical = side by side in columns (use for "tile my windows"), '
      + 'tile-horizontal = stacked in rows, grid, or cascade.',
    parameters: {
      layout: { type: 'string', required: true, enum: ['cascade', 'tile-horizontal', 'tile-vertical', 'grid'] },
      monitor: { ...monitorParam, description: 'Monitor index from get_screens, or "primary" (the default).' },
    },
    output: deskOutput,
    async execute(args) {
      const answer = await bridge.desk('arrange', defined(args))
      if (answer.onPhone) return { ok: true, message: PHONE_NOTHING_TO_ARRANGE }
      if (!answer.ok) return failed('arrange the windows', undefined, answer.error)
      const monitor = (answer.data as { monitor?: unknown } | undefined)?.monitor
      const count = screenCount(answer.data)
      return {
        ok: true,
        message: fmt.arranged(fmt.asWindows(answer.data), args.layout, count !== undefined && count > 1 && typeof monitor === 'number' ? monitor : undefined),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'get_screens',
    description: 'List the PC\'s monitors: index, resolution, scaling (DPI) and work area (screen minus taskbar, in logical px).',
    parameters: {},
    output: deskOutput,
    async execute() {
      const answer = await bridge.desk('screens', {})
      if (answer.onPhone) return { ok: true, message: PHONE_NOTHING_TO_ARRANGE }
      if (!answer.ok) return failed('read the screens', undefined, answer.error)
      const screens = fmt.asScreens(answer.data)
      return { ok: true, message: screens.length === 0 ? 'No monitors found.' : screens.map(fmt.screenLine).join('\n') }
    },
  }))

  // Spike check that approvals are enforced in code: the body cannot run
  // unless the user said yes on the orb (or in the web UI when no PC is connected).
  ctx.tools.register(defineTool({
    name: 'protected_test_action',
    description: 'Test action that always needs the user\'s approval first. '
      + 'Use it only when the user asks to test approvals. It changes nothing.',
    parameters: {
      what: { type: 'string', required: true, description: 'One short line describing the pretend action.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { outcome: { type: 'string', required: true } },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.outcome === 'allowed-once' ? 'Approved. The test action ran.' : `Not approved (${value.outcome}). Nothing ran.`,
      }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('protected_test_action needs an agent session')
      const outcome = await ctx.approval.request({
        agent: exec.agent,
        toolName: 'protected_test_action',
        callId: exec.callId,
        reason: `Test: ${args.what.slice(0, 200)}`,
        signal: exec.signal,
      })
      return { outcome }
    },
  }))
}
