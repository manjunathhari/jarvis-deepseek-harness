/**
 * J-15: whether a connected app is new enough, from its own client.hello (PR 108): the build,
 * the commit and the window kinds it can show. An app that never says hello on its link is
 * older than 10 Dec (when the hello was added), so it is older than everything since.
 * Silence is not proof: a hello the gate refused reads the same, so the wording says "probably".
 * Read-only: nothing here sends anything, and an unknown device degrades to "unknown".
 */

export interface AppHello { build: string; commit: string; windowKinds: readonly string[] }

export interface AppInfo {
  device: string
  phone: boolean
  /** What the app said on its current link; undefined when it has not said hello on it. */
  hello?: AppHello
}

const who = (a: AppInfo) => (a.phone ? 'the phone app' : 'the PC app')
const build = (h: AppHello) => `build ${h.build}${h.commit ? ` (${h.commit.slice(0, 7)})` : ''}`

/** The window kinds this app should show but does not list (phone: without the PC-only kinds). */
export function missingKinds(a: AppInfo, kinds: readonly string[], pcOnly: readonly string[]): string[] {
  if (a.hello === undefined) return []
  return kinds.filter(k => !(a.phone && pcOnly.includes(k)) && !a.hello!.windowKinds.includes(k))
}

/** One line for health_check: ok, or why the app needs updating. */
export function appStatus(a: AppInfo | undefined, kinds: readonly string[], pcOnly: readonly string[]): { status: 'ok' | 'warn' | 'skipped'; detail: string } {
  if (a === undefined) return { status: 'skipped', detail: 'not connected, so its version is unknown' }
  if (a.hello === undefined) return { status: 'warn', detail: `${who(a)} does not report its build: it is older than 10 Dec (or its hello was not accepted), so it probably needs updating` }
  const gap = missingKinds(a, kinds, pcOnly)
  if (gap.length > 0) return { status: 'warn', detail: `${who(a)} (${build(a.hello)}) cannot show ${gap.join(', ')} windows: it needs updating` }
  return { status: 'ok', detail: `${build(a.hello)}, shows every window kind the server sends it` }
}

/**
 * Why this app cannot do a thing, if its hello says so; undefined when it can or nobody knows.
 * `kind`: a window kind about to be opened. With no kind: any app that says hello is new enough
 * for the older features (pop-out windows came before the hello), so only a silent one is old.
 */
export function tooOld(a: AppInfo | undefined, kind?: string): string | undefined {
  if (a === undefined) return undefined
  if (a.hello === undefined) return `${who(a)} does not report its build: it is older than 10 Dec (or its hello was not accepted), so the user should probably update it`
  if (kind !== undefined && !a.hello.windowKinds.includes(kind)) return `${who(a)} (${build(a.hello)}) cannot show ${kind} windows: the user should update it`
  return undefined
}
