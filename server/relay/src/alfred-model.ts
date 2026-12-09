/**
 * Alfred's model, as alfred-gate reports it: the probe the relay runs before opening a job
 * (and for health_check), and the error book entry for a failed model call.
 *
 * Kept free of Node and DSH imports (only `import type`) so the tests run it directly.
 */
import type { ErrorInput } from './errors.js'

/** One failed model call as the gate records it (alfred-gate/src/rules.rs ModelFailure). */
export interface ModelFailure {
  provider: string
  model: string
  /** 0 when the provider could not be reached at all. */
  http_status: number
  error_code: string
  error_message: string
  request_id: string
}

export interface ProbeResult {
  ok: boolean
  /** One readable line on failure: "DeepSeek 401 invalid API key (gate settings): ... (model deepseek-v4-pro)". */
  line?: string
  failure?: ModelFailure
  provider?: string
  model?: string
  ms?: number
  /** The gate predates the probe (404): nothing was checked. */
  unsupported?: boolean
}

export const MODEL_FAILED_KIND = 'alfred.model.call.failed'

const str = (v: unknown, max: number) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '').replace(/\s+/g, ' ').trim().slice(0, max)

/** The gate's model_failure object, checked field by field; undefined when it is not one. */
export function readFailure(raw: unknown): ModelFailure | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const r = raw as Record<string, unknown>
  const status = Number(r.http_status)
  if (!Number.isInteger(status) || status < 0 || status > 599) return undefined
  return {
    provider: str(r.provider, 40) || 'the model provider',
    model: str(r.model, 120) || 'unknown model',
    http_status: status,
    error_code: str(r.error_code, 60),
    error_message: str(r.error_message, 300),
    request_id: str(r.request_id, 80),
  }
}

/** The gate's answer to POST /model/probe, read safely. */
export function readProbe(status: number, body: Record<string, unknown>): ProbeResult {
  if (status === 404) return { ok: true, unsupported: true }
  if (status !== 200) return { ok: false, line: `alfred-gate answered ${status}${body.error ? `: ${str(body.error, 200)}` : ''}` }
  if (body.ok === true) {
    return { ok: true, provider: str(body.provider, 40), model: str(body.model, 120), ...(typeof body.ms === 'number' ? { ms: body.ms } : {}) }
  }
  const failure = readFailure(body.failure)
  return { ok: false, line: str(body.line, 600) || (failure ? lineOf(failure) : 'the model probe failed without a reason'), ...(failure ? { failure } : {}) }
}

/**
 * A failure that will not pass by itself (bad key, no credit, no such model, no key at all), so
 * a job must not open. A rate limit, an overload, a 5xx or a moment unreachable is left to the
 * job's own retries.
 */
export function isLasting(r: ProbeResult): boolean {
  if (r.ok) return false
  const f = r.failure
  if (f === undefined) return false
  if ([401, 402, 403, 404].includes(f.http_status)) return true
  if (f.error_code === 'no_key') return true
  return f.http_status === 400 && /credit|balance|quota|model/i.test(`${f.error_code} ${f.error_message}`)
}

/** The same line the gate writes, for a failure that came without one. */
export function lineOf(f: ModelFailure): string {
  const head = f.http_status === 0 ? `${f.provider} unreachable` : `${f.provider} ${f.http_status}`
  const what = f.error_message || f.error_code || 'no reason given'
  return `${head} ${what} (model ${f.model}${f.request_id ? `, request ${f.request_id}` : ''})`
}

/**
 * The error book entry for a failed model call. The message holds only provider, status, error
 * code and model, so every failure of one kind is one class; the provider's own words (which
 * never carry the user's text: they describe the key, the account or the request's size) and the
 * request id go in the detail. `where` says what was asking: a job's start, a running job, or
 * health_check.
 */
export function failureEntry(f: ModelFailure, where: 'start' | 'job' | 'ask' | 'health', job?: string, at?: number): ErrorInput {
  const status = f.http_status === 0 ? 'unreachable' : String(f.http_status)
  const code = f.error_code && f.error_code !== status ? ` ${f.error_code}` : ''
  return {
    ...(at === undefined ? {} : { at }),
    source: 'alfred',
    device: 'server',
    severity: 'error',
    kind: MODEL_FAILED_KIND,
    message: `${f.provider} ${status}${code} (model ${f.model})`,
    detail: [`${where}${job ? ` ${job}` : ''}`, f.error_message, f.request_id ? `request ${f.request_id}` : ''].filter(Boolean).join('; '),
  }
}
