# Jarvis on DeepSeek Harness: architecture proposal (snapshot 2026-12-04, for review)

## Summary
Jarvis is a small desktop app with no browser in sight. The brain is a free-floating orb with a message box that sits on the user's Windows desktop. Every piece of work opens as its own window, such as news, YouTube, a work canvas, or an artifact window like Claude's artifacts, and closes again when done. The brain itself, DeepSeek Harness (DSH), runs on the user's Hostinger server (VPS, Mumbai, shared with other projects), always on, and the PC app is a thin face for it. Each window type is a plugin, so adding a new kind of window later means adding a plugin, not touching the core.

DSH supplies the hard parts the old repo built by hand: the agent loop, model adapters, sessions, approvals and scheduled tasks. The server stays, but the old gateway, Postgres ledger and signed envelopes go: the server now just runs DSH plus a small Jarvis relay, reached over Tailscale.

Decisions pending from the user (recommendation first):
1. Brain model: Claude through DSH's Anthropic provider (user's existing key), or DeepSeek (cheaper).
2. Desktop app technology: Electron (same JS as DSH and the web-assistant orb), or Tauri/Rust as before.
3. Voice: reuse the Kokoro voice already working in web-assistant and the old helper.
4. Code home: a new repository (e.g. jarvis-dsh); jarvisdesktop and web-assistant kept as reference.
5. First step: a one-day spike on the user's PC: floating orb, connects over Tailscale to DSH + relay on the server, sends a typed message, the brain opens and closes one test window on the PC.

## What DeepSeek Harness is (facts gathered 2026-12-04)
DSH = DeepSeek's open-source (MIT) agent harness, developer preview ("THERE WILL BE COMPATIBILITY-BREAKING CHANGES"), master 0.2.2-rc.2, Node >= 24.9. Core = Cordis kernel (mount/unmount/wire plugins), everything is a plugin.
- Install: `npx @deepseek-ai/dsh web` serves a web UI at 127.0.0.1:3080; `--host 0.0.0.0` deliberately refused. Electron desktop app exists for Windows x64/macOS; it opens no web port.
- Plugins: TS module exporting `apply(ctx)`, npm-packaged; `inject = ['tools']` for dependencies; registers tools on `ctx.tools`, model adapters on `ctx.llm`, commands on `ctx.commands`, background jobs on `ctx.jobs`, sandbox on `ctx.sandbox`, webhook-started sessions on `ctx.webhookRuntime`. Bundles declared in package.json `dsh.bundle`; profiles compose bundles (templates: web, headless, sdk, sdk-minimal, acp); `cordis.patch.yml` config layers.
- `sdk` profile = JSON-RPC server (the Python SDK launches `dsh --profile sdk`); protocol not yet read. Whether an outside process can inject a message into an existing session and stream the reply is NOT confirmed.
- Client plugins run inside the DSH web document (custom chat nodes, settings cards). Not relevant now that we own the windows.
- Models: DeepSeek, Anthropic, OpenAI, OpenAI-compatible endpoints via `ctx.llm`.
- Approvals: Web UI asks before operations requiring approval under the active permission policy; sandbox modes read-only / workspace-write / full access; Windows restricted-token runner.
- Scheduling: schedule_create/list/view/edit tools, RFC 5545 rules, IANA zones; runs only while the Host runs.
- Memory: only an append-only session log (`session.vN.jsonl`) under `$DSH_HOME`. Long-term memory left to plugins.
- Voice: official "Voice input" plugin, experimental.
- Community plugins are unaudited.

## What Jarvis must do (from the old jarvisdesktop repo)
| Capability | Today | v1? |
|---|---|---|
| Voice-first | "Hey Jarvis" wake word; tap-to-talk; talk-over stops George mid-sentence | Yes |
| George | Local natural voice (Kokoro), witty-butler persona with humour dial, "Hello, sir." | Yes |
| News wall | "bring me the latest news" -> numbered Indian + international headlines plus live TV; "open number 3", "put on India Today", "clear the screen" | Yes (now as windows) |
| The Board | Second window with text and canvas panels, min/max/close by voice, conversation history, daily spend | Yes (now as canvas/artifact windows) |
| Memory | Facts about the user across sessions (markdown in a git repo) | Yes |
| Approvals | Risky actions (file deletes to Recycle Bin, only from a test folder) need tap or "approve" | Yes |
| Budget | Monthly spend cap | Yes |
| Scheduled jobs | Reminders, expiries, health probes | Later |
| Self-improvement team | Server-side agents writing tickets/code/reviews for Jarvis | Later |
| Multiple devices | Phone and other PCs over Tailscale | Later |

## The new architecture
Three layers. The Jarvis app is a small Electron desktop app on the PC that owns every window on screen. The brain is DSH running on the Hostinger server, with a small Jarvis relay in front of it that the app reaches over Tailscale. The plugins each pair a DSH tool, which the brain calls ("open the news"), with a window page, which the app shows.

Flow: the user speaks or types to the orb. The app sends it through the relay to DSH on the server. The brain decides, and when it calls a window tool the request comes back down the same link, so the app opens, updates or closes that window on the screen. Memory, reminders and news fetching keep running on the server when the PC is off. Voice commands such as "close the news" or "bring back the canvas" are just more tool calls.

Diagram (described): Desktop: Orb window (orb + message box); News window; YouTube & live TV window; Work canvas window; Artifact windows. Jarvis app on PC: Voice sidecar, Window manager, Window bridge. Server: Jarvis relay + DSH with plugins George (persona skill), Memory, Approvals (approve by voice, monthly spend cap), Window tools (news, video, canvas, artifacts), on top of DSH's agent loop, model adapters, sessions, approvals, scheduled tasks. Server talks to Claude/DeepSeek API and news feeds/YouTube.

| Part | Where | What it does |
|---|---|---|
| Orb window | Jarvis app | Free-floating, see-through, always on top, draggable; web-assistant's orb with a message box under it. This is Jarvis. |
| Window manager | Jarvis app | Opens, places, minimises and closes task windows; remembers where they were put |
| Window bridge | Jarvis app + DSH plugin | Link to the server relay over Tailscale; turns window tool calls into real windows |
| News window | Plugin | Headlines and briefings, numbered ("open number 3") |
| YouTube and live TV window | Plugin | Plays a video or live channel; pause, louder, close by voice |
| Work canvas window | Plugin | Sealed page Jarvis draws for a task: comparison, plan, mini app |
| Artifact windows | Plugins | One per kind, like Claude's artifacts: document, code, web page, diagram, chart, image |
| George | DSH skill | Witty-butler persona, humour dial, greeting |
| Memory | DSH plugin | Notes about the user as markdown files; also feeds the galaxy |
| Approvals and budget | DSH plugin | Risky actions wait for "approve" on the orb; monthly spend cap |
| Voice | Sidecar process on PC | Wake word, listening and Kokoro speech, started by the app |

## Look and feel: modelled on web-assistant
Copy the look of the user's web-assistant project (local clone at /home/user/manjunathhari/web-assistant; orb in assistant/static/widget.js, Kokoro voice service in voice/), but as a desktop app.
| web-assistant piece | Becomes in Jarvis |
|---|---|
| Glowing orb (widget.js): idle breathing, pulse while listening, glow while speaking, mini galaxy inside | Orb window: see-through, frameless, always on top, draggable |
| Answer panel and tap-to-talk hint | Message box under the orb for typing and short replies |
| Full-screen 3D Knowledge Galaxy | A galaxy window showing what Jarvis remembers |
| Canvas page view | Work canvas window |
| Kokoro voice via Pipecat (voice/) | Voice sidecar, speaking as George |
| /admin settings | Settings window: model, keys, voice, greeting, humour dial |
Not copied: owner login, website crawler, appointment flow.

## What we drop
| Old part | Replaced by |
|---|---|
| Hand-written Claude agent loop, tool calling, streaming | DSH agent loop and ctx.llm |
| Gateway, WebSocket node protocol, Ed25519 signing, Tailscale enrolment | Jarvis relay over Tailscale |
| Postgres ledger, job queue, audit tables, Alembic migrations | DSH session log plus small files our plugins own |
| Hand-built approvals and signed action envelopes | DSH approval policy and sandbox, plus our voice approval card |
| Tauri 2 shell in Rust, full-screen black display | Small Electron app: floating orb plus task windows |
Survives as reference: design specs, news sources and channel list, brain eval phrasings, the Board's security rules for untrusted canvas pages, the voice helper.

## Build order
1. Spike (~1 day): orb floats on the PC, connects to DSH + relay on the server over Tailscale, typed message, brain opens/closes one test window.
2. Slice 1: the orb talks: persona, typed requests, replies in message box, approvals, spend cap.
3. Slice 2: news and YouTube windows.
4. Slice 3: voice: wake word, listening, George speaking, talk-over.
5. Slice 4: work canvas and artifact windows (doc, code, web page, diagram, chart, image), each sealed off from files and network.
6. Slice 5: memory and the galaxy window.
Later: scheduled jobs, self-improvement team, phones.

## Risks
| Risk | Effect | Fallback |
|---|---|---|
| DSH developer preview, breaking changes | Update can break plugins | Pin exact version; upgrade deliberately |
| DSH's outside-app interface not fully documented | Orb may not get streamed replies easily | Our own Jarvis plugin inside DSH opens a link to the relay; spike tries sdk JSON-RPC first |
| DSH desktop app opens no port | n/a | Don't use DSH desktop app; server relay starts DSH sdk profile |
| Experimental voice/scheduling/approval plugins | Gaps | Own voice sidecar |
| Community plugins unaudited | Supply chain | Official bundles and our own only |
| Model costs | Spend creep | Monthly cap; cheaper model for simple turns |
Open questions: DSH home folder location, how DSH approval prompts surface as a voice card, how a tool result becomes a window.
