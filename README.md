# Jarvis on DeepSeek Harness

Jarvis is a floating orb on the Windows desktop. Its brain runs on the server,
on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH),
and every piece of work opens in its own window on the PC.

```
PC (Windows)                               Server (Hostinger VPS, Docker)
┌──────────────────────────┐   Tailscale   ┌──────────────────────────────────────────┐
│ Jarvis app (Tauri, Rust) │──WebSocket───▶│ jarvis-gate (Rust)   :8790 tailnet only  │
│  orb + message box       │               │   token + Tailscale identity, checks     │
│  task windows (sandboxed)│               │   every frame, single-use approvals      │
└──────────────────────────┘               │            │ localhost                   │
                                           │            ▼                             │
                                           │ DSH host process (pinned 0.2.2-rc.5)     │
                                           │   jarvis-dsh-relay plugin :8791          │
                                           │   window tools, George persona           │
                                           │   DSH web UI :3080 = admin screen        │
                                           │     (published on the tailnet only)      │
                                           └──────────────────────────────────────────┘
```

| Part | Language | Folder |
|---|---|---|
| Desktop app: orb, link, window manager | Rust (Tauri 2); orb page in HTML/JS | `app/` |
| Dan's folder on the PC: path guard, approvals, audit log | Rust | `app/dan-files/` |
| Gate facing the tailnet | Rust | `server/gate/` |
| Relay and window tools inside DSH | TypeScript (DSH only loads JS/TS plugins) | `server/relay/` |
| Server profile, Docker image, compose | YAML, shell | `server/` |
| Voice: George (Kokoro) and streaming hearing (sherpa-onnx) | Python | `server/voice/` |

Design: [architecture proposal](docs/architecture-proposal.md),
[design review](docs/design-review.md),
[relay protocol](docs/relay-protocol.md),
[voice](docs/voice-protocol.md).

## Status: spike

The spike proves the go/no-go points of the design:

- [x] Send a typed request from the orb and stream the reply back word by word
- [x] Cancel a reply mid-sentence (Esc while it is talking, or a tap on the orb)
- [x] The brain opens, updates and closes a real window on the PC
- [x] The brain moves, resizes, snaps, arranges, minimizes and focuses its own windows (multi-monitor, DPI-aware)
- [x] Approvals: the brain asks, the orb shows a card, and only "Approve" lets the action run
- [x] Refusals: wrong token, unknown frames and stray approval answers are stopped at the gate
- [x] Offline state on the orb, with automatic reconnect
- [x] Voice: talk to the orb and George answers out loud (filler only when slow, Settings on/off, talk-over, stop words)
- [x] The orb moves and remembers where it was left; orb only, normal and maximized views with a dockable chat panel ([docs/orb-ui.md](docs/orb-ui.md))
- [x] Timings logged on both ends (`timings.log` in the app's log folder)
- [x] Dan's folder on the PC: read freely, every change approved on the orb and checked by the PC ([docs/pc-folder.md](docs/pc-folder.md))
- [x] Dan can check the whole setup at once with `health_check`: one read-only checklist ([docs/health-check.md](docs/health-check.md))
- [x] Dan keeps the user's to-do list by voice or text, the same on the PC and the phone, with the `todo` tool ([docs/todo.md](docs/todo.md))
- [x] Dan finds the user's files by asking (PDF, Office, text, pictures) in his document library ([docs/documents.md](docs/documents.md)), and answers "am I slower?" with `performance` ([docs/performance.md](docs/performance.md))
- [x] Dan's Ledger: what he did per tool call, what it touched, and who answered its card (`ledger_read`, [docs/ledger.md](docs/ledger.md))
- [x] adversary: draft eval cases from Dan's own failures, added only on a person's yes, and a nightly eval run that speaks only when a case regressed ([docs/adversary.md](docs/adversary.md))
- [x] Five things reach the phone as a real notification — an approval card waiting, Alfred needing a decision, Jeeves's brief, a helper with a result, a new fatal error class — deduped and quiet in quiet hours ([docs/notifications.md](docs/notifications.md))
- [ ] Run against the real server with Claude and Tailscale (needs the deploy below)

## Run the tests

```sh
server/test/run-e2e.sh          # mock model -> DSH + relay -> gate -> fake PC (11 checks)
(cd server/gate && cargo test)  # gate unit tests
(cd app/dan-files && cargo test) # Dan's folder: path guard, approvals, Recycle Bin, audit log
```

## Deploy the brain

1. In Tailscale: enable MagicDNS and HTTPS certificates, create an auth key for the server.
2. On the VPS, create the Docker project from `server/compose.yaml` with these variables:

| Variable | What |
|---|---|
| `TS_AUTHKEY` | Tailscale auth key for the server |
| `ANTHROPIC_API_KEY` | Claude API key (stays on the server) |
| `DEEPSEEK_API_KEY`, `GEMINI_API_KEY` | optional cheaper brains (see [docs/brain-models.md](docs/brain-models.md)) |
| `JARVIS_OLLAMA_MODELS` | optional local brains on the VPS's Ollama, e.g. `qwen3.5:4b` |
| `JARVIS_PC_TOKENS` | `mypc:<random 32+ characters>`; the same token goes into the app |
| `JARVIS_UPSTREAM_TOKEN` | another random secret (gate to relay) |
| `JARVIS_ALLOWED_LOGINS` | your Tailscale login |
| `JARVIS_ADMIN_HOST` | `jarvis-brain.<your-tailnet>.ts.net` for the admin screen |

   Optional, for Dan's Lookout (search, reading, weather, news, page capture):

| Variable | What |
|---|---|
| `SEARXNG_SECRET` | random secret for the private SearXNG search container (`openssl rand -hex 24`) |
| `LOOKOUT_BRAVE_KEY` | Brave Search API key; used first when set ([brave.com/api](https://brave.com/api)) |
| `LOOKOUT_TAVILY_KEY` | Tavily key; used next when set |
| `LOOKOUT_SEARXNG_URL` | defaults to the `search` container; empty turns SearXNG off |
| `LOOKOUT_NEWS_FEEDS` | comma-separated RSS/Atom addresses (default BBC, Guardian, NPR, Al Jazeera) |
| `LOOKOUT_DEFAULT_PLACE` | e.g. `Shanghai`, for "what's the weather" |
| `LOOKOUT_UNITS` | `metric` (default) or `imperial` |

3. The admin screen is at `https://jarvis-brain.<your-tailnet>.ts.net/`. Its sign-in
   link with the token is printed in the container log at each start.

## Dan's Lookout

Lookout is Dan's eyes on the web: six tools in `server/relay/src/lookout*`, shipped as a
second row (`lookout`) of the relay's DSH bundle, the same layout as MemPalace's
`.dsh-plugin` (npm package + `dsh.bundle.patch` + one `- insert:` row per plugin).

| Tool | What it does |
|---|---|
| `lookout_search` | Brave, then Tavily, then SearXNG (whichever are set), no captchas, no duplicates |
| `lookout_read` | just the article (Readability), robots.txt respected, browser fallback for JavaScript pages |
| `lookout_weather` | Open-Meteo, no key, in the place's own time zone |
| `lookout_news` | RSS headlines, the same story from several feeds kept once |
| `lookout_capture` | the visible screen, the whole page as numbered screens, or one element, at zoom 0.5 to 2 |
| `lookout_compare` | two to five pages read side by side |

Page text is fenced and anything that reads like instructions to an AI is flagged. Only
public http/https addresses are fetched, checked again after DNS and on every redirect.
Results are cached (search 10 min, read 1 h, weather 15 min, news 5 min) and served,
marked with their age, when the network fails. To turn Lookout off without uninstalling,
add `- id: lookout` / `  disabled: true` to the profile's `cordis.patch.yml`.

Tests: `cd server/relay && npm test` (offline), and `node server/test/lookout-live.mjs`
against the real web (CI runs it with a SearXNG container and the headless browser).

## Install the app

Download the installer from the **Windows app** workflow run (artifact
`jarvis-windows-installer`), run it, then enter `ws://jarvis-brain:8790/v1` and
your device token on the orb.
