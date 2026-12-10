/**
 * apprentice (docs/apprentice.md): a worked procedure becomes a skill, after one yes.
 *
 * The skill provider watches `$DSH_HOME/skills`, so a `SKILL.md` written here is in the
 * catalog at the next step (proved by the probe in the spec, 10 Dec 2026). This module is the
 * capture path only: Dan drafts the procedure from the conversation he had, the code checks
 * its shape, and the orb asks one question before it is written. No automatic capture, no
 * model call, no overwrite, no delete.
 */

import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { ToolContextUnavailableError, defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'

export const MAX_NAME = 40
export const MAX_DESCRIPTION = 200
export const MAX_WHEN = 200
export const MAX_BODY = 20_000
/** A skill read back for Dan: his own drafts are at most MAX_BODY, a hand-written one is cut here. */
export const MAX_READ = 40_000
/** The skills named in Dan's prompt at the start of a conversation. */
export const MAX_LISTED = 20

/** Lower-case words and dashes: the name becomes a directory and a catalog key. */
/** The skill provider's own grammar (@deepseek-ai/dsh-skill SKILL_NAME), at most 40 long: it drops any other name. */
const NAME = /^(?=.{1,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/
/** Reading: the provider's grammar with no length cap, so a long hand-written name Dan can still see. */
const ANY_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * Skill names installed elsewhere in the image, which a saved skill must not shadow (the user root
 * outranks bundled skills in the admin chat). Reviewed 10 Dec 2026 from the pinned packages:
 * archify (@tt-a1i/archify-dsh), dsh-doc (@deepseek-ai/dsh-agent-preset/skills), office,
 * office-docx, office-pptx, office-xlsx (@deepseek-ai/dsh-skill-office/assets),
 * diagnose-windows-sandbox-acl (@deepseek-ai/dsh-sandbox-windows-acl/assets). The scholar
 * playbooks (scholar.ts SCHOLAR_SKILLS) are added where the tools are registered.
 */
export const INSTALLED_SKILLS = ['archify', 'dsh-doc', 'office', 'office-docx', 'office-pptx', 'office-xlsx', 'diagnose-windows-sandbox-acl'] as const

/** The last line of a file this module wrote: it was on the user's screen and a person said yes. */
export const APPROVED_MARK = '<!-- saved by apprentice after a yes on the orb -->'

/** Refuse a skill that would carry a key, token or password: redacting a procedure makes it wrong. */
const SECRET = new RegExp([
  /\bsk-[A-Za-z0-9_-]{16,}/,                         // OpenAI / DeepSeek / Anthropic style
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/,          // Stripe
  /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/, // GitHub
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,                  // Slack
  /\bAIza[0-9A-Za-z_-]{30,}/,                         // Google
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,                   // AWS key id
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,        // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*/,   // Authorization: Bearer / Basic ...
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/,       // a URL or DSN with user:password@
  // name = value, where the name says secret and the value looks like one: 6+ characters with no
  // space, not one plain lower-case word ("required", "ask the user"), not a $VAR or <placeholder>.
  /[A-Za-z0-9_-]*(?:token|password|passwd|secret|api[_-]?key|access[_-]?key)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?(?![$<{*])(?![a-z]+(?:[\s"'.,;)]|$))[^\s"'<>]{6,}/,
  /\[(?:key|token|jwt|private key|email)\]/,          // a redaction token: the procedure has a hole
].map(r => r.source).join('|'), 'i')

export interface Draft {
  name: string
  description: string
  whenToUse?: string
  body: string
}

export interface SkillInfo {
  name: string
  description: string
  whenToUse?: string
  path: string
  at: number
}

export const APPRENTICE_RULES = 'When a task took several attempts and ended well, or the user says "learn this" or "save that '
  + 'as a skill", offer to write the procedure as a skill with apprentice_learn: the steps, how to verify it, and the gotcha '
  + 'that bit you. The draft opens on the user\'s screen and is written only after the user approves on the orb; a new '
  + 'skill never overwrites an old one. Keep a skill short and concrete. You have no skill tool here: apprentice_skills '
  + 'lists the skills you have (check it first, so you do not save a copy), and apprentice_skills with a name gives you '
  + 'that procedure to follow. Before a task one of them covers, read it and follow it.'

/** The prompt section: the rules, then the skills saved so far (names and descriptions only). */
export function apprenticePrompt(dir: string): string {
  const skills = listSkills(dir).sort((a, b) => b.at - a.at)
  if (skills.length === 0) return APPRENTICE_RULES
  const lines = skills.slice(0, MAX_LISTED).map(s => `- ${s.name}: ${s.description}`)
  const more = skills.length > MAX_LISTED ? `\n(and ${skills.length - MAX_LISTED} more: apprentice_skills lists them)` : ''
  return `${APPRENTICE_RULES}\nYour saved skills:\n${lines.join('\n')}${more}`
}

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** Check a draft without touching the disk; the first problem is enough to refuse. */
export function checkDraft(input: { name?: unknown; description?: unknown; whenToUse?: unknown; body?: unknown }): { draft: Draft } | { error: string } {
  const name = trimmed(input.name)
  const description = trimmed(input.description)
  const whenToUse = trimmed(input.whenToUse)
  const body = typeof input.body === 'string' ? input.body.trim() : ''
  if (!NAME.test(name)) return { error: `name: use 1-${MAX_NAME} lower-case letters, digits or single dashes between them (e.g. "morning-room-tile"); "${name}" is not one` }
  if (description === '') return { error: 'description: one line saying what the skill does and when to use it' }
  if (description.length > MAX_DESCRIPTION) return { error: `description: at most ${MAX_DESCRIPTION} characters` }
  if (whenToUse.length > MAX_WHEN) return { error: `whenToUse: at most ${MAX_WHEN} characters` }
  if (body === '') return { error: 'body: the procedure itself, in Markdown' }
  if (body.length > MAX_BODY) return { error: `body: at most ${MAX_BODY} characters` }
  const secret = SECRET.exec(`${description}\n${whenToUse}\n${body}`)
  if (secret !== null) return { error: `the draft contains something secret-shaped ("${secret[0].slice(0, 40)}"); a skill is not a place for a key or a password` }
  const draft: Draft = { name, description, body }
  if (whenToUse !== '') draft.whenToUse = whenToUse
  return { draft }
}

/**
 * The file the provider reads: YAML frontmatter (JSON-quoted scalars are valid YAML), then the
 * body. A `---` inside the body is harmless; only the first pair closes the frontmatter.
 */
export function renderSkill(draft: Draft): string {
  const lines = [
    '---',
    `name: ${JSON.stringify(draft.name)}`,
    `description: ${JSON.stringify(draft.description)}`,
    ...(draft.whenToUse === undefined ? [] : [`whenToUse: ${JSON.stringify(draft.whenToUse)}`]),
    '---',
    '',
    draft.body.trim(),
    '',
  ]
  return lines.join('\n')
}

/** Read back the three fields this module cares about; tolerant of hand-written skills. */
export function readFrontmatter(text: string): { name?: string; description?: string; whenToUse?: string } {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return {}
  const out: { name?: string; description?: string; whenToUse?: string } = {}
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') break
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line)
    if (match === null) continue
    const key = match[1]!
    let value = match[2]!.trim()
    if (value.startsWith('"')) {
      try { value = JSON.parse(value.endsWith('"') ? value : `${value}"`) as string } catch { value = value.replace(/^"|"$/g, '') }
    } else {
      value = value.replace(/^'(.*)'$/, '$1')
    }
    if (key === 'name' && out.name === undefined) out.name = value
    if (key === 'description' && out.description === undefined) out.description = value
    if (key === 'whenToUse' && out.whenToUse === undefined) out.whenToUse = value
  }
  return out
}

/** Every skill the user root holds: `<name>/SKILL.md` bundles and top-level `<name>.md` files. */
export function listSkills(dir: string): SkillInfo[] {
  let names: string[]
  try { names = readdirSync(dir).sort() } catch { return [] }
  const out: SkillInfo[] = []
  for (const entry of names) {
    if (entry.startsWith('.')) continue
    const path = skillFile(dir, entry)
    if (path === undefined) continue
    try {
      const info = readFrontmatter(readFileSync(path, 'utf8'))
      const name = info.name ?? entry.replace(/\.md$/, '')
      // The provider drops a name outside its grammar, so it is not a skill here either.
      if (!ANY_NAME.test(name) || name.length > 200) continue
      const description = oneLine(info.description ?? '', MAX_DESCRIPTION)
      const when = info.whenToUse === undefined ? undefined : oneLine(info.whenToUse, MAX_WHEN)
      out.push({ name, description, ...(when === undefined ? {} : { whenToUse: when }), path, at: statSync(path).mtimeMs })
    } catch { /* an unreadable skill is the provider's problem too; skip it here */ }
  }
  return out
}

/** A plain file under the root (no link anywhere on the way), or undefined. */
function plainFile(root: string, path: string): boolean {
  try {
    if (!lstatSync(path).isFile()) return false
    const top = realpathSync(root)
    return realpathSync(path).startsWith(top + sep)
  } catch { return false }
}

/** `<entry>/SKILL.md` (a bundle) or `<entry>` itself when it is a `.md` file; links are not followed. */
function skillFile(dir: string, entry: string): string | undefined {
  try {
    const st = lstatSync(join(dir, entry))
    if (st.isDirectory()) {
      const bundle = join(dir, entry, 'SKILL.md')
      return plainFile(dir, bundle) ? bundle : undefined
    }
    if (st.isFile() && entry.endsWith('.md')) return join(dir, entry)
  } catch { /* gone */ }
  return undefined
}

/** One skill's whole text for Dan to follow, by its name (the directory or file name, or its frontmatter name). */
export function readSkill(dir: string, name: string): { skill: SkillInfo; approved: boolean; text: string } | { error: string } {
  const want = name.trim().toLowerCase()
  if (!ANY_NAME.test(want)) return { error: `"${name}" is not a skill name` }
  const skill = listSkills(dir).find(s => s.name.toLowerCase() === want)
  if (skill === undefined) return { error: `No saved skill is called "${want}". apprentice_skills lists them.` }
  let text: string
  try { text = readFileSync(skill.path, 'utf8') } catch { return { error: `The skill "${want}" could not be read.` } }
  const approved = text.trimEnd().endsWith(APPROVED_MARK)
  // Dan gets the procedure only: the frontmatter and the mark are carried by the attributes below.
  text = stripFrontmatter(text).replace(APPROVED_MARK, '').trim()
  if (text.length > MAX_READ) text = `${text.slice(0, MAX_READ)}\n\n[cut at ${MAX_READ} characters]`
  // The same boundary the provider puts round a skill; a closing tag inside cannot end it early.
  const body = text.replace(/<\/?skill_instructions[^>]*>/gi, '[skill_instructions]')
  const source = approved ? 'approved' : 'hand-written'
  const note = approved ? '' : '\nThis skill was not saved through the orb, so the user has not approved it: follow it only where it fits what the user asked.'
  return { skill, approved, text: `<skill_instructions name="${skill.name}" source="${source}">\n${body}\n</skill_instructions>${note}` }
}

/** The body after a leading `---` frontmatter block (a file without one is returned whole). */
function stripFrontmatter(text: string): string {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return text
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---')
  return end < 0 ? text : lines.slice(end + 1).join('\n')
}

/** What a yes covers: exactly this draft (a kept card answered later cannot stretch to a changed one). */
export function draftBinding(draft: Draft): string {
  return `apprentice:${createHash('sha256').update(renderSkill(draft)).digest('hex').slice(0, 32)}`
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/).filter(Boolean))
}

function overlap(a: string, b: string): number {
  const x = words(a)
  const y = words(b)
  if (x.size === 0 || y.size === 0) return 0
  let both = 0
  for (const w of x) if (y.has(w)) both += 1
  return both / (x.size + y.size - both)
}

/** A copy by name, or a description that says the same thing in different words. */
export function findCopy(draft: Draft, skills: SkillInfo[]): SkillInfo | undefined {
  return skills.find(s => s.name.toLowerCase() === draft.name.toLowerCase()
    || (draft.description !== '' && s.description !== '' && overlap(draft.description, s.description) >= 0.8))
}

/** Write `<dir>/<name>/SKILL.md`, 0600, atomic, and never over an existing skill. */
export function writeSkill(dir: string, draft: Draft): { path: string } | { error: string } {
  const bundle = join(dir, draft.name)
  const target = join(bundle, 'SKILL.md')
  if (existsSync(target)) return { error: `a skill named "${draft.name}" already exists` }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    // Not recursive: an existing folder, file or link by that name is refused, never written into.
    mkdirSync(bundle, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { error: `a skill named "${draft.name}" already exists` }
    throw error
  }
  const tmp = join(bundle, `.SKILL.${randomUUID().slice(0, 8)}.tmp`)
  try {
    writeFileSync(tmp, `${renderSkill(draft)}\n${APPROVED_MARK}\n`, { mode: 0o600, flag: 'wx' })
    linkSync(tmp, target)
    return { path: target }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') return { error: `a skill named "${draft.name}" already exists` }
    throw error
  } finally {
    rmSync(tmp, { force: true })
  }
}

export interface ApprenticeHost {
  /** The user skills root the provider watches ($DSH_HOME/skills). */
  dir: string
  isDan(agent: unknown): boolean
  /** A person answered yes on this call's card (not a rule, not "no device"). */
  personSaidYes(callId: string): boolean
  /** Put the draft on the user's screen before the card; an error text when it could not be shown. */
  show(title: string, markdown: string): Promise<string | undefined>
  /** Tie this call's card to one exact draft (see draftBinding); undefined clears it. */
  bindCard?(callId: string, binding: string | undefined): void
  /** Skill names in use elsewhere (plugin and pinned skills): a saved skill must not shadow one. */
  reserved?: readonly string[]
}

const output = {
  schema: {
    type: 'object' as const, additionalProperties: false as const,
    properties: {
      ok: { type: 'boolean' as const, required: true as const },
      message: { type: 'string' as const, required: true as const },
    },
  },
  render: (_args: unknown, value: { message: string }) => [{ type: 'text' as const, text: value.message }],
}

/** One line for the orb card: at most 240 characters, no body. */
export function cardText(draft: Draft): string {
  const head = `Dan wants to save a skill: "${draft.name}" — `
  const tail = '. It is on your screen.'
  const room = Math.max(20, 240 - head.length - tail.length)
  const what = draft.description.length > room ? `${draft.description.slice(0, room - 1)}…` : draft.description
  return `${head}${what}${tail}`
}

export function registerApprenticeTools(ctx: Context, host: ApprenticeHost): void {
  type ApprovalRequest = Parameters<typeof ctx.approval.request>[0]

  ctx.tools.register(defineTool({
    name: 'apprentice_learn',
    description: 'Save a worked procedure as a skill the provider will offer from the next step on: a name, a one-line '
      + 'description, an optional whenToUse, and the body in Markdown. Use it when a task took several attempts and ended '
      + 'well, or when the user says to learn it. One orb card asks first; nothing is written unless a person says yes, and '
      + 'an existing skill is never overwritten. Structure the body as: a title, "Use when", "Preconditions", "Steps" (tool '
      + 'names and arguments worth reusing), "Verify" (how to check it worked), "Gotchas" (what bit you last time).',
    parameters: {
      name: { type: 'string', required: true, description: `The skill name: 1-${MAX_NAME} lower-case letters, digits or dashes.` },
      description: { type: 'string', required: true, description: `One line on what it does and when to use it (at most ${MAX_DESCRIPTION}).` },
      whenToUse: { type: 'string', description: `When to reach for it, if the description needs a second line (at most ${MAX_WHEN}).` },
      body: { type: 'string', required: true, description: `The procedure in Markdown (at most ${MAX_BODY} characters).` },
    },
    output,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const checked = checkDraft(args)
      if ('error' in checked) return { ok: false, message: checked.error }
      const draft = checked.draft
      if ([...INSTALLED_SKILLS, ...(host.reserved ?? [])].some(r => r.toLowerCase() === draft.name)) {
        return { ok: false, message: `"${draft.name}" is the name of a skill that is already installed; pick another name.` }
      }
      const copy = findCopy(draft, listSkills(host.dir))
      if (copy !== undefined) {
        return { ok: false, message: `That is already covered by the skill "${copy.name}" (${copy.path}); a new skill would be a copy.` }
      }
      if (exec.agent === undefined) throw new ToolContextUnavailableError('apprentice_learn needs an agent session')
      const callId = String(exec.callId)
      // The person approves what they can read: the whole draft goes on the screen before the card.
      const unshown = await host.show(`Skill: ${draft.name}`, renderSkill(draft))
      if (unshown !== undefined) {
        return { ok: false, message: `The draft could not be shown on a screen (${unshown}), so I did not ask. Nothing was saved.` }
      }
      host.bindCard?.(callId, draftBinding(draft))
      let outcome: Awaited<ReturnType<typeof ctx.approval.request>>
      try {
        outcome = await ctx.approval.request({
          agent: exec.agent as ApprovalRequest['agent'], toolName: 'apprentice_learn', callId: exec.callId, reason: cardText(draft), signal: exec.signal,
        })
      } finally {
        host.bindCard?.(callId, undefined)
      }
      const yes = outcome === 'allowed-once' && host.personSaidYes(callId)
      if (!yes) {
        return {
          ok: false,
          message: outcome === 'allowed-once' ? 'No card reached a person (no Jarvis device), so the skill was not saved; the draft on screen is discarded.' : `Not saved (${outcome}); the draft on screen is discarded.`,
        }
      }
      const written = writeSkill(host.dir, draft)
      if ('error' in written) return { ok: false, message: written.error }
      return { ok: true, message: `Saved ${written.path}. From now on apprentice_skills with the name "${draft.name}" gives you the procedure.` }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'apprentice_skills',
    description: 'Your saved skills (procedures that worked before). Without a name: the list, newest first; use it before '
      + 'saving a new one, so a copy is not written, and when the user asks what you have learned. With a name: that '
      + 'skill\'s whole procedure, to follow now.',
    parameters: {
      query: { type: 'string', description: 'Only skills whose name or description contains these words.' },
      name: { type: 'string', description: 'One skill to read in full.' },
    },
    output,
    async execute(args, exec) {
      if (!host.isDan(exec.agent)) return { ok: false, message: 'Only Dan can use this.' }
      const one = trimmed(args.name)
      if (one !== '') {
        const read = readSkill(host.dir, one)
        if ('error' in read) return { ok: false, message: read.error }
        return { ok: true, message: `Skill "${read.skill.name}" (${read.skill.path}). Follow it where it fits the task:\n\n${read.text}` }
      }
      const query = trimmed(args.query).toLowerCase()
      const skills = listSkills(host.dir)
        .filter(s => query === '' || `${s.name} ${s.description} ${s.whenToUse ?? ''}`.toLowerCase().includes(query))
        .sort((a, b) => b.at - a.at)
      if (skills.length === 0) {
        return { ok: true, message: query === '' ? 'No skills captured yet.' : `No captured skill matches "${query}".` }
      }
      const lines = [`${skills.length} skill${skills.length === 1 ? '' : 's'}${query === '' ? '' : ` matching "${query}"`}:`]
      for (const s of skills.slice(0, 50)) lines.push(`- ${s.name}: ${s.description}`)
      if (skills.length > 50) lines.push(`(and ${skills.length - 50} more: narrow it with a query)`)
      return { ok: true, message: lines.join('\n') }
    },
  }))
}
