/**
 * evidence: Dan asks PubMed Ai (the user's own researcher, github.com/manjunathhari/pubmedgemini,
 * running beside Dan on the VPS) clinical evidence questions (docs/evidence.md).
 *
 * - PubMed Ai does all the work: PubMed and Europe PMC searches, the study list, the writer
 *   with its number and citation checks, GRADE certainty, the PDF. Dan only asks, follows the
 *   run, and shows the answer. Nothing of PubMed Ai's engine is copied here.
 * - The way in is PubMed Ai's "Dan's link" (`/dan/v1/...`), through its danlink proxy on the
 *   Docker network `pubmedgemini-danlink`, with a token. Runs are the user's own: they show in
 *   their PubMed Ai Library, count toward their daily free limit, and pass the same
 *   patient-details check (a question naming a patient is refused there, before anything is
 *   sent anywhere).
 * - The user's free Gemini key goes with each question (header), as their browser sends it;
 *   PubMed Ai never stores it. Never logged here.
 * - A run takes minutes. The relay checks on it in the background and tells Dan with an
 *   "[evidence update]" line, as helpers do.
 * Kept free of DSH imports (except defineTool, inside registerEvidenceTools) so the tests run it directly.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { FileSaver } from './files.js'

export const EVIDENCE_TOOLS = ['evidence_ask', 'evidence_status', 'evidence_show'] as const

export const EVIDENCE_RULES = `PubMed evidence: for a clinical question about treatments, operations, techniques or outcomes (e.g. "robotic vs laparoscopic ventral hernia repair", "drain or no drain after thyroidectomy"), use evidence_ask: it runs PubMed Ai, the user's own evidence researcher (PubMed and Europe PMC, the key trials and meta-analyses, every number checked against the abstracts, GRADE certainty). Prefer it to a web search or a scholar helper for such questions; scholar is for writing or reviewing papers. Write the question in plain clinical words, with the comparison; never put a patient's name, id, dates, phone or address in it (PubMed Ai refuses those). It runs in the background for a few minutes: say you've asked PubMed Ai, then stop. When it finishes you get a line starting "[evidence update]" (not from the user): tell the user in one short sentence and open the answer with evidence_show. Then save its PDF into the user's Dan folder with evidence_save_pdf (the user gets a yes card on the PC; target "phone" when they asked from the phone and the PC is offline), unless they said not to; the link evidence_show returns opens the full page in PubMed Ai. "How is the evidence search going" means evidence_status.`

const QUICK_MS = 15_000
/** Building the PDF (charts and all) takes PubMed Ai a few seconds. */
const PDF_MS = 60_000
const POLL_MS = 15_000
/** PubMed Ai's own hard stop is shorter; past this the run is reported as not finished. */
const MAX_WAIT_MS = 25 * 60_000
const KEEP = 20
/** PubMed Ai's own key shape (keycookie.KEY_PATTERN). */
const KEY = /^[A-Za-z0-9._-]{20,200}$/

type Fetch = typeof fetch

export interface EvidenceConfig {
  /** The danlink proxy, e.g. http://danlink:8100 (on the pubmedgemini-danlink network). */
  url: string
  token: string
  /** The user's free Gemini key, sent with each question. */
  geminiKey: string
  /** PubMed Ai's own web address (where the user signs in), for links to the run page and PDF. */
  webUrl?: string
}

export interface RunSummary {
  run_id: string
  status: string
  status_word: string
  finished: boolean
  error_kind: string | null
  step: string | null
  steps: number
  searches: number
  selected: number
  has_answer: boolean
  outcome: string | null
  page: string
}

export class EvidenceError extends Error {
  readonly kind: string
  constructor(kind: string, message: string) {
    super(message)
    this.kind = kind
  }
}

export class EvidenceClient {
  readonly url: string
  private readonly token: string
  private readonly key: string
  private readonly fetchImpl: Fetch
  constructor(config: EvidenceConfig, fetchImpl: Fetch = fetch) {
    this.url = config.url.replace(/\/+$/, '')
    this.token = config.token.trim()
    this.key = config.geminiKey.trim()
    this.fetchImpl = fetchImpl
  }

  /** Why the link cannot work, or undefined when it is set up. */
  get problem(): string | undefined {
    if (this.token.length < 32) return 'PubMed Ai is not linked (no JARVIS_EVIDENCE_TOKEN)'
    if (!KEY.test(this.key)) return 'PubMed Ai has no Gemini key (JARVIS_EVIDENCE_GEMINI_KEY)'
    return undefined
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = QUICK_MS): Promise<Response> {
    const problem = this.problem
    if (problem !== undefined) throw new EvidenceError('setup', problem)
    try {
      return await this.fetchImpl(`${this.url}/dan/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(method === 'POST' ? { 'x-gemini-key': this.key, 'content-type': 'application/json' } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      throw new EvidenceError('down', 'PubMed Ai is not answering')
    }
  }

  private static async fail(res: Response): Promise<never> {
    let data: { error?: unknown; message?: unknown } | undefined
    try { data = await res.json() as typeof data } catch { data = undefined }
    const kind = typeof data?.error === 'string' ? data.error : `http_${res.status}`
    const message = typeof data?.message === 'string' && data.message !== '' ? data.message : `PubMed Ai answered HTTP ${res.status}`
    throw new EvidenceError(kind, message.slice(0, 400))
  }

  async ask(question: string): Promise<{ runId: string; page: string }> {
    const res = await this.call('POST', '/runs', { question })
    if (res.status !== 202) {
      // An active run: say which, so Dan can follow it.
      if (res.status === 409) {
        let data: { page?: unknown } | undefined
        try { data = await res.clone().json() as typeof data } catch { data = undefined }
        const page = typeof data?.page === 'string' ? data.page : ''
        const id = /\/runs\/([0-9a-f-]{36})$/.exec(page)?.[1]
        throw new EvidenceError('active', `A PubMed Ai question is already running${id ? ` (run ${id})` : ''}. Wait for it, then ask again.`)
      }
      return EvidenceClient.fail(res)
    }
    const data = await res.json() as { run_id: string; page: string }
    return { runId: data.run_id, page: data.page }
  }

  async status(runId: string): Promise<RunSummary> {
    const res = await this.call('GET', `/runs/${encodeURIComponent(runId)}`)
    if (!res.ok) return EvidenceClient.fail(res)
    return await res.json() as RunSummary
  }

  /** The answer's PDF (PubMed Ai builds it on request). */
  async pdf(runId: string): Promise<Uint8Array> {
    const res = await this.call('GET', `/runs/${encodeURIComponent(runId)}/pdf`, undefined, PDF_MS)
    if (!res.ok) return EvidenceClient.fail(res)
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.length < 5 || String.fromCharCode(...bytes.subarray(0, 5)) !== '%PDF-') throw new EvidenceError('not_pdf', 'PubMed Ai did not send a PDF')
    return bytes
  }

  async text(runId: string): Promise<string> {
    const res = await this.call('GET', `/runs/${encodeURIComponent(runId)}/text`)
    if (!res.ok) return EvidenceClient.fail(res)
    return await res.text()
  }
}

/** PubMed Ai's plain-text answer as Markdown for the artifact panel. */
export function answerMarkdown(text: string, link?: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let first = true
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (first && line.trim() !== '') { out.push(`# ${esc(line.trim())}`); first = false; continue }
    const prevBlank = i === 0 || lines[i - 1]!.trim() === ''
    const nextFull = i + 1 < lines.length && lines[i + 1]!.trim() !== ''
    const heading = prevBlank && nextFull && line.length <= 160
      && (/^(Clinical practice|References)$/.test(line.trim()) || /^[^.[\]]+\((High|Moderate|Low|Very low)[^)]*\)$/.test(line.trim()))
    if (heading) out.push(`## ${esc(line.trim())}`)
    else if (/^PubMed Ai · /.test(line)) out.push(`*${esc(line.trim())}*`)
    else out.push(esc(line))
  }
  if (link) out.push('', `PDF and the full answer page (studies, forest plots, checks): ${link}`)
  return out.join('\n')
}

export interface Tracked {
  runId: string
  question: string
  owner: unknown
  started: number
  last?: RunSummary
  told: boolean
  gaveUp: boolean
}

export interface EvidenceDeps {
  client: EvidenceClient
  webUrl?: string
  /** An "[evidence update]" line for Dan, with the device that asked. */
  notify: (line: string, owner: unknown) => void
  now?: () => number
  pollMs?: number
  maxWaitMs?: number
  log?: (m: string) => void
}

/** The tools' behaviour, without DSH: used by registerEvidenceTools and by the tests. */
export class Evidence {
  readonly runs: Tracked[] = []
  private timer: NodeJS.Timeout | undefined
  private readonly d: Required<Omit<EvidenceDeps, 'webUrl' | 'log'>> & Pick<EvidenceDeps, 'webUrl' | 'log'>
  constructor(deps: EvidenceDeps) {
    this.d = { now: Date.now, pollMs: POLL_MS, maxWaitMs: MAX_WAIT_MS, ...deps }
  }

  link(runId: string): string | undefined {
    const base = this.d.webUrl?.replace(/\/+$/, '')
    return base ? `${base}/runs/${runId}` : undefined
  }

  find(runId?: string): Tracked | undefined {
    if (runId === undefined || runId === '') return this.runs.at(-1)
    return this.runs.find(r => r.runId === runId || r.runId.startsWith(runId))
  }

  async ask(question: string, owner: unknown): Promise<{ ok: boolean; message: string; runId?: string }> {
    const q = question.trim()
    if (q === '') return { ok: false, message: 'Give the clinical question.' }
    try {
      const { runId } = await this.d.client.ask(q)
      this.runs.push({ runId, question: q, owner, started: this.d.now(), told: false, gaveUp: false })
      while (this.runs.length > KEEP) this.runs.shift()
      this.schedule()
      return { ok: true, runId, message: `Asked PubMed Ai (run ${runId}). It usually takes 2 to 6 minutes; you will get an [evidence update] line when it finishes.` }
    } catch (e) {
      const err = e instanceof EvidenceError ? e : new EvidenceError('error', 'PubMed Ai could not be asked')
      return { ok: false, message: `PubMed Ai did not start it: ${err.message}` }
    }
  }

  private schedule(): void {
    if (this.timer !== undefined || !this.runs.some(r => !r.told && !r.gaveUp)) return
    this.timer = setTimeout(() => { this.timer = undefined; void this.poll().finally(() => this.schedule()) }, this.d.pollMs)
    this.timer.unref?.()
  }

  /** One round: check every unfinished run once. Public for the tests. */
  async poll(): Promise<void> {
    for (const r of this.runs.filter(x => !x.told && !x.gaveUp)) {
      try {
        r.last = await this.d.client.status(r.runId)
      } catch (e) {
        if (e instanceof EvidenceError && e.kind === 'not_found') {
          r.gaveUp = true
          this.d.notify(`PubMed Ai run ${r.runId} ("${short(r.question)}") is gone: it was deleted in PubMed Ai.`, r.owner)
          continue
        }
        this.d.log?.(`evidence: status check failed (${e instanceof EvidenceError ? e.kind : 'error'})`)
      }
      if (r.last?.finished) {
        r.told = true
        this.d.notify(noticeLine(r), r.owner)
      } else if (this.d.now() - r.started > this.d.maxWaitMs) {
        r.gaveUp = true
        this.d.notify(`PubMed Ai run ${r.runId} ("${short(r.question)}") has not finished after ${Math.round(this.d.maxWaitMs / 60_000)} minutes; I stopped watching it. evidence_status can still check it.`, r.owner)
      }
    }
  }

  async status(runId?: string): Promise<string> {
    const r = this.find(runId)
    const id = r?.runId ?? runId
    if (id === undefined || id === '') return 'No PubMed Ai questions asked yet.'
    try {
      const s = await this.d.client.status(id)
      if (r) r.last = s
      return statusText(s, r?.question)
    } catch (e) {
      return `Could not check run ${id}: ${e instanceof EvidenceError ? e.message : 'PubMed Ai did not answer'}`
    }
  }

  /** A finished answer's PDF and the file name to save it under (in a "PubMed Ai" folder). */
  async pdf(runId?: string): Promise<{ ok: true; bytes: Uint8Array; path: string } | { ok: false; message: string }> {
    const r = this.find(runId)
    const id = r?.runId ?? runId
    if (id === undefined || id === '') return { ok: false, message: 'No PubMed Ai answer to save yet.' }
    try {
      const bytes = await this.d.client.pdf(id)
      return { ok: true, bytes, path: pdfPath(r?.question ?? id, new Date(this.d.now())) }
    } catch (e) {
      const why = e instanceof EvidenceError ? e.message : 'PubMed Ai did not answer'
      return { ok: false, message: `Could not get the PDF for run ${id}: ${why}` }
    }
  }

  async show(runId?: string): Promise<{ ok: boolean; message: string; markdown?: string; title?: string; link?: string }> {
    const r = this.find(runId)
    const id = r?.runId ?? runId
    if (id === undefined || id === '') return { ok: false, message: 'No PubMed Ai answer to show yet.' }
    try {
      const text = await this.d.client.text(id)
      const link = this.link(id)
      const title = `Evidence: ${short(text.split('\n')[0] ?? r?.question ?? '', 70)}`
      if (r) r.told = true
      return { ok: true, message: '', markdown: answerMarkdown(text, link), title, ...(link ? { link } : {}) }
    } catch (e) {
      const why = e instanceof EvidenceError ? e.message : 'PubMed Ai did not answer'
      return { ok: false, message: `No answer to show for run ${id}: ${why}` }
    }
  }
}

/** "PubMed Ai/2026-12-09 robotic vs laparoscopic ventral hernia repair.pdf": safe on Windows and Android. */
export function pdfPath(question: string, when: Date): string {
  const day = when.toISOString().slice(0, 10)
  const words = question
    .replace(/^\s*use the evidence tool\s*[:,-]?\s*/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/[.\s]+/g, ' ').trim().slice(0, 70).trim()
  return `PubMed Ai/${day} ${words || 'evidence'}.pdf`
}

function short(s: string, n = 80): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

export function noticeLine(r: Tracked): string {
  const s = r.last!
  const head = `PubMed Ai run ${r.runId} ("${short(r.question)}") finished: ${s.status_word}`
  if (s.has_answer) return `${head}, answer ready from ${s.selected} selected studies${s.outcome ? ` (${s.outcome})` : ''}. Open it with evidence_show.`
  return `${head}, no answer${s.outcome ? `: ${s.outcome}` : ''}.`
}

export function statusText(s: RunSummary, question?: string): string {
  const q = question ? ` ("${short(question)}")` : ''
  if (!s.finished) {
    return `Run ${s.run_id}${q}: ${s.status_word}. ${s.searches} searches so far, ${s.selected} studies selected.${s.step ? ` Latest step: ${short(s.step, 160)}` : ''}`
  }
  return `Run ${s.run_id}${q}: ${s.status_word}.${s.has_answer ? ' The answer is ready (evidence_show).' : ' No answer.'}${s.outcome ? ` ${s.outcome}` : ''}`
}

export interface EvidenceHost {
  evidence: Evidence
  isDan: (agent: unknown) => boolean
  asker: () => unknown
  /** Open Markdown in the artifact panel; returns an error text when it could not. */
  showMarkdown: (title: string, markdown: string) => Promise<string | undefined>
  /** Save a whole file in the Dan folder after the user's yes (files.ts saveBytes). */
  saveFile?: FileSaver['saveBytes']
}

export function registerEvidenceTools(ctx: Context, host: EvidenceHost): void {
  const output = {
    schema: {
      type: 'object', additionalProperties: false,
      properties: { ok: { type: 'boolean', required: true }, message: { type: 'string', required: true } },
    } as const,
    render: (_a: unknown, v: { message: string }) => [{ type: 'text' as const, text: v.message }],
  }
  ctx.tools.register(defineTool({
    name: 'evidence_ask',
    description: 'Ask PubMed Ai, the user\'s own clinical evidence researcher, a clinical question (treatments, operations, techniques, outcomes). '
      + 'It searches PubMed and Europe PMC, selects the key trials and meta-analyses and writes a checked answer with GRADE certainty and a PDF. '
      + 'Runs in the background for a few minutes; you get an [evidence update] line when it finishes. One question at a time.',
    parameters: {
      question: { type: 'string', required: true, description: 'The clinical question in plain words, with the comparison, e.g. "In adults with ventral hernia, is robotic repair better than laparoscopic repair?". No patient details.' },
    },
    output,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      // Only ok and message: the output schema allows nothing else (runId is in the message).
      const r = await host.evidence.ask(String(args.question ?? ''), host.asker())
      return { ok: r.ok, message: r.message }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'evidence_status',
    description: 'How a PubMed Ai question is doing: its state, searches, selected studies and latest step. Without run_id, the latest one.',
    parameters: { run_id: { type: 'string', description: 'The run id evidence_ask gave (optional).' } },
    output,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      return { ok: true, message: await host.evidence.status(args.run_id === undefined ? undefined : String(args.run_id)) }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'evidence_show',
    description: 'Open a finished PubMed Ai answer in the artifact panel (bottom line, outcomes with certainty, clinical practice, references) and get the link to its PDF and full page in PubMed Ai. Without run_id, the latest one.',
    parameters: { run_id: { type: 'string', description: 'The run id (optional).' } },
    output,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const r = await host.evidence.show(args.run_id === undefined ? undefined : String(args.run_id))
      if (!r.ok) return { ok: false, message: r.message }
      const error = await host.showMarkdown(r.title!, r.markdown!)
      const link = r.link ? ` The PDF and full page are in PubMed Ai: ${r.link}` : ''
      return error === undefined
        ? { ok: true, message: `Opened "${r.title}" in the artifact panel.${link}` }
        : { ok: false, message: `The answer is ready but could not be shown (${error}).${link}` }
    },
  }))
  const saveFile = host.saveFile
  if (saveFile !== undefined) {
    ctx.tools.register(defineTool({
      name: 'evidence_save_pdf',
      description: 'Save a finished PubMed Ai answer\'s PDF (the full report: studies, outcomes, forest plots) into the user\'s Dan folder, under "PubMed Ai/". The user says yes on the device first. Without run_id, the latest one.',
      parameters: {
        run_id: { type: 'string', description: 'The run id (optional).' },
        target: { type: 'string', enum: ['pc', 'phone'], description: 'Which Dan folder: "pc" (default) or "phone".' },
      },
      output,
      async execute(args, exec) {
        if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
        const got = await host.evidence.pdf(args.run_id === undefined ? undefined : String(args.run_id))
        if (!got.ok) return { ok: false, message: got.message }
        const r = await saveFile(args.target === 'phone' ? 'phone' : 'pc', got.path, got.bytes, exec)
        return { ok: r.ok, message: r.message }
      },
    }))
  }
}
