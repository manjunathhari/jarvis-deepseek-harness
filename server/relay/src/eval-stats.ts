/**
 * Paired statistics for the eval yardstick (Outside Council, OC-2026-W50-2).
 *
 * The eval already says how many cases passed. That is not enough to call a change an
 * improvement: with a few dozen binary cases, a five-point difference is noise. This module
 * compares two runs on the cases they both completed, and reports the difference with an
 * interval, McNemar's exact test, and the smallest effect the current design could resolve.
 *
 * It is deliberately pure: no session, no model, no disk, no clock. `run_eval` calls it; the
 * skill audit calls it; a test can call it without a running relay.
 *
 * The sample-size arithmetic is conservative (discordance 0.5). A 5-point target is roughly
 * 1,570 paired cases and a 10-point target roughly 393; with less discordance both fall. The
 * point is not the exact number but that the number is stated before a run is believed.
 */

export interface PairedResult {
  id: string
  /** Passed in the earlier run. */
  before: boolean
  /** Passed in the later run. */
  after: boolean
}

/** The parts of an eval run this module needs; `EvalRun` satisfies it structurally. */
export interface StatsRun {
  results: ReadonlyArray<{ id: string; pass: boolean | 'human'; status: string }>
}

export interface PairedSummary {
  /** Cases completed in both runs with a deterministic pass/fail. */
  n: number
  beforePass: number
  afterPass: number
  /** Passed after, failed before. */
  fixed: number
  /** Failed after, passed before. */
  regressed: number
  /** after − before, as a proportion (−1…1). */
  delta: number
  /** 95% percentile bootstrap interval over pairs. */
  ci: readonly [number, number]
  /** Two-sided exact McNemar p-value. */
  p: number
  /** Cases that changed either way. */
  discordant: number
  /** Smallest detectable difference at this n, 80% power, using the observed discordance. */
  mde: number
  /** The same at the worst case (discordance 0.5), which does not depend on the data. */
  mdeWorst: number
}

const Z_ALPHA = 1.959963984540054
const Z_POWER = 0.8416212335729143

/** Paired cases needed to resolve `mde` at 80% power, two-sided 5%, given discordance. */
export function pairsFor(mde: number, discordance = 0.5): number {
  if (!(mde > 0) || mde >= 1) throw new Error('mde must be between 0 and 1')
  if (!(discordance > 0) || discordance > 1) throw new Error('discordance must be between 0 and 1')
  return Math.ceil(((Z_ALPHA + Z_POWER) ** 2 * discordance) / (mde ** 2))
}

/** Smallest detectable difference at n pairs (capped at 1), 80% power. */
export function mdeFor(n: number, discordance = 0.5): number {
  if (!(n > 0)) return 1
  if (!(discordance > 0) || discordance > 1) throw new Error('discordance must be between 0 and 1')
  return Math.min(1, (Z_ALPHA + Z_POWER) * Math.sqrt(discordance / n))
}

const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012,
  9.9843695780195716e-6, 1.5056327351493116e-7,
]

function logGamma(z: number): number {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z)
  const x = z - 1
  let a = LANCZOS[0]!
  for (let i = 1; i < LANCZOS.length; i += 1) a += LANCZOS[i]! / (x + i)
  const t = x + 7.5
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a)
}

function logChoose(n: number, k: number): number {
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1)
}

function normalTwoSided(z: number): number {
  // Abramowitz–Stegun 7.1.26 is ample at this precision; only used for very large paired sets.
  const x = Math.abs(z) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * x)
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-x * x)
  return Math.max(0, Math.min(1, 1 - erf))
}

/**
 * Two-sided exact McNemar test: under the null, the `fixed` and `regressed` counts are a fair
 * coin. For very large sets the exact binomial sum is replaced by its normal approximation.
 */
export function mcnemarExact(fixed: number, regressed: number): number {
  if (!Number.isInteger(fixed) || !Number.isInteger(regressed) || fixed < 0 || regressed < 0) {
    throw new Error('counts must be non-negative integers')
  }
  const n = fixed + regressed
  if (n === 0) return 1
  if (n > 2000) {
    const z = (Math.abs(fixed - regressed) - 1) / Math.sqrt(n)
    return normalTwoSided(z)
  }
  const k = Math.min(fixed, regressed)
  let tail = 0
  for (let i = 0; i <= k; i += 1) tail += Math.exp(logChoose(n, i) - n * Math.LN2)
  return Math.min(1, 2 * tail)
}

/** Cases completed in both runs with a deterministic verdict; `human` and unfinished turns are out. */
export function pairedResults(now: StatsRun, before: StatsRun | undefined): PairedResult[] {
  if (before === undefined) return []
  const was = new Map<string, boolean>()
  for (const r of before.results) {
    if (r.status === 'completed' && typeof r.pass === 'boolean') was.set(r.id, r.pass)
  }
  const pairs: PairedResult[] = []
  for (const r of now.results) {
    if (r.status !== 'completed' || typeof r.pass !== 'boolean') continue
    const b = was.get(r.id)
    if (b === undefined) continue
    pairs.push({ id: r.id, before: b, after: r.pass })
  }
  return pairs
}

/** A small, seedable PRNG so the interval is reproducible in a test and in a report. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function quantile(sorted: Float64Array, p: number): number {
  if (sorted.length === 0) return 0
  const pos = (sorted.length - 1) * p
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo)
}

/**
 * Summarise paired results. The interval resamples *pairs*, not cases, because the same case is
 * measured twice; the seed is derived from the data so two calls agree.
 */
export function pairedSummary(pairs: readonly PairedResult[], resamples = 10_000): PairedSummary {
  const n = pairs.length
  if (n === 0) {
    return { n: 0, beforePass: 0, afterPass: 0, fixed: 0, regressed: 0, delta: 0, ci: [0, 0], p: 1, discordant: 0, mde: 1, mdeWorst: 1 }
  }
  let beforePass = 0
  let afterPass = 0
  let fixed = 0
  let regressed = 0
  for (const p of pairs) {
    if (p.before) beforePass += 1
    if (p.after) afterPass += 1
    if (!p.before && p.after) fixed += 1
    if (p.before && !p.after) regressed += 1
  }
  const delta = (afterPass - beforePass) / n
  const discordant = fixed + regressed
  const seed = (0x9e3779b9 ^ Math.imul(n, 2654435761) ^ (fixed << 8) ^ (afterPass << 4) ^ regressed) >>> 0
  const rand = mulberry32(seed)
  const boots = new Float64Array(resamples)
  for (let b = 0; b < resamples; b += 1) {
    let sum = 0
    for (let i = 0; i < n; i += 1) {
      const p = pairs[Math.floor(rand() * n)]!
      sum += (p.after ? 1 : 0) - (p.before ? 1 : 0)
    }
    boots[b] = sum / n
  }
  boots.sort()
  return {
    n,
    beforePass,
    afterPass,
    fixed,
    regressed,
    delta,
    ci: [quantile(boots, 0.025), quantile(boots, 0.975)],
    p: mcnemarExact(fixed, regressed),
    discordant,
    mde: mdeFor(n, discordant > 0 ? discordant / n : 0.5),
    mdeWorst: mdeFor(n, 0.5),
  }
}

const percent = (x: number): string => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}`

/** Plain text for `run_eval`: the difference, its interval, and what this design cannot see. */
export function formatPaired(s: PairedSummary): string {
  if (s.n === 0) return 'Paired with the last run: no case completed in both runs, so there is nothing to compare.'
  const p = s.p < 0.001 ? '<0.001' : s.p.toFixed(2)
  const five = pairsFor(0.05)
  const ten = pairsFor(0.10)
  // At small n the bootstrap interval can leave out zero while the exact test does not; say which to trust.
  const disagree = s.p >= 0.05 && (s.ci[0] > 0 || s.ci[1] < 0)
  return `Paired with the last run: ${s.n} comparable case${s.n === 1 ? '' : 's'}, ${percent(s.delta)} points (95% CI ${percent(s.ci[0])} to ${percent(s.ci[1])}), McNemar p=${p}. `
    + (disagree ? 'The interval is approximate at this size and the exact test is not significant: treat it as not shown. ' : '')
    + `At this size the design resolves only about ±${(s.mdeWorst * 100).toFixed(0)} points at 80% power; a 5-point target needs about ${five} paired cases (10 points: ${ten}; worst case, discordance 0.5).`
}
