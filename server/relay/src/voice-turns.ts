/**
 * voice_turns: Dan reads how his last spoken turns ended, straight from the voice
 * service (GET /turns on localhost, the gate's upstream token). Numbers only: the voice
 * service never keeps the words, so neither does this tool.
 *
 * Each record says which detector ended the turn (sava or classic), why (turn = SAVA was
 * sure, pause = the classic 800 ms, silence = the long hold ran out, long = the turn hit
 * its length cap), SAVA's P(turn ended), how long Manj spoke and how long the quiet was.
 *
 * Dan reads, explains and proposes. He changes nothing: the settings are server env
 * (docs/turn-taking.md) and need Manj's yes and a restart.
 *
 * Kept free of DSH imports (except defineTool/Context, inside registerVoiceTurnsTool)
 * so the tests run the pure parts directly.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

export interface TurnRecord {
  /** The voice service's running number for the record (newer builds). */
  seq?: number
  at: number               // epoch ms when the turn ended (the reply was asked for)
  device: string
  heard: boolean           // false = only noise, nothing to answer
  words: number
  speechMs: number | null
  quietMs: number | null
  detector: string | null
  why: string | null
  turn: number | null
}

export interface TurnsReport {
  detector: string
  endOfTurnMs: number
  holdMs: number
  turnThreshold: number
  minPauseMs: number
  holdBelow: number
  turns: TurnRecord[]
}

/** A turn that started this soon after the one before ended looks like Manj was still talking. */
export const CUT_OFF_GAP_MS = 1500

const WHY: Record<string, string> = {
  turn: 'SAVA sure the turn was over',
  pause: 'classic pause',
  silence: 'long silence (hold ran out)',
  long: 'turn length cap',
}

function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2)
}

function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19) + 'Z'
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** Keep only well-formed records (the endpoint is ours, but never trust a shape blindly). */
export function cleanRecords(raw: unknown): TurnRecord[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((r): TurnRecord[] => {
    if (!r || typeof r !== 'object') return []
    const o = r as Record<string, unknown>
    const at = num(o.at)
    if (at === null) return []
    const str = (v: unknown) => (typeof v === 'string' ? v.slice(0, 32) : null)
    const seq = num(o.seq)
    return [{
      ...(seq === null ? {} : { seq }),
      at, device: str(o.device) ?? 'unknown', heard: o.heard === true, words: num(o.words) ?? 0,
      speechMs: num(o.speechMs), quietMs: num(o.quietMs), detector: str(o.detector), why: str(o.why), turn: num(o.turn),
    }]
  })
}

/** Turns that began within CUT_OFF_GAP_MS of the previous heard turn ending, on the same device. */
export function possibleCutOffs(turns: TurnRecord[]): Array<{ first: TurnRecord; next: TurnRecord; gapMs: number }> {
  const out: Array<{ first: TurnRecord; next: TurnRecord; gapMs: number }> = []
  const sorted = [...turns].sort((a, b) => a.at - b.at)
  const lastBy = new Map<string, TurnRecord>()
  for (const t of sorted) {
    const prev = lastBy.get(t.device)
    if (t.heard) {
      if (prev && t.speechMs !== null) {
        const started = t.at - t.speechMs - (t.quietMs ?? 0)
        const gapMs = Math.round(started - prev.at)
        if (gapMs < CUT_OFF_GAP_MS) out.push({ first: prev, next: t, gapMs: Math.max(0, gapMs) })
      }
      lastBy.set(t.device, t)
    }
  }
  return out
}

export function describeTurns(report: TurnsReport, opts: { last?: number; device?: string } = {}): string {
  let turns = cleanRecords(report.turns)
  if (opts.device) turns = turns.filter(t => t.device === opts.device)
  const last = Math.max(1, Math.min(50, Math.floor(opts.last ?? 20)))
  turns = turns.sort((a, b) => a.at - b.at).slice(-last)
  const lines: string[] = []
  lines.push(report.detector === 'sava'
    ? `Detector: SAVA (ends at P(turn) >= ${report.turnThreshold} after ${report.minPauseMs} ms quiet; holds below ${report.holdBelow} up to ${report.holdMs} ms; otherwise classic ${report.endOfTurnMs} ms).`
    : `Detector: classic (ends after ${report.endOfTurnMs} ms quiet, up to ${report.holdMs} ms on a dangling word).`)
  if (!turns.length) {
    lines.push('No turns recorded since the voice service last started' + (opts.device ? ` for ${opts.device}` : '') + '.')
    return lines.join('\n')
  }
  const heard = turns.filter(t => t.heard)
  const noise = turns.length - heard.length
  const span = `${clock(turns[0]!.at)} to ${clock(turns[turns.length - 1]!.at)}`
  lines.push(`Last ${turns.length} turns (${span}): ${heard.length} heard, ${noise} only noise.`)
  const byWhy = new Map<string, number[]>()
  for (const t of heard) {
    const k = t.why ?? 'unknown'
    if (!byWhy.has(k)) byWhy.set(k, [])
    if (t.quietMs !== null) byWhy.get(k)!.push(t.quietMs)
    else byWhy.get(k)!.push(NaN)
  }
  const whyParts = [...byWhy.entries()].map(([k, qs]) => {
    const m = median(qs.filter(Number.isFinite))
    return `${k} ${qs.length} (${WHY[k] ?? k}${m === null ? '' : `, median quiet ${m} ms`})`
  })
  if (whyParts.length) lines.push(`Ended by: ${whyParts.join('; ')}.`)
  const quiet = median(heard.map(t => t.quietMs).filter((q): q is number => q !== null))
  if (quiet !== null) lines.push(`Median wait after Manj stopped: ${quiet} ms.`)
  const devices = [...new Set(turns.map(t => t.device))]
  if (devices.length > 1) lines.push(`Devices: ${devices.map(d => `${d} ${turns.filter(t => t.device === d).length}`).join(', ')}.`)
  const cuts = possibleCutOffs(turns)
  if (cuts.length) {
    lines.push(`Possible cut-offs (Manj spoke again within ${CUT_OFF_GAP_MS / 1000} s of a turn ending): ${cuts.length}.`)
    for (const c of cuts.slice(-5)) {
      lines.push(`  ${clock(c.first.at)} ${c.first.device}: ended by ${c.first.why ?? '?'}${c.first.turn === null ? '' : ` at P(turn) ${c.first.turn}`} after ${c.first.quietMs ?? '?'} ms quiet; next turn began ${c.gapMs} ms later.`)
    }
  } else {
    lines.push('No possible cut-offs.')
  }
  lines.push('Recent turns (oldest first):')
  for (const t of turns.slice(-10)) {
    lines.push(`  ${clock(t.at)} ${t.device} ${t.heard ? `${t.words} words, spoke ${t.speechMs ?? '?'} ms, quiet ${t.quietMs ?? '?'} ms, ${t.why ?? '?'}${t.turn === null ? '' : ` P(turn) ${t.turn}`}` : 'noise only'}`)
  }
  return lines.join('\n')
}

export const VOICE_TURNS_RULES = `Your hearing (turn-taking): voice_turns shows how your last spoken turns ended (numbers only, never words): which detector, why, SAVA's P(turn), how long Manj spoke and how long you waited, and turns that look like cut-offs. Call it when Manj says you cut him off, were slow to answer, or asks how your hearing or SAVA is doing; also when a spoken message looks cut in half. Then say plainly what the records show (e.g. "3 of the last 20 turns ended at P(turn) 0.92 and you spoke again within a second") and, if there is a clear pattern, propose ONE change with its reason: a higher JARVIS_TURN_THRESHOLD (e.g. 0.95) or a longer JARVIS_SAVA_MIN_PAUSE_MS when SAVA ends turns too early; a lower threshold or a lower JARVIS_SAVA_HOLD_BELOW when you wait too long; or JARVIS_TURN_DETECTOR=classic to go back to the old detector. You cannot change these: they are server settings that need Manj's yes and a voice restart, done by a Claude thread. Never say a setting was changed. With few records (under 10 heard turns), say there is too little to judge yet.`

export interface VoiceTurnsHost {
  /** Override for tests: returns the report, or throws. Default fetches the voice service. */
  fetchReport?(): Promise<unknown>
  url?: string
  token?: string
}

export const VOICE_TURNS_URL = (): string => process.env.JARVIS_VOICE_TURNS_URL ?? 'http://127.0.0.1:8792/turns'

/** One read of the voice service's /turns report; throws with a short reason (e.g. ECONNREFUSED) when it is down. */
export async function fetchTurns(url: string, token: string, signal?: AbortSignal): Promise<unknown> {
  if (!token) throw new Error('no voice service token on this server')
  const timeout = AbortSignal.timeout(5000)
  let res: Response
  try {
    res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause?.code
    throw new Error(cause ? `not reachable (${cause})` : `not reachable (${(err as Error).name === 'TimeoutError' ? 'no answer in 5 s' : (err as Error).message})`)
  }
  if (!res.ok) throw new Error(`voice service answered ${res.status}`)
  return res.json()
}
const fetchLive = (url: string, token: string) => fetchTurns(url, token)

export function registerVoiceTurnsTool(ctx: Context, host: VoiceTurnsHost = {}): void {
  const url = host.url ?? VOICE_TURNS_URL()
  const token = host.token ?? process.env.JARVIS_UPSTREAM_TOKEN ?? ''
  ctx.tools.register(defineTool({
    name: 'voice_turns',
    description: 'Read how your last spoken turns ended (up to 50 since the voice service started): detector (sava/classic), why it ended, SAVA P(turn), speech and quiet times, per device, plus possible cut-offs. Numbers only, never words. Read-only, no approval needed.',
    parameters: {
      last: { type: 'number', description: 'How many recent turns to look at, 1-50 (default 20).' },
      device: { type: 'string', description: 'Only this device (e.g. mypc, phone); default all.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
      },
      render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
    },
    async execute(args: { last?: number; device?: string }) {
      if (!host.fetchReport && !token) return { ok: false, message: 'voice_turns is off: no voice service token on this server.' }
      let raw: unknown
      try {
        raw = await (host.fetchReport?.() ?? fetchLive(url, token))
      } catch (err) {
        return { ok: false, message: `Could not read the voice service's turn records (${(err as Error).message}). The voice service may be restarting or on an older build.` }
      }
      if (!raw || typeof raw !== 'object' || !Array.isArray((raw as TurnsReport).turns)) {
        return { ok: false, message: 'The voice service sent turn records in a shape I do not know.' }
      }
      const device = typeof args?.device === 'string' && args.device.trim() ? args.device.trim().slice(0, 32) : undefined
      const last = typeof args?.last === 'number' ? args.last : undefined
      return { ok: true, message: describeTurns(raw as TurnsReport, { last, device }) }
    },
  }))
}
