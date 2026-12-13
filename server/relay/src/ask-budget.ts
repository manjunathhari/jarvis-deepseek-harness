// jeeves_ask's stated budget (Jeeves's brief of 13 Dec 2026, J-31).
//
// Before: a three-minute timer that aborted the ask and returned "Jeeves had no answer (out of
// time)", throwing away everything he had read. Now: a two-minute budget. Near the end his tools
// stop working and tell him to answer with what he has; at the end the ask stops and Dan gets a
// PARTIAL answer, labelled as such: what Jeeves looked at, his notes so far, and what is still
// open. A partial answer is never stored or cached, so it cannot be quoted later as his view.

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

/** The whole ask, stated to Dan in the tool description. */
export const ASK_BUDGET_MS = 120_000
/** From here on Jeeves's tools refuse and tell him to answer now. */
export const ASK_WRAP_MS = 85_000

export const WRAP_NOTE = '[Time is nearly up (Jeeves\'s two-minute budget for this question): this was not run. Do not search or read any more: answer Dan now with what you have, and say in one line what is still open.]'

export interface AskTrail {
  /** One short line per tool call: what was looked at, and whether it worked. */
  steps: string[]
}

/** What a tool call looked at, in a few words (a query, an address, a question). */
export function stepLine(name: string, args: unknown, ok: boolean): string {
  const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>
  const what = typeof a.query === 'string' ? `"${a.query}"`
    : typeof a.url === 'string' ? a.url
      : Array.isArray(a.urls) ? a.urls.map(String).join(' ')
        : typeof a.question === 'string' ? `"${a.question}"`
          : typeof a.topic === 'string' ? `"${a.topic}"` : ''
  return `${name}${what ? ` ${what.replace(/\s+/g, ' ').slice(0, 140)}` : ''}${ok ? '' : ' (failed)'}`
}

/**
 * A tool under the ask's clock: after the wrap-up time it is not run and says so; every call
 * that does run is noted in the trail.
 */
export function withAskClock(tool: ToolDefinition, startedAt: number, trail: AskTrail, now: () => number = Date.now): ToolDefinition {
  return {
    ...tool,
    async execute(args: unknown, exec: unknown) {
      if (now() - startedAt >= ASK_WRAP_MS) return { ok: false, message: WRAP_NOTE }
      const value = await (tool.execute as (a: unknown, e: unknown) => Promise<unknown>)(args, exec)
      trail.steps.push(stepLine(tool.name, args, (value as { ok?: unknown } | undefined)?.ok !== false))
      return value
    },
  } as ToolDefinition
}

/**
 * Dan's line when the ask ran out of its budget. undefined when there is nothing to give
 * (no notes and nothing looked at): then it is a plain failure.
 */
export function partialAnswer(question: string, trail: AskTrail, notes: string, budgetMs: number = ASK_BUDGET_MS, why = 'out of time'): string | undefined {
  const n = notes.trim()
  if (n === '' && trail.steps.length === 0) return undefined
  const looked = trail.steps.length === 0 ? 'nothing yet' : trail.steps.slice(0, 12).map(s => `- ${s}`).join('\n')
  return [
    `PARTIAL ANSWER: Jeeves stopped ${why === 'out of time' ? `at his ${Math.round(budgetMs / 1000)}-second limit` : `early (${why})`}. This is not a finished view: say so to the user, and do not quote it later as Jeeves's answer.`,
    `What he looked at:\n${looked}`,
    `His notes so far: ${n === '' ? '(none written yet)' : n.slice(0, 1500)}`,
    `Still open: a full answer to "${question.replace(/\s+/g, ' ').slice(0, 200)}". Offer to ask him again with a narrower question.`,
  ].join('\n')
}
