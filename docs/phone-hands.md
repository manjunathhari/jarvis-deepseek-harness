# Dan's hands on the phone ("Dan's apps")

Dan can use apps on the phone that the user puts in a folder called **Dan's apps** in Settings
of the Dan app. The same steps fit most apps (rides, shopping, food orders): look at the screen,
tap, type, and stop for the user's yes before anything that costs money.

Plan (phases, mock, walkthrough): the plan doc "Dan uses your phone apps from a folder".

| Phase | What Dan can do | State |
|---|---|---|
| 1 | List Dan's apps, read the screen of a folder app, bring a folder app to the front | live |
| 2 | Tap, type, scroll, back in folder apps; never a final button (Book, Pay, Place order, Cancel) | live |
| 3 | Book, order, pay or cancel buttons, each on the user's yes in the phone's own box, prices re-checked (`phone_confirm_tap`) | **this change** |
| 3b | Short plans: 2 to 5 steps in one call (`phone_run`), steps read the screen as soon as the app goes quiet | live |
| A | Knowing the screen: a fingerprint on every read, steps bound to it, stricter settle, unchanged re-looks collapsed | **this change** |
| 4 | Per-app hints, saved places | later |

## Phase A — knowing the screen (`JARVIS_PHONE_MAP`)

Phase A makes screen-driving faster and surer, with no stored map yet and no new thing Dan can
do. It is the first step of the "learn the map, then navigate" plan (plan doc: *Dan: learn the
map once, then navigate phone apps*; DeepSeek review GO WITH CHANGES in
`jarvis-dsh/reviews/phone-map-review/`). All of it is behind a runtime off-switch
`JARVIS_PHONE_MAP` (default on; `=off` restores the earlier behaviour exactly).

- **Screen fingerprint (`base`).** Every screen read carries a short hex `base`
  (`DanHandsRules.baseHash`) over all its elements. It carries no screen text, so it is safe to
  send and to log. The same screen hashes the same every time; any change to what is on screen
  changes it.
- **A step is bound to the screen it was planned against.** The relay sends the current `base`
  with each step (`tap`/`type`/`scroll`/`back`/`press`/`run`). Before acting, the phone reads the
  live screen afresh and, if its fingerprint is not that `base` any more, does nothing and answers
  `SNAPSHOT_CHANGED` — Dan looks again. This closes the gap between what Dan planned and what is on
  screen when the tap lands. The whole tree is always read for the walls; the fingerprint is the
  same snapshot the walls checked.
- **Stricter settle.** A `phone_run` step that names expected words now waits for those words
  **and** a stable screen — two reads in a row with the same fingerprint — before it is done. A
  screen still drawing or lazy-loading keeps changing its fingerprint, so it counts as not-settled
  until it stops; a step never acts on a half-drawn screen, and times out to `UNEXPECTED`.
- **Unchanged re-looks are collapsed.** When Dan looks again at the very same screen (same app,
  same fingerprint), the relay sends one short line instead of the whole screen again; the numbers
  from the last look still hold.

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

## Phase 2: steps (`phone_do`)

`phone_do {action: tap|type|scroll|back, item?, text?, dir?}`. Every look numbers its items
(`#n`); a step names one by that number. The phone keeps the nodes of the last look and acts only
when all of these hold, at that moment:

- the look is at most a minute old, the same app is still in front and still in the folder
  (`LOOK_FIRST`, `NOT_IN_FOLDER`), and the item is still on screen saying the same thing
  (`GONE`, `CHANGED`). A step uses the numbers up: it answers with the new screen and new numbers
  (or `{did, after}` when the screen after it can't be read, e.g. back left the folder app).
- **tap**: the item, or the nearest of its parents that can be tapped. Never when the words of
  the item, the thing tapped or anything inside it are a final button's (`FINAL_BUTTON`): book,
  confirm, pay/payment, place order, order now, buy, checkout, purchase, subscribe, cancel, send,
  donate, tip, add money, recharge, transfer, delete, sign in/out, log in/out, sign up, register,
  verify, OTP, submit, proceed, request, accept, agree, slide/swipe to, and Hindi बुक, भुगतान,
  पुष्टि, रद्द, खरीद, ऑर्डर. Whole words, camel case and ids split. The user taps those; Dan
  tells them what the button says and the price.
- **type**: only into an editable box, never one flagged password or code (`SECRET_FIELD`), never
  on a screen that has a password box (`LOGIN_SCREEN`), one line of at most 200 characters
  (`BAD_TEXT`), never 12 to 19 digits in a row (`SECRET_TEXT`, a card number). Replaces the box's text.
- **scroll**: up or down, the item's list or the first list on screen (`NOT_SCROLLABLE`, `AT_END`).
- **back**: Android's back, only while a folder app is in front.

The relay checks the same before sending (item number known from the last look, final words on
its text/label/id, typing rules), and the gate allows each tool only its own args (`ref` 1 to 300,
`text` one line of 200, `dir` up/down). The audit keeps the item number and, for typing, the
length only.

**Amber edge** (`DanEdge.kt`, mock `rides/edge-glow` in project files): an overlay round the
screen edge that never takes touches. Looking: a thin soft amber line for 6 s. Acting: a thick
amber glass band with a gold sheen that slowly breathes, a ring flashing where Dan tapped, on
for 10 s after the last step. At a money button: the band stays, the button gets a dashed amber
outline and the pill says "Your turn: tap “Book Bike”" for 20 s. The pill at the top (dark glass,
amber rim) is the stop button in every state.

## Phase 3: final buttons on the user's yes (`phone_confirm_tap`)

`phone_confirm_tap {item, note?}`. Only when the user asked for exactly this in the conversation,
and Dan tells them the price first. The server can't say yes: the phone asks the user itself.

1. Relay: a fresh look (a minute), the item known, its words a final button's (`NOT_FINAL`: use
   phone_do), and not a user-only button (`USER_ONLY`). Sent as `phone.call press {ref, note?}`;
   the relay waits 90 s for it (other calls 20 s).
2. Phone: the same checks as a tap (front app in the folder, the same app as the look, the item
   unchanged, not greyed out), plus final and not user-only on the words of the item, the thing
   tapped and everything inside it.
3. Phone: a native yes box over the app (an accessibility overlay, so only a real touch answers
   it): "Dan wants to tap a final button. Tap “Book Bike” in Rapido? On the button: ₹62. Other
   prices on screen: … Dan says: <note>". **Yes, tap it** / **No**. Back or outside counts as no
   (`DECLINED`); a minute with no answer is `NO_ANSWER`. Only the first of Yes, No and the minute
   counts (`DanHandsRules.Decision`): a Yes cancels the timeout, and a late Yes after `NO_ANSWER` taps nothing. The amber band shows with the button
   outlined. While the box is up every other call answers `ASKING`, so nothing moves under it.
4. After the yes: the app is still in front and in the folder, the button still says the same and
   is still final, the **whole button** (every word in it, its view id and class) is exactly the one the
   box named, and **every price on the screen** (₹, Rs, INR, $, €, £, as written) is the same
   list as at the look the user saw (`PRICE_CHANGED`, `CHANGED`). Then one tap, and the new screen.

**User-only** even with a yes: sign in/out, log in/out, sign up, register, verify, OTP, submit,
send, donate, add money, recharge, transfer, delete, accept, agree. Payment screens of banks and
UPI apps can't be reached anyway: those apps are never in the folder.

If Dan's turn is stopped while the box is up, the box stays: the user's own yes there still taps
(it names the app, the button and the prices), and Dan is not told.

## Short plans (`phone_run`)

Every `phone_do` is a full round trip (Dan thinks, the phone acts, the screen comes back), so a
ride quote of 6 to 12 steps took 30 to 60 s. `phone_run {steps:[...]}` sends up to five steps at
once and the phone runs them without asking the server in between. Reviewed by the admin chat
(prompt `jarvis-dsh/reviews/deepseek-prompt-phone-app-map.md` in project files): one generic tool,
the phone re-checks every wall on every step, the plan is untrusted data.

A step: `{do: tap|type|scroll|back, item? (first step only), find?, text?, dir?, expect?}`.

- **Which item.** The first step may use a number from the last look. Every later step names its
  item by its **exact words** (text, label, hint or view id; case and spacing forgiven, never
  "contains"), because numbers change with every step. No match is `NOT_FOUND`; more than one is
  `AMBIGUOUS`. The phone never guesses.
- **Before every step**, on a fresh read of the whole screen (never a pruned one): helper on, not
  stopped, unlocked, the same folder app in front (`NOT_IN_FRONT`), and then exactly the checks of
  a single `phone_do` (final buttons by the words of the item, the thing tapped and everything in
  it; typing rules; login screens). A final button stops the plan with the money outline, like a
  single tap: Book/Pay/Order/Cancel only through `phone_confirm_tap`.
- **After every step** the phone waits until the app has been quiet for 250 ms (accessibility
  events from folder apps only; at least 150 ms, at most 2.5 s), not a fixed 900 ms. Single
  `phone_do` steps use the same wait now. A step with `expect` also waits (up to 4 s) for those
  words to show on the screen, else the plan stops (`UNEXPECTED`).
- **Caps**: 5 steps, 20 s per plan (`RUN_TIMEOUT`), 60 steps a minute on the phone whatever the
  server sends (`TOO_FAST`); the gate and the relay count each step of a plan as one call.
- **Answer**: the step log (`ran: [{i, do, ok|error}]`) and the screen where the plan stopped or
  ended, numbered as a new look. The audit keeps each step's kind, number, typed length and outcome,
  never its words.
- Checked three times: the relay (shape, final words, typing rules, number known), the gate
  (`run` takes only `steps`, 1 to 5, each with only its own fields), and the phone.

Next (not built): a map per app learned from these runs and checked before replay (see the plan doc).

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

On the server:

- Gate (`server/gate`): `phone.control` / `phone.result` only from a phone; `phone.call` only to a
  phone, tools `apps|look|open|tap|type|scroll|back|press`, each with only its own args (press:
  `ref` and an optional `note`, one line of 160); 60 calls a minute per phone.
- Relay (`server/relay/src/phone-hands.ts`): checks the app name against the folder the phone
  reported; 50 calls a minute; 20 s per answer (90 s for a press); waiters answered when the phone goes away.
- Audit: `$DSH_HOME/jarvis-phone/audit.jsonl` (or `JARVIS_PHONE_AUDIT`): tool, app, ok, error code.
  **Never** what was on the screen.
- A phone that does not answer is reported to the error book (`phone-unreachable`).

## Trying it

1. Install the new Android app, open Settings, **Dan's apps**: Choose apps (e.g. Rapido, Uber).
2. Switch on in Android: Accessibility, Dan's apps, on.
3. Ask Dan: "what's on Rapido right now?" or "open Uber and tell me what you see".
4. Phase 2: "open Rapido, set the drop to MG Road Metro and tell me the bike fare". Dan stops
   before Book and tells you the fare; you tap Book.
5. Phase 3: "book it". Dan says the fare, then your phone shows "Dan wants to tap a final
   button" with the button and the prices; tap **Yes, tap it**. Try **No** too: nothing is tapped.

## Helper off or app missing: one line, then stop (Jeeves J-43, 17 Dec 2026)

Dan used to call `phone_open` again and again when the helper was off, and repeated the same
Settings steps to the user across several turns. Now (`PhoneHands.stopped`, `offMessage`, `missingApp`):

- The first phone call in a turn that finds the helper off (the relay has no link, or the phone
  answers `OFF`) answers with one ready line for the user ("The phone helper is off. In the Dan
  app, open Settings, Dan's apps and switch it on, then tell me when it's on.") and tells Dan to make
  no more phone calls this turn. Every later phone call in that turn answers "Stopped: ..." at once,
  without asking the phone, and is audited as `event: stopped`.
- The same for an app that is not in Dan's apps (`open`/`look` naming it, or the phone's
  `UNKNOWN_APP`): only calls for an app still missing are stopped; folder apps still work.
- The stop is checked live: it lifts as soon as the phone turns the helper on or the app joins the
  folder ("tell me when it's on"), and it never outlives the turn (keyed on the turn's request id).
- If the user was given the switch-it-on line in the last 15 minutes (`OFF_TOLD_FOR_MS`) and the
  helper has not been on since, Dan is asked to say only that it is still off, not the steps again.
- Measure: `phone_open` failures in Dan's activity log, before and after.
