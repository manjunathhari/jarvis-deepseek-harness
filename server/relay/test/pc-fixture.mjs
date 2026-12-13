// A fake PC for Dan's hands (pc-control.ts): answers pc.call the way the PC's guard
// (app/dan-desk) trims agent-desktop 1.4.1, from a small model of open windows.
let n = 0
export const notepadElements = (snap, value = '') => [
  { d: 0, role: 'textfield', name: 'Text Editor', ref: `@${snap}:e1`, actions: ['SetValue', 'TypeText', 'Scroll', 'SetFocus'], ...(value ? { value } : {}) },
  { d: 0, role: 'menuitem', name: 'File', ref: `@${snap}:e13`, actions: ['Expand', 'Collapse', 'SetFocus'], states: ['collapsed', 'haspopup'] },
  { d: 0, role: 'menuitem', name: 'Edit', ref: `@${snap}:e14`, actions: ['Expand', 'Collapse', 'SetFocus'], states: ['collapsed', 'haspopup'] },
  { d: 0, role: 'button', name: 'Close', ref: `@${snap}:e12`, actions: ['Click'] },
  { d: 0, role: 'statictext', name: 'Ln 1, Col 1' },
]

export function fakePc({ windows, elements = {}, fail = {} } = {}) {
  const state = {
    windows: windows ?? [
      { id: 'w-1', app: 'notepad.exe', title: 'Untitled - Notepad', focused: false, bounds: { width: 768, height: 519 } },
      { id: 'w-2', app: 'OUTLOOK.EXE', title: 'Inbox - private mail', focused: true, bounds: { width: 900, height: 700 } },
    ],
    hidden: 2,
    elements,
    calls: [],
  }
  const link = {
    async call(tool, args) {
      state.calls.push({ tool, args })
      if (fail[tool] !== undefined) return typeof fail[tool] === 'string' ? { ok: false, error: fail[tool] } : { ok: true, text: JSON.stringify({ ok: false, error: fail[tool] }) }
      const ok = data => ({ ok: true, text: JSON.stringify({ ok: true, ...data }) })
      switch (tool) {
        case 'desktop_list_windows':
          return ok({ windows: state.windows, hidden: state.hidden })
        case 'desktop_snapshot': {
          const w = state.windows.find(x => x.id === args.window_id)
          if (w === undefined) return { ok: false, error: 'refused on the PC: that window was not in a window list from this PC' }
          const snap = `s${++n}`
          const els = (state.elements[w.id] ?? notepadElements)(snap)
          return ok({ snapshot: snap, window: w.id, app: w.app, complete: true, elements: els, more: 0 })
        }
        case 'desktop_launch': {
          const id = `w-${10 + state.windows.length}`
          const app = args.app === 'calc' ? 'CalculatorApp.exe' : `${args.app}.exe`
          state.windows.push({ id, app, title: args.app === 'calc' ? 'Calculator' : `Untitled - ${args.app}`, focused: false, bounds: { width: 400, height: 500 } })
          return ok({ app, window: { id, app, title: 'x' } })
        }
        default:
          return ok({ disposition: { delivery: 'delivered_verified', retry: 'unsafe' } })
      }
    },
  }
  return { link, state }
}
