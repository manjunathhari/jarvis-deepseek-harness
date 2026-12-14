// A fake PC for Dan's hands (pc-control.ts): answers pc.call the way the PC's guard
// (app/dan-desk) trims agent-desktop 1.4.1, from a small model of open windows.
// `elements` maps a window id to a function (snapshot id, how many snapshots of it so far) => elements.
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
      { id: 'w-1', app: 'notepad.exe', title: 'Untitled - Notepad', focused: false, width: 768, height: 519 },
      // The PC's guard drops windows of other apps; one slipping through checks the relay's own filter.
      { id: 'w-2', app: 'OUTLOOK.EXE', title: 'Inbox - private mail', focused: true, width: 900, height: 700 },
    ],
    other: 2,
    elements,
    reads: {},
    calls: [],
  }
  const link = {
    async call(tool, args) {
      state.calls.push({ tool, args })
      if (fail[tool] !== undefined) return typeof fail[tool] === 'string' ? { ok: false, error: fail[tool] } : { ok: true, text: JSON.stringify({ ok: false, error: fail[tool] }) }
      const ok = data => ({ ok: true, text: JSON.stringify({ ok: true, ...data }) })
      switch (tool) {
        case 'desktop_list_windows':
          return ok({ windows: state.windows, other: state.other, dialogs: state.dialogs ?? {} })
        case 'desktop_snapshot': {
          const w = state.windows.find(x => x.id === args.window_id)
          if (w === undefined) return { ok: false, error: 'refused on the PC: that window was not in a window list from this PC' }
          const snap = `s${++n}`
          state.reads[w.id] = (state.reads[w.id] ?? 0) + 1
          const els = (state.elements[w.id] ?? notepadElements)(snap, state.reads[w.id])
          return ok({ snapshot: snap, window: w.id, app: w.app, complete: true, elements: els, more: 0 })
        }
        case 'desktop_launch': {
          const id = `w-${10 + state.windows.length}`
          const app = args.app === 'calc' ? 'CalculatorApp.exe' : `${args.app}.exe`
          state.windows.push({ id, app, title: args.app === 'calc' ? 'Calculator' : `Untitled - ${args.app}`, focused: false, width: 400, height: 500 })
          return ok({ app: app.toLowerCase() })
        }
        default:
          return ok({ verified: true })
      }
    },
  }
  return { link, state }
}
