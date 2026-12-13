# Where window commands go, and timed-out opens

From Jeeves's brief of 13 Dec 2026 (J-29, J-30, R-6) and the DeepSeek review of PR 169.

## A window belongs to its device (J-29)
Every window the relay knows records the device it is on (`device`, `phone`) as well as the link.
When the same device connects again, its old link is replaced and its windows move to the new
link. A command for a known window goes to that device's live link, or is refused with the
reason ("window w-1 is on the PC (mypc), which has no live link right now, so it is probably
stale; it was not sent anywhere else"). It is never sent to the other device. A close that is
refused this way also drops the window from the record, so "clear the screen" converges.

A window the relay does not know (after a relay restart, or a Morning Room tile) goes where new
windows go. `close_window` for an unknown id lists the PC first, so a PC window is closed on the
PC and not on the phone, which would answer ok for an id it does not have.

## A timed-out open (J-30)
When a `window.open` gets no ack in time, the relay re-finds the device's live link and then:
1. looks once at the PC's window list (not on the phone, which has no list), and
2. sends the same open once more with the **same** window id. The app refuses a second window with
   an id it already has ("a window with that id is already open"), so a retry cannot make a copy,
   and that refusal means the window is up.

The two steps are bounded by the caller's timeout (a quarter of it, at most 2.5 s, for the look; 40%,
at most 4 s, for the retry). If neither confirms, the result is `unconfirmed`, and its text starts
"not confirmed on screen yet". A late ack within 2 minutes still records the window.

Artifacts (`showArtifact`, including a tap in the tray) and the web window keep the id of an
unconfirmed open and reuse it next time, on the same device only. After any confirmed reuse they
send an update, so the window shows the new version. `open_artifact` with the same type, title,
content, language, parent and conversation within 5 minutes of an unconfirmed show re-shows that
artifact instead of saving a second one. Note windows (`open_window`) are not reused: their text
says to use `update_window` on the id.

Not covered yet: the Morning Room and the Work window open their windows their own way.

## list_windows
`pcConnected` means the PC, not whichever device asked. From the phone, the list is the PC's.
If the PC is connected but does not answer, the result has `listed: false` and says the windows are
the relay's last record, unverified. Phone windows come from the relay's record, tagged "on the phone".

## Dan's habit
The house rules tell Dan to call list_windows before saying something is or is not on screen, or a
device is or is not connected. After an unconfirmed result he looks once, shows again at most once,
and never says it did not open without looking. The honesty rule makes this one exception for
"not confirmed on screen yet". This is Jeeves's reflection R-6. It is not working rule R6 in
how-to-work.md, and `run_eval without` does not switch it off.
