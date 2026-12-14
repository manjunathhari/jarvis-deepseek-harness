/**
 * Summaries and tool-result trimming for Dan's own conversation (docs/context-budget.md).
 *
 * DSH 0.2.2-rc.5 mounts dsh-compaction-basic and the tool-result pruner only inside its agent
 * presets (dsh-web-app turns the host rows off), and Dan's session is made by the relay without a
 * preset. So until 13 Dec 2026 Dan's conversation was never summarised or trimmed: only the
 * relay's 400k fresh-conversation reset kept it in bounds.
 *
 * Both are mounted in Dan's own agent setup, the way DSH's presets compose them: on the agent's
 * scoped context, with the two services isolated. The engine's listeners then hear Dan's agent
 * only (DSH routes agent events by scope), so no other agent is touched, and each fresh
 * conversation gets its own pair, gone with its agent.
 *
 * Settings:
 *   - summary at 25% of the window (~262k on DeepSeek's 1M), keeping the newest 5% of the
 *     message budget word for word (~50k there; scales down on a smaller window instead of
 *     failing), the summary itself capped at 8,192 tokens;
 *   - the pruner trims a tool result over 8,192 characters to its first 4,096 and last 1,024,
 *     only when that pressure point is reached, before a summary (often instead of one).
 * Only DeepSeek's own two models get this; any other model keeps DSH's defaults (80%).
 * JARVIS_DAN_COMPACTION=0 turns both off (the relay's reset stays).
 */

import type { Context } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'

const DAN_POLICY = { thresholdRatio: 0.25, retainRatio: 0.05, maxTokens: 8192 }

/** Pressure policy per DeepSeek model. */
export const DAN_COMPACTION_CONFIG = {
  modelPolicies: [
    { provider: 'deepseek-official', model: 'deepseek-flash', ...DAN_POLICY },
    { provider: 'deepseek-official', model: 'deepseek-v4-pro', ...DAN_POLICY },
  ],
}

/** The share of the window where a summary starts for this model (DSH's own 80% for any other). */
export function danSummaryRatio(provider: string, model: string): number {
  return DAN_COMPACTION_CONFIG.modelPolicies.find(p => p.provider === provider && p.model === model)?.thresholdRatio ?? 0.8
}

/** The pruner's budgets (DSH's own defaults, written out so a change shows in review). */
export const DAN_PRUNER_CONFIG = { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }

/** JARVIS_DAN_COMPACTION=0, off, false or no turns it off. */
export function danCompactionOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return !['0', 'off', 'false', 'no'].includes((env.JARVIS_DAN_COMPACTION ?? '').trim().toLowerCase())
}

/** What the engine tells the relay about Dan's conversation. */
export interface DanCompactionEvents {
  /** A pressure or overflow check ran (cheap: it only measures). */
  checking?: (trigger: string) => void
  /** A summary started: the turn waits on it until `summarised`. */
  summarising?: () => void
  /** A summary ended, after `ms`; `ok` false when it failed. */
  summarised?: (ms: number, ok: boolean) => void
  /** A check folded about `tokens` tokens away. */
  compacted?: (trigger: string, tokens: number) => void
}

/**
 * Mount the pruner and a compaction engine on Dan's agent's own scoped context (its setup).
 * @param agentCtx - the scoped context DSH hands the agent's setup callback.
 * @returns the context both are mounted on (isolated services), for tests.
 */
export function mountDanCompaction(agentCtx: Context, events: DanCompactionEvents = {}): Context {
  class DanCompactionEngine extends BasicCompactionEngine {
    override async compactIfNeeded(...args: Parameters<BasicCompactionEngine['compactIfNeeded']>): ReturnType<BasicCompactionEngine['compactIfNeeded']> {
      events.checking?.(args[1])
      const result = await super.compactIfNeeded(...args)
      if (result !== null) events.compacted?.(args[1], result.shadowedTokenCount)
      return result
    }
    // Every summary, whatever asked for it (step pressure, model switch, overflow), comes here.
    override async summarize(...args: Parameters<BasicCompactionEngine['summarize']>): ReturnType<BasicCompactionEngine['summarize']> {
      const began = Date.now()
      events.summarising?.()
      let ok = false
      try {
        const out = await super.summarize(...args)
        ok = true
        return out
      } finally {
        events.summarised?.(Date.now() - began, ok)
      }
    }
  }
  const scoped = agentCtx.isolate('compaction').isolate('toolResultPruner')
  scoped.plugin(ToolResultPruner, DAN_PRUNER_CONFIG)
  scoped.plugin(DanCompactionEngine, DAN_COMPACTION_CONFIG)
  return scoped
}
