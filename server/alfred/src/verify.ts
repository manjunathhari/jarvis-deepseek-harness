/**
 * The worker runs the approved plan's own checks (its ## Tests commands) before it pushes, so the
 * receipt carries test results the worker saw itself, not only Alfred's word. Pure: the running
 * is done in index.ts; this decides what to run, how to judge a result and how to write it up.
 * It is evidence, not another gate: a check that still fails is pushed with the failure named.
 */

/** skipped: 'time' when the worker's time for checks ran out, 'limit' when the plan names more than MAX_CHECKS. */
export interface CheckRun { cmd: string; pass: boolean; code: number | null; ms: number; timedOut: boolean; skipped?: 'time' | 'limit'; tail: string[] }

/** Most commands the worker runs for one build. */
export const MAX_CHECKS = 10

/**
 * The plan's checks minus the ones already recorded as a pass since the last code change, in
 * plan order, capped. `recorded` holds only the runs that still count (after the last change).
 */
export function checksToRun(checks: readonly string[], recorded: readonly { cmd: string; pass: boolean }[], limit = MAX_CHECKS): string[] {
  const passed = (c: string) => recorded.some(r => r.pass && sameCheck(r.cmd, c))
  return [...new Set(checks)].filter(c => !passed(c)).slice(0, Math.max(0, limit))
}

/** A finished process as a verdict: exit 0 passes; a timeout fails and says so. */
export function verdict(code: number | null, timedOut: boolean): { pass: boolean; note?: string } {
  if (timedOut) return { pass: false, note: 'timed out' }
  if (code === 0) return { pass: true }
  return { pass: false, note: code === null ? 'killed' : `exit code ${code}` }
}

export const time = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 120_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`)

/** The receipt's "## Checks run by the worker" section. */
export function receiptSection(runs: readonly CheckRun[], alreadyPassed: readonly { cmd: string; by: string; ms?: number }[] = []): string {
  const lines: string[] = ['## Checks run by the worker']
  if (runs.length === 0 && alreadyPassed.length === 0) {
    lines.push('(none: the plan names no command to run)')
    return lines.join('\n')
  }
  for (const c of alreadyPassed) lines.push(`- pass (${c.by === 'worker' ? 'the worker\'s earlier run' : `${c.by === 'alfred' ? 'Alfred' : c.by}'s run`} after the last change, not repeated): \`${c.cmd}\`${c.ms !== undefined ? ` (${time(c.ms)})` : ''}`)
  for (const r of runs) {
    if (r.skipped) { lines.push(`- not run (${r.skipped === 'limit' ? `over the limit of ${MAX_CHECKS} checks` : 'out of the worker\'s time for checks'}): \`${r.cmd}\``); continue }
    const v = verdict(r.code, r.timedOut)
    lines.push(`- ${v.pass ? 'pass' : 'FAIL'}: \`${r.cmd}\` (${time(r.ms)}${v.note ? `, ${v.note}` : ''})`)
    if (!v.pass && r.tail.length) lines.push('  ```', ...r.tail.slice(-15).map(l => `  ${l}`), '  ```')
  }
  return lines.join('\n')
}

/** What Alfred is told when the worker's run of the plan's checks fails. */
export function fixBrief(runs: readonly CheckRun[]): string {
  const failed = runs.filter(r => !r.skipped && !r.pass)
  if (failed.length === 0) return 'The worker ran out of its time for the plan\'s checks before it could run them all; nothing failed. Mark the goal complete: the worker pushes and names what was not run.'
  return `The worker ran the plan's checks before pushing, and ${failed.length === 1 ? 'this one' : 'these'} failed:\n\n`
    + failed.map(r => `$ ${r.cmd}\n${r.tail.slice(-25).join('\n')}`).join('\n\n')
    + '\n\nFix the cause within the approved plan, run the check again yourself, update the receipt (write_receipt) and mark the goal complete. If the failure is not about your change (a live website, a flaky external service), say so in the receipt and mark the goal complete without changing the code. The worker runs the checks once more and then pushes, with any failure named in the receipt.'
}

/**
 * Whether a command Alfred ran is the plan's check: the same command, give or take a leading
 * `set -o pipefail;`, a trailing pipe (| tail -40) and 2>&1. A narrower run (npm test -- -t x)
 * is not the check.
 */
export function sameCheck(ran: string, check: string): boolean {
  return core(ran) === core(check)
}

function core(cmd: string): string {
  let c = cmd.replace(/\s+/g, ' ').trim()
  c = c.replace(/^set -o pipefail ?; ?/, '')
  c = c.split(/ ?(?<!\|)\|(?!\|) ?/)[0] ?? c
  return c.replace(/ ?2>&1/g, '').trim()
}
