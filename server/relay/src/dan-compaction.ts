/**
 * Summaries and tool-result trimming for Dan's own conversation (docs/context-budget.md).
 *
 * DSH 0.2.2-rc.5 mounts dsh-compaction-basic and the tool-result pruner only inside its agent
 * presets (dsh-web-app turns the host rows off), and Dan's session is made by the relay without a
 * preset. So until this module, Dan's conversation was never summarised or trimmed: only the
 * relay's 400k fresh-conversation reset kept it in bounds (found 13 Dec 2026, stage 3).
 *
 * This mounts both on the relay's context, for Dan's agent only: the engine's every entry point
 * (step pressure, model switch, overflow recovery) is a no-op for any other agent, so admin-chat
 * agents keep their preset's own compaction, and helpers and eval turns are left as they were.
 *
 * Settings (the same as the inert cordis.patch.yml rows they replace):
 *   - summary at 25% of the window (~262k on DeepSeek's 1M), keeping the newest ~48k word for word;
 *   - the pruner trims a tool result over 8,192 characters to its first 4,096 and last 1,024,
 *     only when that pressure point is reached, before a summary (often instead of one).
 * JARVIS_DAN_COMPACTION=0 turns both off (the relay's reset stays).
 */

import type { Context } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'

/** Pressure policy per DeepSeek model, as PR 116 meant it (cordis.patch.yml, 10 Dec 2026). */
export const DAN_COMPACTION_CONFIG = {
  modelPolicies: [
    { provider: 'deepseek-official', model: 'deepseek-flash', thresholdRatio: 0.25, retainTokens: 48_000, maxTokens: 32_768 },
    { provider: 'deepseek-official', model: 'deepseek-v4-pro', thresholdRatio: 0.25, retainTokens: 48_000, maxTokens: 32_768 },
  ],
}

/** The pruner's budgets (DSH's own defaults, written out so a change shows in review). */
export const DAN_PRUNER_CONFIG = { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }

/** JARVIS_DAN_COMPACTION=0, off, false or no turns it off. */
export function danCompactionOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return !['0', 'off', 'false', 'no'].includes((env.JARVIS_DAN_COMPACTION ?? '').trim().toLowerCase())
}

/**
 * Mount the pruner and a compaction engine that acts for Dan's agent only.
 * @param isDan - whether an agent is Dan's own (the relay's ownsAgent).
 */
export function mountDanCompaction(ctx: Context, isDan: (agent: unknown) => boolean, log: (line: string) => void = () => {}): void {
  // The first check on Dan's conversation is logged once, so the server log shows it runs.
  let seen = false
  // Each entry point the engine registers for every agent: step pressure and overflow go through
  // compactIfNeeded, a model switch through compactPressure. Anything not Dan's is left alone.
  class DanCompactionEngine extends BasicCompactionEngine {
    override async compactIfNeeded(...args: Parameters<BasicCompactionEngine['compactIfNeeded']>): ReturnType<BasicCompactionEngine['compactIfNeeded']> {
      if (!isDan(args[0])) return null
      if (!seen) { seen = true; log(`dan compaction: checking Dan's conversation (${args[1]})`) }
      const result = await super.compactIfNeeded(...args)
      if (result !== null) log(`dan compaction: summarised ~${result.shadowedTokenCount} tokens (${args[1]})`)
      return result
    }
  }
  const proto = DanCompactionEngine.prototype as unknown as { compactPressure: (agent: unknown, ...rest: unknown[]) => Promise<unknown> }
  const parent = BasicCompactionEngine.prototype as unknown as { compactPressure?: (agent: unknown, ...rest: unknown[]) => Promise<unknown> }
  if (typeof parent.compactPressure === 'function') {
    const base = parent.compactPressure
    proto.compactPressure = async function (this: unknown, agent: unknown, ...rest: unknown[]) {
      return isDan(agent) ? base.call(this, agent, ...rest) : null
    }
  }
  ctx.plugin(ToolResultPruner, DAN_PRUNER_CONFIG)
  ctx.plugin(DanCompactionEngine, DAN_COMPACTION_CONFIG)
}
