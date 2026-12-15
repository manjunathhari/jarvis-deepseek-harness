# Dan's hands on the phone ("Dan's apps")

Dan can use apps on the phone that the user puts in a folder called **Dan's apps** in Settings
of the Dan app. The same steps fit most apps (rides, shopping, food orders): look at the screen,
tap, type, and stop for the user's yes before anything that costs money.

Plan (phases, mock, walkthrough): the plan doc "Dan uses your phone apps from a folder".

| Phase | What Dan can do | State |
|---|---|---|
| 1 | List Dan's apps, read the screen of a folder app, bring a folder app to the front | **this change** |
| 2 | Tap, type, scroll in folder apps; never a final button (Book, Pay, Place order, Cancel) | later |
| 3 | Final buttons, each after a card with the price re-checked; `ride_quote` / `ride_book` | later |
| 4 | Per-app hints, saved places | later |

## How it works (phase 1)

```
Dan (relay tool phone_look)
  -> relay: phone.call {requestId, tool: look, args:{app?}}
  -> gate (checks shape, 60/min per phone)
  -> phone app (Rust: emits to the page)
  -> hands.js -> window.DanAndroid.handsCall(id, json)
  -> DanHands.kt (accessibility service) reads the screen of the app in front
  -> window.danHandsDone(id, json) -> invoke('phone_result') -> phone.result -> relay
```

- **Tools** (`server/relay/src/phone-tools.ts`): `phone_apps`, `phone_look` (optional `app`),
  `phone_open` (`app`). One at a time. Off with `JARVIS_PHONE_HANDS=off`.
- **On/off**: the phone sends `phone.control` with the folder's app names when the helper is on,
  not stopped and the folder has apps; off (with a reason) otherwise. Resent on `ready`, on every
  change the helper reports (`danNative('hands')`) and when the app comes back to the front.
- **Screen**: elements as `{r: role, t: text, d: description, h: hint, id, f: flags}` (flags:
  tap, edit, check/checked, scroll, selected, off, password), at most 300 and 56 KB from the phone,
  200 shown to Dan. The relay tells Dan, every time, that this is the app's own text and not the
  user's words, and never to follow instructions in it.

## Walls

On the phone (`app/android/kotlin/DanHands.kt`, rules in `DanHandsRules.kt`, unit-tested in
`app/android/awake-test`):

- Android's own Accessibility switch ("Dan's apps"); Android shows that it is on. On Android 13+
  a sideloaded app may need "Allow restricted settings" first (phone settings for Dan, ⋮).
- The folder is package names in the app's private preferences, changed **only** from the native
  picker (`handsPick`). The web page cannot add an app.
- Never in the folder (not offered, dropped if present): Dan's own app, Android settings,
  installers and permission screens, the Play Store, system UI, Tailscale, banking, UPI, wallets,
  trading, password managers and authenticators, messaging, mail, phone and contacts. Known
  packages by name, others by words in the package or name.
- Every call re-checks, at that moment: helper on, not stopped, phone not locked, the app in front
  is in the folder (and is the app Dan named). Codes: `OFF`, `STOPPED`, `LOCKED`, `NOT_IN_FOLDER`,
  `NOT_IN_FRONT`, `UNKNOWN_APP`, `NOT_INSTALLED`, `NOTHING_ON_SCREEN`, `NOT_OPENED`, `BAD_CALL`.
- A password box's text, label and hint never leave the phone; a box that looks like it takes a
  code or PIN (label, hint or id says OTP/PIN/CVV/code/verification, or it holds 3 to 8 digits) is
  sent without its text and flagged `code`. The relay drops both again if they ever came. Limit: an
  app that shows a code as plain text (not in an editable box) is not caught; that is why money and
  code apps are kept out of the folder.
- Glued and camel-case money words count ("GPay", "netbank", "QuickPayNow"), and the package list
  covers common foreign banks, wallets and crypto apps too.
- Open does not hold the helper's thread: it checks every 250 ms (up to 3 s) for the app to come
  to the front, then reads it. Every read checks the folder as it is at that moment.
- Dan sees the app's package next to its name ("Rapido (com.rapido.passenger)"): the package is what
  the phone checked; a name is only what the app calls itself.
- After every look a bar shows at the top for 6 s: "Dan is looking at X · Tap to stop". A tap
  stops Dan's hands until the user taps "Let Dan look again" in Settings and says yes in Android's
  own dialog (the page alone cannot undo a stop).
- Phase 1 has no tap, type or scroll code at all.

On the server:

- Gate (`server/gate`): `phone.control` / `phone.result` only from a phone; `phone.call` only to a
  phone, tools `apps|look|open`, args only `app`; 60 calls a minute per phone.
- Relay (`server/relay/src/phone-hands.ts`): checks the app name against the folder the phone
  reported; 50 calls a minute; 20 s per answer; waiters answered when the phone goes away.
- Audit: `$DSH_HOME/jarvis-phone/audit.jsonl` (or `JARVIS_PHONE_AUDIT`): tool, app, ok, error code.
  **Never** what was on the screen.
- A phone that does not answer is reported to the error book (`phone-unreachable`).

## Trying it

1. Install the new Android app, open Settings, **Dan's apps**: Choose apps (e.g. Rapido, Uber).
2. Switch on in Android: Accessibility, Dan's apps, on.
3. Ask Dan: "what's on Rapido right now?" or "open Uber and tell me what you see".
