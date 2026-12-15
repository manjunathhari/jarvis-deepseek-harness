/**
 * tray_search: Dan's way into the tray's search (tray-search.ts, docs/conversations.md), so
 * "find the EV charger doc" or "which conversation was the grant budget in?" is a search, not
 * a guess. Read-only: it finds; get_artifact (show true) opens what it found.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { TrayKind } from './conversations.ts'
import { FIND_KINDS, findText, type TrayFound } from './tray-search.ts'

export interface TraySearchHost {
  find(query: string, kind?: TrayKind): TrayFound | undefined
  zone(): string
  isDan(agent: unknown): boolean
}

const output = {
  schema: {
    type: 'object', additionalProperties: false,
    properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
  },
  render: (_a: unknown, v: { message: string }) => [{ type: 'text' as const, text: v.message }],
} as const

export function registerTraySearchTool(ctx: Context, host: TraySearchHost): void {
  ctx.tools.register(defineTool({
    name: 'tray_search',
    description: 'Search the user\'s tray: every artefact and note ever made (by title and by the words inside), every conversation (by title and by what was said in it), '
      + 'and the chat lines that said it, in all conversations and all time. Use it for "find the EV charger doc", "the report I made last month", '
      + '"which conversation was the grant budget in". With no words, lists the newest artefacts (of one kind if given). '
      + 'It returns artefact ids: open one with get_artifact and show true.',
    parameters: {
      query: { type: 'string', required: true, description: 'Words to look for (every word must appear; the last may be a prefix). Empty for the newest artefacts.' },
      kind: { type: 'string', description: `Only artefacts of this kind: ${FIND_KINDS.join(', ')}.` },
    },
    output,
    async execute(args: { query: string; kind?: string }, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const kind = (FIND_KINDS as readonly string[]).includes(String(args.kind ?? '')) ? args.kind as TrayKind : undefined
      const found = host.find(String(args.query ?? ''), kind)
      if (found === undefined) return { ok: false, message: 'The tray\'s search index is still being built; try again in a minute, or use history_search for chat lines.' }
      return { ok: true, message: findText(found, host.zone()) }
    },
  }))
}
