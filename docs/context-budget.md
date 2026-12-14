# Context budget: Dan's conversation never outgrows the model

Dan keeps one long conversation (`jarvis-main-N`) for every device. On 10 Dec 2026 it reached
about 793,000 tokens, and DeepSeek Flash refused the next request:

> This model's maximum context length is 1048576 tokens. However, you requested 1049393 tokens
> (793393 in the messages, 256000 in the completion).

## Why it grew

DSH 0.2.2-rc.5 does summarise old history (`dsh-compaction-basic`, mounted by `dsh-base`), but
with its defaults it only starts at `min(0.8 × W, W − O − 65,536)` tokens. For DeepSeek
(W = 1,048,576, O = 256,000, DeepSeek's default reply cap) that is about 727,000 tokens. A
summary request that large is slow and fragile; when it fails, DSH logs a warning and carries
on, so the conversation kept growing until the 256k reply reserve pushed a request over the
window. DSH's own overflow recovery (one more summary, then a retry) failed the same way, and
every later request would have failed too.

## The fix, in three layers

1. **A sensible reply cap** (`server/relay/cordis.patch.yml`, `llm-deepseek.maxTokens: 32768`).
   No reply needs 256k tokens; the cap only reserves room in the window. It applies to every
   DeepSeek route in the profile, the admin chat included.
2. **Summarise early, trim long tool results first** (`server/relay/src/dan-compaction.ts`,
   policies for `deepseek-official/deepseek-flash` and `deepseek-v4-pro`): start at 25% of the
   window (~262k tokens), keep the newest 5% of the message budget word for word (~50k on the
   1M window; a ratio, so a smaller window scales down instead of failing), summary at most
   8,192 tokens. At that
   point the tool-result pruner first cuts any tool result over 8,192 characters to its first
   4,096 and last 1,024 (no model call); if that brings the conversation back under, no summary
   runs. Other models keep DSH's defaults. `JARVIS_DAN_COMPACTION=0` turns both off.

   **Until 13 Dec 2026 none of this ran for Dan.** dsh-web-app switches the host
   `compaction-basic` and `tool-result-pruner` rows off and mounts them only inside agent presets;
   Dan's session is made by the relay without a preset, so the `compaction-basic` row in the relay
   patch (PR 116) reached nobody, and Dan's conversation was held in check only by layer 3's
   reset at 400k. The relay now mounts both in Dan's own agent setup, the way DSH's presets do:
   on his agent's scoped context with the two services isolated, so the engine hears only his
   agent (DSH routes agent events by scope) and each fresh conversation gets its own pair. If a
   host-wide `compaction` service is live (a `compaction-basic` row added to the live profile),
   the relay skips its own and logs `dan compaction SKIPPED` loudly, since two engines on one
   conversation fail each other's summaries.

   Relay log: `dan compaction on` at start, `dan compaction: checking Dan's conversation` on his
   first step, then for each summary `summarising Dan's conversation`, `summary done in N s`
   (`FAILED` when it failed; a warning past 60 s) and `folded ~N tokens`. The summary runs inside
   the turn, so that turn's first word waits for it. Each turn line in the activity log carries
   `ctxTokens` (size when it began) and, when a summary ran, `compactMs` (time spent on it), so a
   slow turn from a summary is not mistaken for a slow model.
3. **The relay's safety net** (`server/relay/src/context-budget.ts`, wired in `index.ts`):
   - Before each turn the relay measures Dan's conversation with DSH's token meter. At
     `JARVIS_CONTEXT_RESET_TOKENS` (default 400,000; `0` turns this check off) Dan starts a
     fresh conversation (`jarvis-main-N+1`) before the request is sent.
   - If the model still refuses a request as too long (DSH's `CONTEXT_WINDOW_EXCEEDED`, or the
     provider's wording), Dan starts a fresh
     conversation at once. When no tool ran in that reply, the same request is asked again in
     the fresh conversation, so the user simply gets the answer. When a tool already ran, the
     request is not repeated (nothing happens twice): the reply ends with "My memory of our
     conversation was full, so I have started a fresh one. Please ask me that again."
   - A model switch whose summary failed (`MODEL_SWITCH_COMPACTION_FAILED`) is not an overflow:
     DSH keeps the previous model and the history, so the turn fails and the conversation stays.

A fresh conversation opens with a short note after the device line: `[fresh conversation]`, why,
and the last 12 lines of the chat (each cut to 600 characters, failed replies left out), so Dan
carries on without losing the thread. Long-term memory (MemPalace), files, windows and the
chat shown on the devices are untouched. The old conversation stays on disk and in the admin
screen; the relay only unloads it.

The relay logs each reset (`starting a fresh conversation (jarvis-main-N)`) and each turn's size
(`turn ... started (~N tokens before)`), so growth is visible in the log.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `JARVIS_CONTEXT_RESET_TOKENS` | `400000` | Start a fresh conversation before a turn at this size. `0` = off (overflow recovery stays on). |
| `llm-deepseek.maxTokens` (relay patch) | `32768` | Longest DeepSeek reply; the room reserved in the window. |
| `JARVIS_DAN_COMPACTION` | `1` | `0` turns off the summary and trimming for Dan's conversation (dan-compaction.ts). |
| summary policy (dan-compaction.ts) | 25% / 5% / 8,192 | When DeepSeek conversations are summarised, how much stays verbatim, summary size. |
| pruner (dan-compaction.ts) | 8,192 / 4,096 / 1,024 | Tool results over 8,192 characters keep their first 4,096 and last 1,024, at the summary point. |

A `- id: llm-deepseek` row in the live profile's `cordis.patch.yml` (written by the admin screen)
overrides the reply cap. Dan's summary and pruner settings are in code, not a patch row. Both
env settings are passed by `server/compose.yaml`; a value set in the Hostinger project
environment reaches the container only through that row.
