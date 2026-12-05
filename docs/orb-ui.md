# The orb window

Jarvis on the desktop is one window with three states. Rust (`app/src-tauri/src/orb.rs`)
owns the window: its size and place, always on top, the tray icon, the right-click menu and
Win+Shift+J. The page (`app/ui/orb.*`) owns how each state looks, the chat panel and the
conversation.

![Orb only and the normal view, dark and light](orb-ui/orb-and-normal.png)

| State | What you see | Get there |
|---|---|---|
| Orb only | The glowing circle. It pulses while Jarvis listens, thinks or speaks. | `_`, Esc, menu > Minimize |
| Normal | The orb with its status, latest reply and message box. `_ □ X` shows on hover. | Click the orb, `□` in the maximized view |
| Maximized | The monitor the orb is on (minus the taskbar): the orb, chips for Jarvis's open windows, and the chat panel. | Double-click the orb, `□`, Ctrl+Shift+M |

![Maximized, chat docked right](orb-ui/max-chat-right.png)

## Moving and remembering

- Press on the orb and move to drag it, on any monitor. Windows does the drag; once the
  mouse is up, Rust snaps the window flush to a screen edge within 20 px, slides it fully
  back on screen, and saves the spot.
- What is saved is where the orb's centre is, in logical pixels from the top-left of that
  monitor's work area, plus the monitor's name (`orb.json` in the app's config folder).
  So the orb comes back to the same spot after a restart, at 100%, 125% or 150% scaling,
  and it stays put when the window grows into the normal view or shrinks to the circle.
  If that monitor is gone, it goes to the same spot on the primary monitor.
- Window sizes and where the orb sits inside them are in `desk.rs` (`ORB_MINI`,
  `ORB_NORMAL`) and in `orb.css`. Change both together.
- Always on top is on by default (menu or Settings to turn it off). The maximized view is
  never on top; instead Jarvis's own task windows float above it while it is open.

## Closing

X asks: hide to the tray (Jarvis keeps running, the link stays up) or quit. "Don't ask
again" remembers the answer. Alt+F4 on the orb hides it to the tray. The tray icon: left
click shows or hides; its menu has Show, Hide and Quit. Win+Shift+J shows or hides from
anywhere.

## Chat panel (maximized view)

- Docks left, right or bottom: drag its header to an edge, or use the `⇄` menu (or the
  orb's right-click menu > Dock chat).
- Drag its inner edge to resize. Each side keeps its own size (width for left/right,
  height for bottom).
- `_` collapses it to a thin tab (click to reopen), `□` fills the view with it (click
  again to go back), `X` hides it (the round chat button brings it back). None of these
  change the main view's state.
- Enter sends, Shift+Enter adds a line. It follows the newest message unless you have
  scrolled up; then "Jump to latest" appears.
- Dock side, sizes and open/collapsed/expanded/hidden are saved in `orb.json`.
- Your messages: right, blue `#2563EB`, white text. Jarvis: left, charcoal `#2D2D2D` with
  a sky-blue `#38BDF8` edge. Each has a name label and the time. The orb's glow uses the
  same blue. Light and dark follow Windows' app mode.

## The orb's look

- Inside the orb is a nebula drawn by a WebGL shader (`ui/nebula.js`), modelled on the
  butterfly nebula: two wings of blue gas with fine filaments stream out of a bright core.
  Idle: small and slow. Listening, thinking, speaking: the wings open and flow faster
  (fastest when thinking). Without WebGL the orb shows its plain glass gradient.
- The CSS glow and beat stay on the orb itself (breathing when idle, quicker pulses when busy).
- Under the orb is the voice line: glowing blue and violet waves. Calm when idle, stirred by
  your voice while listening, swelling with George's voice while he speaks (real levels from
  the mic and the speaker, via `jarvisVisuals.setLevelSource`), a light pulse while thinking.
- The mic button sits in the middle of the voice line. In the orb-only view there is no line,
  so the mic sits on the orb's centre. The message bar has no mic.
- The conversation lives in the page for as long as Jarvis runs (last 500 messages). It
  survives link drops and reconnects; it is not written to disk.

## Keyboard

| Keys | Does |
|---|---|
| Win+Shift+J | Show or hide Jarvis (global) |
| Esc | Stop a reply that is still coming; otherwise shrink to the orb |
| Ctrl+Shift+M | Maximize or restore |

## Hook for voice

The voice layer drives the orb only through `window.jarvisOrb`:

```js
jarvisOrb.setVoiceState('listening' | 'speaking' | null) // orb animation while the mic or speaker is busy
jarvisOrb.say(text, { via: 'voice' })   // send what was heard; it shows in the chat like typed text
const off = jarvisOrb.onFrame((frame) => { /* 'text' deltas to speak, 'turn.end' */ })
jarvisOrb.stop()                        // cancel the reply in flight (barge-in)
jarvisOrb.mode()                        // 'mini' | 'normal' | 'max'
```

The orb's look is decided in one place (`refreshActivity` in `orb.js`): offline, then an
approval waiting, then listening, then speaking, then thinking, then idle.
