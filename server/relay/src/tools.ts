/**
 * Window tools: what the brain calls to open, change and close windows on the
 * PC. Each future window type (news, video, canvas, artifacts) adds a kind here
 * or ships as its own plugin using the same bridge.
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { ServerFrame } from './protocol.js'

type WindowFrame = Extract<ServerFrame, { type: 'window.open' | 'window.update' | 'window.close' }>

export interface WindowBridge {
  connected(): boolean
  openWindows(): Array<{ windowId: string; kind: string; title: string }>
  command(frame: WindowFrame, timeoutMs?: number): Promise<{ ok: boolean; error?: string }>
}

const MAX_CONTENT = 20_000

const windowResult = {
  type: 'object',
  additionalProperties: false,
  properties: {
    windowId: { type: 'string', required: true },
    ok: { type: 'boolean', required: true },
    error: { type: 'string' },
  },
} as const

export function registerWindowTools(ctx: Context, bridge: WindowBridge): void {
  ctx.tools.register(defineTool({
    name: 'open_window',
    description: 'Open a new window on the user\'s PC desktop and show content in it. '
      + 'Use it whenever the answer is longer than two sentences, is a list, or the user asks to see something. '
      + 'Keep your spoken reply short and put the detail in the window. '
      + 'Kind "note" shows plain text (line breaks kept). Returns the windowId to update or close it later.',
    parameters: {
      kind: { type: 'string', required: true, enum: ['note'], description: 'Window type. Only "note" exists in the spike.' },
      title: { type: 'string', required: true, description: 'Short window title, at most 60 characters.' },
      content: { type: 'string', required: true, description: 'Text to show in the window.' },
    },
    output: {
      schema: windowResult,
      render: (args, value) => [{
        type: 'text',
        text: value.ok ? `Opened window ${value.windowId} ("${args.title}").` : `Could not open the window: ${value.error ?? 'unknown error'}`,
      }],
    },
    async execute(args) {
      const windowId = `w-${randomUUID().slice(0, 8)}`
      const result = await bridge.command({
        v: 1, type: 'window.open', windowId, kind: 'note',
        title: args.title.slice(0, 60), content: args.content.slice(0, MAX_CONTENT),
      })
      return { windowId, ...result }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'update_window',
    description: 'Replace the title or content of a window already open on the user\'s PC.',
    parameters: {
      windowId: { type: 'string', required: true, description: 'Id returned by open_window.' },
      title: { type: 'string', description: 'New title.' },
      content: { type: 'string', description: 'New content.' },
    },
    output: {
      schema: windowResult,
      render: (_args, value) => [{ type: 'text', text: value.ok ? `Updated ${value.windowId}.` : `Could not update: ${value.error ?? 'unknown error'}` }],
    },
    async execute(args) {
      const result = await bridge.command({
        v: 1, type: 'window.update', windowId: args.windowId,
        ...(args.title === undefined ? {} : { title: args.title.slice(0, 60) }),
        ...(args.content === undefined ? {} : { content: args.content.slice(0, MAX_CONTENT) }),
      })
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
      render: (_args, value) => [{ type: 'text', text: value.ok ? `Closed ${value.windowId}.` : `Could not close: ${value.error ?? 'unknown error'}` }],
    },
    async execute(args) {
      const ids = args.windowId === 'all' ? bridge.openWindows().map(w => w.windowId) : [args.windowId]
      for (const windowId of ids) {
        const result = await bridge.command({ v: 1, type: 'window.close', windowId })
        if (!result.ok) return { windowId, ...result }
      }
      return { windowId: args.windowId, ok: true }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'list_windows',
    description: 'List the windows currently open on the user\'s PC, and whether the PC is connected.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pcConnected: { type: 'boolean', required: true },
          windows: {
            type: 'array', required: true,
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                windowId: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                title: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: !value.pcConnected
          ? 'The PC is offline.'
          : value.windows.length === 0
            ? 'No windows are open.'
            : value.windows.map(w => `${w.windowId}: ${w.title} (${w.kind})`).join('\n'),
      }],
    },
    async execute() {
      return { pcConnected: bridge.connected(), windows: bridge.openWindows() }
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
