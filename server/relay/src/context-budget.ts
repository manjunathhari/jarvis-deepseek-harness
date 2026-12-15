/**
 * Dan's context budget (docs/context-budget.md): keeps his one long conversation from
 * outgrowing the model.
 *
 * DSH's own compaction (dsh-compaction-basic, mounted for Dan in dan-compaction.ts) summarises old
 * history as the conversation grows. This is the relay's safety net for when that does not
 * happen or fails: before each turn the relay measures the conversation, and past a hard
 * limit (or after the model refuses a request as too long) Dan starts a fresh conversation,
 * carrying over a short note of the last few exchanges so he does not lose the thread.
 */

/** Past this many tokens Dan starts a fresh conversation before the next turn. */
export const DEFAULT_RESET_TOKENS = 400_000
/** Lines of recent chat carried into a fresh conversation, and the most text each keeps. */
export const HANDOVER_LINES = 12
export const HANDOVER_LINE_CHARS = 600
/** Opens every handover note; also how a test (or the mock model) recognises one. */
export const HANDOVER_MARK = '[fresh conversation]'

export interface ContextBudget {
  /** 0 turns the pre-turn check off (overflow recovery stays on). */
  resetTokens: number
}

/** JARVIS_CONTEXT_RESET_TOKENS: a whole number of tokens, 0 for off; anything else keeps the default. */
export function contextBudget(env: Record<string, string | undefined>): ContextBudget {
  const raw = (env.JARVIS_CONTEXT_RESET_TOKENS ?? '').trim()
  const n = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN
  return { resetTokens: Number.isSafeInteger(n) ? n : DEFAULT_RESET_TOKENS }
}

/** True when the measured conversation is over the limit (never when the check is off or unmeasured). */
export function overBudget(tokens: number | undefined, budget: ContextBudget): boolean {
  return budget.resetTokens > 0 && tokens !== undefined && Number.isFinite(tokens) && tokens >= budget.resetTokens
}

/**
 * A turn that failed because the conversation no longer fits the model: DSH's code for a
 * provider-confirmed overflow, or the provider's own wording when only the message survived.
 * Not a model switch whose summary failed (MODEL_SWITCH_COMPACTION_FAILED): DSH keeps the
 * previous model and the history is fine, so that is a failed turn, never a fresh conversation.
 */
export function isContextOverflow(code: string | undefined, message: string | undefined): boolean {
  if (code === 'MODEL_SWITCH_COMPACTION_FAILED') return false
  if (code === 'CONTEXT_WINDOW_EXCEEDED') return true
  const m = message ?? ''
  return /\bmaximum context (?:length|window)\b/i.test(m)
    || /\bcontext[ _-]?(?:length|window)[ _-]?exceeded\b/i.test(m)
    || /\b(?:prompt|input|request) is too long\b/i.test(m)
}

export interface HandoverLine { who: 'me' | 'dan'; text: string; status?: string }

/**
 * The note that opens a fresh conversation: why it started, and the last few exchanges
 * (oldest first) so Dan can carry on. Failed or empty replies are left out.
 */
export function handoverNote(lines: readonly HandoverLine[], why: 'size' | 'overflow' | 'new' | 'reopen' | 'quiet', about?: { title?: string; artifacts?: string[]; hours?: number }): string {
  const kept = lines
    .filter(l => l.text.trim() !== '' && !(l.who === 'dan' && l.status === 'failed'))
    .slice(-HANDOVER_LINES)
    .map(l => {
      const text = l.text.replace(/\s+/g, ' ').trim()
      const short = text.length > HANDOVER_LINE_CHARS ? `${text.slice(0, HANDOVER_LINE_CHARS)}...` : text
      return `${l.who === 'me' ? 'User' : 'Dan'}: ${short}`
    })
  if (why === 'new') {
    return [
      `${HANDOVER_MARK} The user started a new conversation: the earlier one is set aside (they can reopen it from the tray). Long-term memory and files are unaffected.`,
      'Start afresh on whatever they ask next; do not bring up the earlier conversation unless they do. Do not mention this note.',
    ].join('\n')
  }
  if (why === 'quiet') {
    return [
      `${HANDOVER_MARK} Nothing was said for ${about?.hours ?? 3} hours, so a new conversation started by itself; the earlier one${about?.title ? `, "${about.title}"` : ''} is in the user's tray. Long-term memory and files are unaffected.`,
      kept.length > 0 ? `Its last exchanges were:\n${kept.join('\n')}` : 'It had no exchanges to carry over.',
      'Treat what comes next as a fresh start; draw on those exchanges only if the user refers back to them. Do not mention this note.',
    ].join('\n')
  }
  if (why === 'reopen') {
    const made = about?.artifacts?.length ? `Artifacts made in it (update these with their ids): ${about.artifacts.join('; ')}.` : 'Nothing was made in it.'
    return [
      `${HANDOVER_MARK} The user reopened an earlier conversation${about?.title ? `, "${about.title}"` : ''}. Long-term memory and files are unaffected.`,
      kept.length > 0 ? `Its last exchanges were:\n${kept.join('\n')}` : 'It had no exchanges to carry over.',
      made,
      'Carry on naturally from there. Do not mention this note.',
    ].join('\n')
  }
  const reason = why === 'size'
    ? 'Your earlier conversation grew too long to keep in mind, so it was set aside and this one started afresh.'
    : 'Your earlier conversation became too long for the model, so it was set aside and this one started afresh.'
  return [
    `${HANDOVER_MARK} ${reason} Long-term memory and files are unaffected.`,
    kept.length > 0 ? `The last exchanges before the change were:\n${kept.join('\n')}` : 'There were no recent exchanges to carry over.',
    'Carry on naturally from them. Do not mention this note unless the user asks why you forgot something.',
  ].join('\n')
}
