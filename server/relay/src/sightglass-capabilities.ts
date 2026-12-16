/**
 * Sightglass's capability manifest (docs/sightglass.md): what the system can and cannot do,
 * with the evidence for each "yes" and a stated reason for each declared "no". It is a TS
 * module rather than a JSON file so it ships inside the bundle (the package ships dist/ only).
 *
 * Read-only: nothing here writes, spawns or calls a model. Kept free of Node and DSH imports.
 *
 *   present: 'derived' → resolved at ask time from `evidence` (tool:<name> registered,
 *                        env:<VAR> set and not "0", plugin:<bundle> pinned in the profile).
 *   present: false     → a declared absence, with a reason. The only way to get a confident "absent".
 *   not listed         → "unknown: not in the capability manifest". Never "probably not".
 */

export interface Capability {
  id: string
  label: string
  present: 'derived' | false
  /** For derived: tool:<name>, env:<VAR> or plugin:<bundle>. */
  evidence?: string
  /** For a declared absence: why, at most 120 characters. */
  reason?: string
}

export interface Manifest {
  version: 1
  /** Expected tools by group: the `tools` question compares these with the registry. */
  groups: Record<string, string[]>
  capabilities: Capability[]
}

export const MANIFEST: Manifest = {
  version: 1,
  groups: {
    sightglass: ['sightglass_status', 'sightglass_ask', 'sightglass_propose'],
    pc: ['pc_look', 'pc_start', 'pc_open', 'pc_click', 'pc_type', 'pc_scroll', 'pc_done'],
    phone: ['phone_apps', 'phone_look', 'phone_open', 'phone_do', 'phone_run', 'phone_confirm_tap'],
    files: ['fs_read', 'fs_list', 'fs_info', 'fs_search', 'fs_write', 'fs_append', 'fs_copy', 'fs_move', 'fs_mkdir', 'fs_delete'],
    system: ['device_info', 'memory_info', 'network_info', 'disk_info', 'process_info', 'server_board'],
    errors: ['errors_find', 'errors_summary', 'errors_report', 'errors_forget', 'errors_panel'],
    health: ['health_check', 'performance', 'verify', 'verify_log'],
    video: ['video_probe', 'video_storyboard', 'video_subtitles', 'video_zoom'],
    web: ['lookout_search', 'lookout_read', 'lookout_weather', 'lookout_news', 'lookout_capture', 'lookout_compare'],
    browser: ['browse_open', 'browse_read', 'browse_look', 'browse_click', 'browse_type', 'browse_close', 'browse_live'],
    morning: ['morning_open', 'morning_close', 'morning_review', 'morning_schedule', 'news_digest', 'top_story', 'room_tile'],
    youtube: ['yt_search', 'yt_play', 'yt_control', 'yt_status', 'yt_live', 'yt_channel'],
    alfred: ['alfred_start', 'alfred_status', 'alfred_jobs', 'alfred_audit', 'alfred_plan', 'alfred_approve', 'alfred_revise', 'alfred_cancel'],
    jeeves: ['jeeves_ask', 'jeeves_brief', 'jeeves_decide', 'jeeves_meet'],
    memory: ['remember', 'recall', 'forget'],
    reminders: ['todo', 'reminder'],
    documents: ['documents_find', 'documents_open', 'documents_save', 'documents_scan'],
    artifacts: ['open_artifact', 'update_artifact', 'get_artifact', 'list_artifacts'],
    windows: ['open_window', 'close_window', 'list_windows', 'update_window'],
    voice: ['voice_turns', 'voice_listen'],
    admin: ['admin_status'],
  },
  capabilities: [
    { id: 'video.storyboard', label: 'Turn a video into storyboard images', present: 'derived', evidence: 'tool:video_storyboard' },
    { id: 'video.subtitles', label: 'Read the words of a video from its captions', present: 'derived', evidence: 'tool:video_subtitles' },
    { id: 'pc.folder.read', label: 'Read files in the Dan folder on the PC or phone', present: 'derived', evidence: 'tool:fs_read' },
    { id: 'pc.folder.write', label: 'Write into the Dan folder on the PC or phone', present: 'derived', evidence: 'tool:fs_write' },
    { id: 'pc.desktop', label: 'Use apps on the PC (agent-desktop), when the user turns it on there', present: 'derived', evidence: 'tool:pc_look' },
    { id: 'phone.apps', label: 'Read the screens of the apps the user put in Dan\'s apps on the phone, and tap, type and scroll in them; book, order, pay or cancel only on the user\'s yes on the phone (never sign in, send or delete)', present: 'derived', evidence: 'tool:phone_look' },
    { id: 'web.search', label: 'Search the web', present: 'derived', evidence: 'tool:lookout_search' },
    { id: 'web.weather', label: 'Look up the weather', present: 'derived', evidence: 'tool:lookout_weather' },
    { id: 'web.browser', label: 'Use a web browser on the server', present: 'derived', evidence: 'tool:browse_open' },
    { id: 'memory.long_term', label: 'Remember facts between conversations', present: 'derived', evidence: 'tool:recall' },
    { id: 'reminders', label: 'Set reminders and keep a to-do list', present: 'derived', evidence: 'tool:reminder' },
    { id: 'alfred.coding', label: 'Hand a coding job to Alfred', present: 'derived', evidence: 'tool:alfred_start' },
    { id: 'alfred.audit', label: 'Read what Alfred actually did, from his audit log', present: 'derived', evidence: 'tool:alfred_audit' },
    { id: 'evidence.pubmed', label: 'Research medical evidence on PubMed', present: 'derived', evidence: 'tool:evidence_ask' },
    { id: 'diagrams', label: 'Draw architecture diagrams', present: 'derived', evidence: 'tool:archify_draw' },
    { id: 'documents.library', label: 'Find documents in the library', present: 'derived', evidence: 'tool:documents_find' },
    { id: 'verify.claims', label: 'Check a claim against files or a public page before calling it done', present: 'derived', evidence: 'tool:verify' },
    { id: 'errors.book', label: 'Look up what went wrong in the error book', present: 'derived', evidence: 'tool:errors_find' },
    { id: 'voice.turns', label: 'Turn detection: hear when the user has finished speaking (SAVA or classic), and read how each turn ended', present: 'derived', evidence: 'tool:voice_turns' },
    { id: 'voice.sleep', label: 'Sleep and wake: stop listening on request (sleep, mute, stop listening, or for a time) and wake by the microphone button', present: 'derived', evidence: 'tool:voice_listen' },
    { id: 'voice.wake_phrase', label: 'Wake by saying "wake up Dan" while asleep (phone only: a keyword spotter on the phone, Settings switch, nothing sent while asleep)', present: 'derived', evidence: 'tool:voice_listen' },
    { id: 'admin.monitor', label: 'Follow the DSH admin\'s run after an approved Admin Queue request wakes it (woken, working, answered, failed), read-only', present: 'derived', evidence: 'tool:admin_status' },
    { id: 'fax.send', label: 'Send a fax', present: false, reason: 'no tool, plugin, device link or service provides fax' },
    { id: 'phone.call', label: 'Make or answer a phone call', present: false, reason: 'no telephony tool or service is connected; the phone app carries chat and voice to Dan only' },
    { id: 'payments', label: 'Make a payment or buy something', present: false, reason: 'no payment tool, card or wallet is connected, by design' },
  ],
}

const STOP = new Set(['a', 'an', 'the', 'to', 'can', 'it', 'you', 'dan', 'be', 'able', 'of', 'for', 'and', 'or', 'do', 'does', 'is', 'my', 'me', 'i'])

/** The words a name is matched on: lower case, letters and digits, without little words. */
export function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(w => w !== '' && !STOP.has(w))
}

/**
 * The manifest entries a name refers to: the exact id first, else every entry whose label (or id)
 * contains all the name's words as whole words. No fuzzy scoring: a near miss finds nothing.
 */
export function lookup(name: string, manifest: Manifest = MANIFEST): Capability[] {
  const trimmed = name.trim().toLowerCase()
  const exact = manifest.capabilities.find(c => c.id === trimmed)
  if (exact !== undefined) return [exact]
  const want = words(trimmed)
  if (want.length === 0) return []
  return manifest.capabilities.filter(c => {
    const have = new Set([...words(c.label), ...words(c.id.replace(/[._]/g, ' '))])
    return want.every(w => have.has(w))
  })
}

export type Resolved =
  | { id: string; label: string; state: 'present'; evidence: string }
  | { id: string; label: string; state: 'absent'; reason: string }
  | { id: string; label: string; state: 'unknown'; reason: string }

export interface EvidenceDeps {
  tool(name: string): boolean
  env(name: string): string | undefined
  /** The bundles pinned in the profile, or undefined when the profile cannot be read. */
  pinned(): string[] | undefined
}

/** One entry resolved: a derived entry is present only when its evidence holds now. */
export function resolve(c: Capability, deps: EvidenceDeps): Resolved {
  if (c.present === false) return { id: c.id, label: c.label, state: 'absent', reason: c.reason ?? 'declared absent' }
  const ev = c.evidence ?? ''
  const colon = ev.indexOf(':')
  const form = colon > 0 ? ev.slice(0, colon) : ''
  const arg = colon > 0 ? ev.slice(colon + 1) : ''
  if (form === 'tool') {
    return deps.tool(arg)
      ? { id: c.id, label: c.label, state: 'present', evidence: `the tool ${arg} is registered` }
      : { id: c.id, label: c.label, state: 'absent', reason: `the tool ${arg} is not registered (switched off, or its plugin did not load)` }
  }
  if (form === 'env') {
    const v = (deps.env(arg) ?? '').trim()
    return v !== '' && v !== '0'
      ? { id: c.id, label: c.label, state: 'present', evidence: `${arg} is set` }
      : { id: c.id, label: c.label, state: 'absent', reason: `${arg} is not set` }
  }
  if (form === 'plugin') {
    const pinned = deps.pinned()
    if (pinned === undefined) return { id: c.id, label: c.label, state: 'unknown', reason: 'the profile could not be read' }
    return pinned.includes(arg)
      ? { id: c.id, label: c.label, state: 'present', evidence: `the bundle ${arg} is pinned in the profile` }
      : { id: c.id, label: c.label, state: 'absent', reason: `the bundle ${arg} is not pinned in the profile` }
  }
  return { id: c.id, label: c.label, state: 'unknown', reason: `the manifest entry has no evidence rule the board can check (${ev || 'none'})` }
}
