/**
 * Dan's pc_* tools (docs/pc-control.md): thin DSH wrappers around PcHands
 * (pc-control.ts), which holds every rule. Cards these tools raise are marked
 * in `PcCards` so the relay shows them on the PC orb only.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { Ask, PcHands, Outcome } from './pc-control.ts'

/** Tool calls whose card belongs on the PC (desktop control). */
export class PcCards {
  private readonly calls = new Set<string>()
  mark(callId: string | undefined): void { if (callId !== undefined) this.calls.add(callId) }
  has(callId: string | undefined): boolean { return callId !== undefined && this.calls.has(callId) }
  clear(callId: string | undefined): void { if (callId !== undefined) this.calls.delete(callId) }
}

const output = {
  schema: {
    type: 'object', additionalProperties: false,
    properties: {
      ok: { type: 'boolean', required: true },
      message: { type: 'string', required: true },
    },
  },
  render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
} as const

type Exec = { agent?: unknown; callId?: unknown; signal?: AbortSignal }

/** The `ask` PcHands uses: one DSH approval for the current tool call, marked for the PC. */
export function pcAsker(ctx: Context, cards: PcCards) {
  type ApprovalRequest = Parameters<typeof ctx.approval.request>[0]
  return (toolName: string, exec: Exec): Ask => async (reason: string, signal?: AbortSignal): Promise<Outcome> => {
    if (exec.agent === undefined) throw new ToolContextUnavailableError(`${toolName} needs an agent session`)
    const callId = exec.callId === undefined ? undefined : String(exec.callId)
    cards.mark(callId)
    try {
      const outcome = await ctx.approval.request({
        agent: exec.agent as ApprovalRequest['agent'], toolName, callId: exec.callId as ApprovalRequest['callId'], reason, signal: signal ?? exec.signal,
      })
      return outcome === 'allowed-once' || outcome === 'rejected' ? outcome : 'cancelled'
    } finally {
      cards.clear(callId)
    }
  }
}

/** Register the tools. `ask(toolName, exec)` asks this call's cards (the relay builds it with pcAsker). */
export function registerPcTools(ctx: Context, pc: PcHands, ask: (toolName: string, exec: Exec) => Ask, apps: readonly string[]): void {
  const appList = apps.join(', ')
  // One desktop job at a time: a snapshot and the click it resolves must not interleave with another.
  let tail: Promise<unknown> = Promise.resolve()
  const one = <T>(job: () => Promise<T>): Promise<T> => {
    const run = tail.then(job, job)
    tail = run.catch(() => undefined)
    return run
  }
  ctx.tools.register(defineTool({
    name: 'pc_look',
    description: 'Look at the user\'s Windows PC: the window in front and its buttons, menus and fields by name. '
      + `Only apps Dan may use are shown (${appList}); other windows are counted, never named. Free, no card.`,
    parameters: {},
    output,
    async execute(_args, exec) { return await one(() => pc.look(exec.signal)) },
  }))

  ctx.tools.register(defineTool({
    name: 'pc_start',
    description: 'Ask the user (one card on the PC orb) to let you use apps on their PC for a task. '
      + `Name the apps (allowed: ${appList}) and say what for. Lasts up to 10 minutes or until pc_done. `
      + 'Needed before pc_open, pc_click, pc_type, pc_keys and pc_scroll.',
    parameters: {
      apps: { type: 'array', items: { type: 'string' }, required: true, description: 'Apps to use, e.g. ["Notepad"].' },
      why: { type: 'string', required: true, description: 'What for, in a few words; shown on the card.' },
      minutes: { type: 'integer', description: 'How long, 1 to 10 (default 10).' },
    },
    output,
    async execute(args, exec) { return await one(() => pc.start(args.apps, args.why, args.minutes, ask('pc_start', exec), exec.signal)) },
  }))

  ctx.tools.register(defineTool({
    name: 'pc_open',
    description: 'Open an app from the session, or bring its window to the front. Returns what is on screen.',
    parameters: { app: { type: 'string', required: true, description: 'One of the session\'s apps.' } },
    output,
    async execute(args, exec) { return await one(() => pc.open(args.app, exec.signal)) },
  }))

  ctx.tools.register(defineTool({
    name: 'pc_click',
    description: 'Click a button, menu or item on the PC by its name from pc_look, in the window in front. '
      + 'Save, Open, Delete, Send, OK and similar, and anything in a dialog, ask the user first. Returns the new screen.',
    parameters: {
      name: { type: 'string', required: true, description: 'The element\'s name, e.g. "Edit" or "Time/Date".' },
      control: { type: 'string', description: 'Its control type when the name is not unique: button, menuitem, edit, tabitem...' },
      double: { type: 'boolean', description: 'Double click.' },
    },
    output,
    async execute(args, exec) { return await one(() => pc.click(args.name, args.control, args.double === true, ask('pc_click', exec), exec.signal)) },
  }))

  ctx.tools.register(defineTool({
    name: 'pc_type',
    description: 'Type text into a field on the PC by its name from pc_look (at most 2,000 characters). '
      + 'Password fields and dialogs ask the user first. Use pc_keys for Enter. Returns the new screen.',
    parameters: {
      field: { type: 'string', required: true, description: 'The field\'s name, e.g. "Text editor".' },
      text: { type: 'string', required: true },
      clear: { type: 'boolean', description: 'Clear the field first (default: add to the end).' },
    },
    output,
    async execute(args, exec) { return await one(() => pc.type(args.field, args.text, args.clear === true, ask('pc_type', exec), exec.signal)) },
  }))

  ctx.tools.register(defineTool({
    name: 'pc_keys',
    description: 'Press a key or shortcut in the window in front: Enter, Tab, Escape, arrows, Ctrl+Z, Ctrl+C/V and the like. '
      + 'Ctrl+S, Ctrl+O, Ctrl+P, Alt+F4 ask first; Windows-key, Alt+Tab and Ctrl+Alt shortcuts are never allowed.',
    parameters: { keys: { type: 'string', required: true, description: 'e.g. "enter" or "ctrl+z".' } },
    output,
    async execute(args, exec) { return await one(() => pc.keys(args.keys, ask('pc_keys', exec), exec.signal)) },
  }))

  ctx.tools.register(defineTool({
    name: 'pc_scroll',
    description: 'Scroll the window in front.',
    parameters: {
      direction: { type: 'string', required: true, enum: ['up', 'down', 'left', 'right'] },
      amount: { type: 'integer', description: 'Wheel steps, 1 to 20 (default 3).' },
    },
    output,
    async execute(args, exec) { return await one(() => pc.scroll(args.direction as 'up', args.amount ?? 3, exec.signal)) },
  }))

  ctx.tools.register(defineTool({
    name: 'pc_done',
    description: 'Finish with the PC: close the session and hand the desktop back. Call it as soon as the task is done.',
    parameters: {},
    output,
    async execute(_args, exec) { return await one(() => pc.done(exec.signal)) },
  }))
}
