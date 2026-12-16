# Quick-access rail

A column of buttons on the right of the conversation, opposite the artefact tray: places to
go, where the tray holds things made. Mock agreed with Manj on 12 December 2026 ("Phone mock:
quick-access panel buttons"). The tray on the left is untouched and the two never merge.

## The buttons

| Button | Opens | How |
|---|---|---|
| Morning Room (`#d9a15b`) | The room, full screen on the phone, its own window on the PC | `rail.open {panel: morning}` → the relay's own room opener (`roomOps.show(device, view, { to: client })`) → `rail.opened` with the window. Only that one `window.open` is addressed to the tapping device (`WindowBridge.command(frame, timeout, to)`); Dan's own windows and desk commands in a running turn are not redirected |
| Jeeves (`#9b8cd0`) | The latest brief (the `jeeves_brief` artefact), plus a line "N ideas wait on your yes or no" | `rail.open {panel: jeeves}` → the tray's `showOnDevice` for the brief's artefact → `rail.opened` |
| Board (`#68b3b0`) | Sightglass's address with Copy, and "Only you can open the board ... Dan cannot open it." | Nothing is sent. The address comes from the `rail` frame (the page's live address), never from the client. The rail never opens it and never says whether it is open. With no address it says only that the page is not being served (or that the address has not arrived yet). "Dan cannot open it" rests on his browser refusing private and tailnet addresses (`browse-policy.ts`: `.ts.net` and CGNAT are off limits), not on this rail. |
| Errors (`#d1736a`) | The existing Errors panel, read-only, in the browser | The app opens the address it kept from the `rail` frame (`rail_open errors`), like the admin screen; on the phone only a `*.ts.net` address |
| Admin (`#38BDF8`, shield) | The admin monitor's job card (Now tab: the run an Admin Queue wake started) and the admin's kept jobs (Jobs tab: search, filters; long press or double click opens it) | The rail's own sheet; Open answer = `rail_open admin`, Open the admin chat = `open_admin`. See [admin-monitor.md](admin-monitor.md) |

One list (`REGISTRY` in `app/ui/rail.js`) holds `{id, name, icon, accent, opener, badge}`: a
fifth button is one more entry. No placeholder slots. The rail scrolls if it ever runs out of room.

## Behaviour

- Buttons 44 px, 8 px apart, 6 px in from the right edge (and inside the safe area). The phone's
  rail starts under the conversation's name and always ends above the message box; with the
  keyboard up it shrinks and scrolls, and with no room for one button it is not shown. On the PC
  it is a strip inside the chat column's right edge in the full view only (never over the tray
  or the artefact panel, which is its own window).
- Selected = accent at 17 per cent with a solid accent border, until the panel closes: the
  window card or window goes, the phone's "‹ Chat", the Board sheet's ✕ or Esc, or (Errors) the
  app coming back from the browser. On the phone a second tap on the active button goes back to
  the chat; on the PC it brings the window forward.
- Over a window card (phone) only the active button stays, as the way back. Settings, the
  screenshot viewer and the tray drawer hide the rail.
- Badges: Jeeves = ideas raised with the user and still `new`, plus reflections in state `raised` (a brief showed them; `new` means not yet shown) (`undecidedCount` in jeeves.ts). Errors =
  error classes in the `rail` frame this device has not seen since it last opened the panel
  (kept in `localStorage dan.rail.errorsSeen`; the first time, what is already there is not new).
  They count as seen only once the panel has actually opened, and only from a list the server
  sent. The list in hand can be up to 20 s old, so the first list the server sends after the panel
  opened (within a minute) counts as seen too. Where storage is unavailable, a per-session map keeps
  the same behaviour until the app closes; once a write has failed, that map is read first, so an
  older stored list never wins.
  No badge at zero; none on Morning Room or Board.
- Settings > Conversation: "Show the quick-access buttons", per device (`localStorage dan.rail`),
  on by default; app updates keep it.
- Long-press on the phone and hover on the PC show the button's name.

## Tests

- `server/relay/test/rail.test.mjs`: the frame, what a tap opens, `rail.open` refuses board and
  errors, the error book's new-class list. `jeeves.test.mjs`: the badge count through the real
  idea and reflection states. `morning.test.mjs`: a tap's room goes to the tapping device only.
- `server/test/fake-pc.mjs` (end to end): the rail frame on connect, Morning Room from the phone
  lands on the phone and nothing of it on the PC, Jeeves answers, `board` is refused by the gate.
- `server/gate` `rail_frames`: the gate's checks for the three frames.
- `app/src-tauri` `rail_urls`; `node app/ui-check/rail.mjs [shots]`: each button opens the right
  thing only, Board never claims a state, badges, no overlap at 360x640, 412x915, with the
  keyboard and the tray, and the setting surviving a restart.
