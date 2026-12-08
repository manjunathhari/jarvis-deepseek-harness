/**
 * Archify for Dan (docs/archify.md): polished, checked diagram pages in the artifact panel.
 *
 * DSH's web profile switches its generic skill and bash tools off for Dan's session, so
 * Dan cannot run the Archify skill himself. These tools run it for him, on the server:
 * archify_guide hands him the example and schema for a diagram type, archify_draw
 * writes his diagram (JSON) under .archify/ in the working folder, runs Archify's full
 * `finalize` (validate, render, check, real-browser check) and, only when every gate
 * passes, shows the page as an artifact (a new one, or the next version of one).
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ArtifactRecord, ArtifactStore } from './artifacts.js'

export const ARCHIFY_TYPES = ['architecture', 'workflow', 'sequence', 'dataflow', 'lifecycle', 'erd', 'class', 'tree', 'timeline', 'waterfall'] as const
export type ArchifyType = typeof ARCHIFY_TYPES[number]

/** The example the skill's own Type router names for each type. */
const EXAMPLES: Record<ArchifyType, string> = {
  architecture: 'web-app.architecture.json',
  workflow: 'agent-tool-call.workflow.json',
  sequence: 'cache-miss-request.sequence.json',
  dataflow: 'product-analytics.dataflow.json',
  lifecycle: 'deployment-release.lifecycle.json',
  erd: 'orders.erd.json',
  class: 'payments.class.json',
  tree: 'payment-platform.tree.json',
  timeline: 'payment-incident.timeline.json',
  waterfall: 'checkout-request.waterfall.json',
}

export const MAX_DIAGRAM_CHARS = 60_000
const FINALIZE_TIMEOUT_MS = 180_000

export const ARCHIFY_RULES = `Archify diagrams: for a polished diagram (architecture, workflow, sequence, data flow, lifecycle or state, database tables (erd), class, tree, timeline, waterfall), use Archify instead of drawing it by hand. First call archify_guide with the type (once per type in a conversation) to see its example and schema. Then call archify_draw with the type, a short title and the whole diagram as JSON shaped like the example (fresh ids and wording; for architecture use "layout": {"mode": "auto"} and leave out positions). Archify checks it fully before anything is shown; if it fails, fix exactly what the errors say and call archify_draw again, at most three tries, then tell the user plainly that it did not pass and why. To revise a diagram, call get_artifact on it (it gives the diagram JSON), change that, and call archify_draw with the same artifactId: it becomes the next version. Say in one sentence what you drew.`

/** Find the installed Archify skill (the @tt-a1i/archify-dsh bundle in Dan's DSH profile), or undefined. */
export function findArchify(dshHome: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const tries: string[] = []
  if (env.ARCHIFY_SKILL_DIR) tries.push(env.ARCHIFY_SKILL_DIR)
  for (const profile of [env.JARVIS_DSH_PROFILE ?? 'jarvis']) {
    try {
      const pkg = createRequire(join(dshHome, 'profiles', profile, 'package.json')).resolve('@tt-a1i/archify-dsh/package.json')
      tries.push(join(dirname(pkg), 'skills', 'archify'))
    } catch { /* not installed in that profile */ }
  }
  return tries.find(d => existsSync(join(d, 'bin', 'archify.mjs')) && existsSync(join(d, 'examples')))
}

/** What archify_guide returns for one type: the example, then the type's schema (and the shared one on request). */
export function guideText(skillDir: string, type: ArchifyType, part: 'example' | 'common' | 'defaults' = 'example'): string {
  const read = (p: string) => { try { return readFileSync(join(skillDir, p), 'utf8') } catch { return '' } }
  if (part === 'common') return `Shared definitions (common.schema.json):\n${read('schemas/common.schema.json')}`
  if (part === 'defaults') return `Authoring defaults:\n${read('references/authoring-defaults.md')}`
  const example = read(join('examples', EXAMPLES[type]))
  const schema = read(join('schemas', `${type}.schema.json`))
  return [
    `Archify ${type} diagram. Write your diagram as JSON shaped like this example (it teaches shape, not facts: use fresh ids and wording).`,
    'archify_draw sets meta.output for you. Keep "meta": {"title": ..., "quality_profile": "showcase"}. Leave out optional presentation fields (subtitle, viewBox, via, labelAt) unless needed.',
    type === 'architecture' ? 'For architecture use "layout": {"mode": "auto"} and omit pos, row, col and size on components; the renderer places them.' : 'For this type, fields it references from the shared schema are in archify_guide part "common".',
    `\nExample (${EXAMPLES[type]}):\n${example}`,
    `\nSchema (${type}.schema.json):\n${schema}`,
  ].join('\n')
}

export function slug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'diagram'
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
}

/**
 * Check and prepare Dan's diagram: parse it, make its type match, and point its output into
 * its own folder under .archify/. Returns the candidate to write, or a reason to refuse.
 */
export function prepareCandidate(type: ArchifyType, title: string, diagram: unknown, dir: string, name: string): { candidate: Record<string, unknown>; quality: 'showcase' | 'standard' } | { error: string } {
  let value = diagram
  if (typeof value === 'string') {
    if (value.length > MAX_DIAGRAM_CHARS) return { error: `The diagram is more than ${MAX_DIAGRAM_CHARS.toLocaleString('en')} characters; make it smaller.` }
    try { value = JSON.parse(value) } catch (error) { return { error: `The diagram is not valid JSON: ${error instanceof Error ? error.message : String(error)}` } }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { error: 'The diagram must be one JSON object, shaped like the archify_guide example.' }
  const c = { ...(value as Record<string, unknown>) }
  if (c.diagram_type !== undefined && c.diagram_type !== type) return { error: `The diagram says diagram_type "${String(c.diagram_type)}" but type is "${type}".` }
  c.diagram_type = type
  c.schema_version ??= 1
  const meta = (typeof c.meta === 'object' && c.meta !== null && !Array.isArray(c.meta)) ? { ...(c.meta as Record<string, unknown>) } : {}
  meta.title ??= title
  meta.output = `${dir}/${name}.html`
  const quality = meta.quality_profile === 'standard' ? 'standard' : 'showcase'
  meta.quality_profile = quality
  c.meta = meta
  return { candidate: c, quality }
}

interface Diagnostic { code?: string; severity?: string; message?: string; supportedFixes?: string[] }
export interface FinalizeReceipt { ok?: boolean; status?: string; failedStage?: string; diagnostics?: Diagnostic[]; artifact?: { path?: string; bytes?: number } }

/** The few lines Dan needs to repair a failed finalize. */
export function failureText(r: FinalizeReceipt | undefined, raw: string): string {
  if (!r) return `Archify did not run properly: ${raw.trim().slice(0, 600) || 'no output'}`
  const lines = (r.diagnostics ?? []).filter(d => d.severity !== 'info').slice(0, 8)
    .map(d => `- ${d.code ?? 'error'}: ${d.message ?? ''}${d.supportedFixes?.[0] ? ` (fix: ${d.supportedFixes[0]})` : ''}`)
  return [`Archify did not pass (${r.status ?? 'failed'}${r.failedStage ? ` at ${r.failedStage}` : ''}). Nothing was shown.`, ...lines].join('\n')
}

export function parseReceipt(stdout: string): FinalizeReceipt | undefined {
  for (const line of stdout.trim().split('\n').reverse()) {
    try {
      const j = JSON.parse(line) as FinalizeReceipt & { command?: string }
      if (j && typeof j === 'object' && 'status' in j) return j
    } catch { /* not the receipt line */ }
  }
  return undefined
}

/** Only what Archify needs: no API keys or tokens from Dan's environment. */
export function archifyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ', 'NODE_ENV']
  const out: NodeJS.ProcessEnv = {}
  for (const k of keep) if (env[k] !== undefined) out[k] = env[k]
  for (const [k, v] of Object.entries(env)) if (k.startsWith('ARCHIFY_') && v !== undefined) out[k] = v
  out.ARCHIFY_UPDATE_CHECK_DISABLED = '1'
  return out
}

export type RunFinalize = (args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>

const defaultRun: RunFinalize = (args, cwd) => new Promise(resolve => {
  execFile(process.execPath, args, { cwd, env: archifyEnv(), timeout: FINALIZE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
    const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
    resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && !stdout ? error.message : '')) })
  })
})

/** The panel's own limit for a page from a file (artifacts.ts MAX_FILE_ARTIFACT_CHARS). */
export const MAX_SHOWN_CHARS = 1_600_000

const kb = (text: string): number => Math.ceil(Buffer.byteLength(text) / 1024)

/** Why a device would not show the page, in words Dan can pass on. An app from before 7 Dec 2026 shows at most 300,000 characters. */
export function showError(error: string | undefined, html: string): string {
  if (!error) return 'no device is connected. It is saved; it opens next time the panel is open.'
  const m = /at most (\d+) characters/.exec(error)
  if (m && Number(m[1]) < html.length) return `the Dan app on that device is too old: it shows pages up to ${Math.floor(Number(m[1]) / 1000)} KB and this one is ${kb(html)} KB. Install the latest Dan app (dan-android-87 or later on the phone) and ask again; this version is saved.`
  return error
}

/** What archify_draw needs from the artifact panel (artifacts.ts), passed in so this module stands alone in tests. */
export interface ArchifyPanel {
  store: ArtifactStore
  show: (r: ArtifactRecord) => Promise<{ ok: boolean; windowId?: string; error?: string }>
  /** A reason to refuse a page (too big), or undefined. */
  refuse: (html: string) => string | undefined
}

export function registerArchifyTools(ctx: Context, panel: ArchifyPanel, workspace: string, skillDir: string, run: RunFinalize = defaultRun): void {
  const { store } = panel
  let queue: Promise<unknown> = Promise.resolve()
  const oneAtATime = <T>(fn: () => Promise<T>): Promise<T> => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p }
  const output = {
    schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, artifactId: { type: 'string' }, version: { type: 'integer' }, file: { type: 'string' }, sizeKB: { type: 'integer' }, message: { type: 'string', required: true } } } as const,
    render: (_a: unknown, v: { message: string }) => [{ type: 'text' as const, text: v.message }],
  }

  ctx.tools.register(defineTool({
    name: 'archify_guide',
    description: 'How to write an Archify diagram of one type: a finished example and the JSON schema. Call it before your first archify_draw of that type.',
    parameters: {
      type: { type: 'string', required: true, enum: [...ARCHIFY_TYPES], description: 'The diagram type.' },
      part: { type: 'string', enum: ['example', 'common', 'defaults'], description: 'example (default): example + schema; common: shared schema definitions; defaults: layout and wording advice.' },
    },
    output,
    async execute(args) {
      return { ok: true, message: guideText(skillDir, args.type as ArchifyType, (args.part ?? 'example') as 'example' | 'common' | 'defaults') }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'archify_draw',
    description: 'Draw a checked, interactive diagram page with Archify and show it in the artifact panel. Archify validates, renders and opens it in a real browser first; '
      + 'only a diagram that passes every check is shown. With artifactId, it becomes the next version of that diagram.',
    parameters: {
      type: { type: 'string', required: true, enum: [...ARCHIFY_TYPES], description: 'The diagram type.' },
      title: { type: 'string', required: true, description: 'Short title, at most 60 characters.' },
      diagram: { type: 'string', required: true, description: 'The whole diagram as JSON, shaped like the archify_guide example for this type.' },
      artifactId: { type: 'string', description: 'To revise: the artifact of the diagram you drew before.' },
    },
    output,
    async execute(args) {
      const type = args.type as ArchifyType
      const before = args.artifactId === undefined ? undefined : store.get(args.artifactId)
      if (args.artifactId !== undefined && !before) return { ok: false, message: `No artifact ${args.artifactId}. Use list_artifacts to find it.` }
      if (before && before.type !== 'html') return { ok: false, message: `${before.artifactId} is not an Archify diagram (it is ${before.type}); draw a new one without artifactId.` }
      const name = slug(args.title)
      const dir = `.archify/${type}-${name}-${stamp()}`
      const prepared = prepareCandidate(type, args.title, args.diagram, dir, name)
      if ('error' in prepared) return { ok: false, message: prepared.error }
      return oneAtATime(async () => {
        mkdirSync(join(workspace, dir), { recursive: true })
        writeFileSync(join(workspace, dir, 'candidate.json'), `${JSON.stringify(prepared.candidate, null, 2)}\n`)
        const out = `${dir}/${name}.html`
        const t = Date.now()
        const r = await run([join(skillDir, 'bin', 'archify.mjs'), 'finalize', type, `${dir}/candidate.json`, out, '--quality', prepared.quality, '--json'], workspace)
        const receipt = parseReceipt(r.stdout)
        ctx.logger.info(`jarvis-relay: archify finalize ${type} ${dir} exit ${r.code} ${receipt?.status ?? 'no receipt'} in ${Date.now() - t} ms`)
        let html: string | undefined
        try { html = readFileSync(join(workspace, out), 'utf8') } catch { /* finalize stopped before it wrote the page */ }
        const page = html === undefined ? {} : { file: out, sizeKB: kb(html) }
        const where = html === undefined ? '' : ` The page is kept at ${out} (${kb(html)} KB).`
        if (r.code !== 0 || receipt?.ok !== true || receipt.status !== 'pass') return { ok: false, ...page, message: failureText(receipt, r.stderr || r.stdout) + where }
        if (html === undefined) return { ok: false, message: 'Archify passed but its page is missing. Nothing was shown.' }
        const why = panel.refuse(html)
        if (why) return { ok: false, ...page, message: `Too big to show: ${kb(html)} KB (limit ${Math.floor(MAX_SHOWN_CHARS / 1000)} KB). Nothing was shown and no version was made.${where} Make the diagram smaller (fewer components or cards).` }
        const rec = before ? store.update(before.artifactId, html, args.title, out)! : store.create('html', args.title, html, undefined, out)
        const version = rec.versions[rec.versions.length - 1]!.version
        const shown = await panel.show(rec)
        if (shown.ok) return { ok: true, artifactId: rec.artifactId, version, ...page, message: `Drew "${rec.title}" with Archify (all checks passed) and showed it as ${rec.artifactId} v${version}.${where}` }
        return { ok: false, artifactId: rec.artifactId, version, ...page, message: `Drew "${rec.title}" (${rec.artifactId} v${version}), but could not show it: ${showError(shown.error, html)}${where}` }
      })
    },
  }))
}
