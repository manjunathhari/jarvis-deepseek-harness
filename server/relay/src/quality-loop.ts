/**
 * The Quality loop (named by the user, 11 Dec 2026): Dan's five modules that check
 * and improve his own work. verify checks a claim, eval measures him against fixed cases,
 * adversary drafts new cases from his failures, apprentice saves a worked procedure as a
 * skill, missions carries an objective across days with evidence.
 *
 * One shared switch, JARVIS_QUALITY_LOOP=0, turns the whole loop off. Each module keeps its
 * own switch (JARVIS_VERIFY, JARVIS_EVAL, JARVIS_ADVERSARY, JARVIS_APPRENTICE, JARVIS_MISSIONS,
 * "0" = off), and adversary needs the eval. With nothing set, everything is on, as before.
 */
export const QUALITY_LOOP_NAME = 'Quality loop'

export const LOOP_MODULES = ['verify', 'eval', 'adversary', 'apprentice', 'missions'] as const
export type LoopModule = typeof LOOP_MODULES[number]
export type LoopSwitches = Record<LoopModule, boolean>

export function qualityLoop(env: Record<string, string | undefined> = process.env): LoopSwitches {
  const loop = env.JARVIS_QUALITY_LOOP !== '0'
  const on = (name: string) => loop && env[name] !== '0'
  const evalOn = on('JARVIS_EVAL')
  return {
    verify: on('JARVIS_VERIFY'),
    eval: evalOn,
    adversary: evalOn && on('JARVIS_ADVERSARY'),
    apprentice: on('JARVIS_APPRENTICE'),
    missions: on('JARVIS_MISSIONS'),
  }
}

/** The startup log line: "jarvis-relay: Quality loop: verify on, eval on, ...". */
export function qualityLoopLine(s: LoopSwitches): string {
  return `jarvis-relay: ${QUALITY_LOOP_NAME}: ${LOOP_MODULES.map(m => `${m} ${s[m] ? 'on' : 'off'}`).join(', ')}`
}
