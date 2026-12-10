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
2. **Summarise early** (`compaction-basic.modelPolicies` for `deepseek-official/deepseek-flash`
   and `deepseek-v4-pro`): start at 25% of the window (~262k tokens), keep the newest ~48k word
   for word, summary at most 32k tokens. Each summary request is a quarter of the old size,
   and every turn stays cheaper and faster. Other models keep DSH's defaults.
3. **The relay's safety net** (`server/relay/src/context-budget.ts`, wired in `index.ts`):
   - Before each turn the relay measures Dan's conversation with DSH's token meter. At
     `JARVIS_CONTEXT_RESET_TOKENS` (default 400,000; `0` turns this check off) Dan starts a
     fresh conversation (`jarvis-main-N+1`) before the request is sent.
   - If the model still refuses a request as too long (DSH's `CONTEXT_WINDOW_EXCEEDED` or
     `MODEL_SWITCH_COMPACTION_FAILED`, or the provider's wording), Dan starts a fresh
     conversation at once. When no tool ran in that reply, the same request is asked again in
     the fresh conversation, so the user simply gets the answer. When a tool already ran, the
     request is not repeated (nothing happens twice): the reply ends with "My memory of our
     conversation was full, so I have started a fresh one. Please ask me that again."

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
| `compaction-basic.modelPolicies` (relay patch) | 25% / 48k / 32k | When DeepSeek conversations are summarised, how much stays verbatim, summary size. |

A `- id: llm-deepseek` or `- id: compaction-basic` row in the live profile's `cordis.patch.yml`
(written by the admin screen) overrides the relay's values.
