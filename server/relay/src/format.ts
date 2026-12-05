/**
 * One-line confirmations for the window-manager tools, built from what the
 * PC reports back. Kept free of DSH imports so it can be unit-tested alone.
 * Coordinates are logical pixels relative to the monitor's work area.
 */

export interface WindowInfo {
  windowId: string
  title: string
  x: number
  y: number
  width: number
  height: number
  state: string
  monitor: number
  focused: boolean
  alwaysOnTop: boolean
}

export interface ScreenInfo {
  index: number
  name: string
  primary: boolean
  width: number
  height: number
  scalePercent: number
  workArea: { x: number; y: number; width: number; height: number }
}

const SPOT_WORDS: Record<string, string> = {
  'left': 'the left half',
  'right': 'the right half',
  'top-left': 'the top-left quarter',
  'top-right': 'the top-right quarter',
  'bottom-left': 'the bottom-left quarter',
  'bottom-right': 'the bottom-right quarter',
  'maximize': 'full screen',
}

export function rect(w: WindowInfo): string {
  return `(${w.x}, ${w.y}, ${w.width}x${w.height})`
}

function onMonitor(w: WindowInfo, screens: number | undefined): string {
  return screens !== undefined && screens > 1 ? ` on monitor ${w.monitor}` : ''
}

export function asWindow(data: unknown): WindowInfo | undefined {
  const w = (data as { window?: unknown } | undefined)?.window
  return typeof w === 'object' && w !== null && typeof (w as WindowInfo).windowId === 'string' ? w as WindowInfo : undefined
}

export function asWindows(data: unknown): WindowInfo[] {
  const list = (data as { windows?: unknown } | undefined)?.windows
  return Array.isArray(list) ? list.filter((w): w is WindowInfo => typeof w?.windowId === 'string') : []
}

export function asScreens(data: unknown): ScreenInfo[] {
  const list = (data as { screens?: unknown } | undefined)?.screens
  return Array.isArray(list) ? list.filter((s): s is ScreenInfo => typeof s?.index === 'number') : []
}

export function moved(w: WindowInfo, position: string | undefined, screens?: number): string {
  return `Moved ${w.windowId} to ${position === undefined ? '' : `${position} `}${rect(w)}${onMonitor(w, screens)}.`
}

export function resized(w: WindowInfo, preset: string | undefined): string {
  return `Resized ${w.windowId} to ${preset === undefined ? '' : `${preset} `}${w.width}x${w.height} at (${w.x}, ${w.y}).`
}

export function snapped(w: WindowInfo, to: string, screens?: number): string {
  if (to === 'maximize') return `Snapped ${w.windowId} to full screen${onMonitor(w, screens)}.`
  return `Snapped ${w.windowId} to ${SPOT_WORDS[to] ?? to} ${rect(w)}${onMonitor(w, screens)}.`
}

export function stateChanged(w: WindowInfo): string {
  return `${w.windowId} is now ${w.state}${w.state === 'normal' ? ` ${rect(w)}` : ''}.`
}

export function focused(w: WindowInfo, alwaysOnTop: boolean | undefined): string {
  const pin = alwaysOnTop === undefined ? '' : alwaysOnTop ? ', always on top' : ', no longer always on top'
  return `Brought ${w.windowId} to the front${pin}.`
}

export function arranged(windows: WindowInfo[], layout: string, monitor: number | undefined): string {
  const n = windows.length
  return `Arranged ${n} window${n === 1 ? '' : 's'} (${layout})${monitor === undefined ? '' : ` on monitor ${monitor}`}: `
    + windows.map(w => `${w.windowId} ${rect(w)}`).join(', ') + '.'
}

export function windowLine(w: WindowInfo & { kind?: string }, screens?: number): string {
  const flags = [w.state, ...(screens !== undefined && screens > 1 ? [`monitor ${w.monitor}`] : []), ...(w.focused ? ['focused'] : []), ...(w.alwaysOnTop ? ['on top'] : [])]
  return `${w.windowId}: "${w.title}" ${rect(w)} ${flags.join(', ')}`
}

export function screenLine(s: ScreenInfo): string {
  const wa = s.workArea
  return `Monitor ${s.index}${s.primary ? ' (primary)' : ''} "${s.name}": ${s.width}x${s.height} at ${s.scalePercent}%, `
    + `work area ${wa.width}x${wa.height} logical px (offset ${wa.x}, ${wa.y})`
}
