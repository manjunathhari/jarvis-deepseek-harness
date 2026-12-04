# EGM review: Jarvis on DeepSeek Harness (proposal 2026-12-04)

**Target:** `/mnt/project-files/jarvis-dsh/proposal-2026-12-04.md` (lines 1-103)
**Checked against:** `/home/user/jarvisdesktop` (README, `.10x/status.md`, ADR-009, ADR-010, ADR-015, the news-wall, Hey Jarvis and phase-2 specs, `.10x/reviews/2026-11-27-board-canvas-hostile-page.md`, `helper/`) and `/home/user/manjunathhari/web-assistant` (README, `voice/README.md`, `assistant/static/widget.js`).

## How this review was run

The five reviewers could not run as separate agents because this session had no tool for starting subagents. The synthesizer applied each of the five lenses itself in one pass, using the same brief and evidence the reviewers would have had. Each finding names the lens that raised it. You can rerun the swarm in a session that can start subagents to get independent recall.

| Reviewer | Status |
| --- | --- |
| `egm-design` | not run as a separate agent; lens applied by the synthesizer |
| `egm-zoom-out` | not run as a separate agent; lens applied by the synthesizer |
| `egm-implementation-readiness` | not run as a separate agent; lens applied by the synthesizer |
| `egm-inventive-catalyst` | not run as a separate agent; lens applied by the synthesizer |
| `egm-codebase-details` | not run as a separate agent; lens applied by the synthesizer |

Severity count: 9 blockers, 22 important, 7 minor.

## Verdict

The shape is sound: an Electron orb and task windows on the PC, the brain always on at the server, window types as plugins. But the proposal rests on three things nobody has checked. Nobody knows whether DSH's sdk profile lets an outside process send into a session, stream the reply, cancel it and get approval prompts back. The voice-reuse claim is wrong, because web-assistant's `voice/` only speaks and the wake word lived in the Rust code being dropped. And the old project's safety rules are dropped without replacement: approval binding, the spend reservation, the canvas seal and device authentication. Before any slice starts, the proposal needs a spike with go/no-go criteria for DSH, a written relay protocol with auth, a PC-side action executor and an Electron security baseline.

---

## 1. Overall design

### 1.1 DSH is assumed to do things that are not verified - blocker
- **Lens:** design, inventive-catalyst
- **Where:** lines 6, 19, 22-24, 98, 103
- **Gap:** The design needs DSH to let an outside process push a message into a running session, stream the reply token by token, cancel a turn when the user talks over George, put approval prompts on the wire and run scheduled tasks headless. The proposal itself says message injection and streaming are "NOT confirmed" (line 19). DSH approvals are described only as "Web UI asks" (line 22). Scheduling "runs only while the Host runs" (line 23). If the relay launches `dsh --profile sdk` as a child, as the Python SDK does, the scheduler only lives while the relay holds that child. Nothing says the sdk profile loads the scheduling or approval plugins.
- **Why it matters:** Each of these, if missing, means building it ourselves, and then DSH adds little beyond the agent loop and model adapters.
- **Change:** Make the spike a written go/no-go gate for DSH with pass criteria: (a) inject into an existing session from outside; (b) streamed deltas reach the PC; (c) a turn can be cancelled mid-stream; (d) an approval request becomes a protocol message that our code can answer; (e) the scheduler fires in a long-running headless host with no client connected. Name the fallback if any one fails, for example our own loop on the Anthropic SDK with DSH dropped.

### 1.2 Approvals for actions on the PC have no owner - blocker
- **Lens:** design, codebase-details, inventive-catalyst
- **Where:** lines 22, 36, 60, 81
- **Gap:** The only risky action today is deleting a file on the PC to the Recycle Bin, only from the test folder. That runs on the PC, outside DSH's sandbox, which is on the Linux VPS. DSH's "Windows restricted-token runner" is irrelevant there. The old system bound each approval to the file's SHA-256 and Windows file ID, gave it an expiry, and allowed it to be consumed once (phase-2 spec §5.5). The PC refused actions that lacked a valid signed authorisation. The proposal drops the signed envelopes (line 81) and puts nothing in their place. The architecture also has no PC-side executor component at all.
- **Why it matters:** Without one, a replayed or forged tool call over the relay, or a call made through prompt injection, deletes files with no check on the PC.
- **Change:** Add a "PC actions" component to the Electron main process. It holds an allowlist (test folder only, Recycle Bin only). It carries out an action only after a fresh, unconsumed approval that names the exact file (path, size, hash) and has an expiry, and it keeps a local journal. Decide whether a per-action token issued by the relay is enough without Ed25519, and write the decision down.

### 1.3 Who decides what: the model or code - blocker
- **Lens:** design, inventive-catalyst
- **Where:** lines 45, 60, 102
- **Gap:** The old rule was that a model never decides approval validity, tiers or spending past the cap; code does (phase-2 spec, "never" list). In the proposal, "Voice commands ... are just more tool calls" and approvals and the cap are a plugin. Nothing says these rules are enforced in plugin code rather than in the prompt or persona.
- **Why it matters:** News pages and web content flow into the same context. Indirect prompt injection could then open windows, start spending or ask for deletions.
- **Change:** State that destructive and paid tools are gated in plugin code, whatever the model says. Approval is decided by a user action on the PC, never by a tool argument. The cap check happens before the model call, not after it.

### 1.4 The window plugin spans two deployments with no contract - important
- **Lens:** design, implementation-readiness
- **Where:** lines 4, 43, 49-57, 103 ("how a tool result becomes a window")
- **Gap:** A plugin is a DSH tool, which is npm code on the server, paired with a window page, which runs on the PC. The proposal does not say where the page code ships from, how versions are matched, or what the tool call returns. Possible returns include "opened", "PC offline", "user closed it" and a timeout.
- **Change:** Ship all window pages inside the signed Electron app. The server sends data only, never code. Define one message schema for `window.open/update/close/focus` with a window id, kind, a payload capped in size and a correlation id. Define the result codes and a timeout (for example 5 s, then "PC not reachable"). Version the schema and refuse a mismatched peer.

### 1.5 Real personal memories on the shared server go against an earlier decision - important
- **Lens:** codebase-details, inventive-catalyst
- **Where:** lines 4, 35, 59
- **Gap:** ADR-010 and the 22 Nov decision say: no real memories until Jarvis moves to its own server; the memory volume is plaintext on a shared box; encryption at rest comes later. ADR-009 accepts that a compromise of pubmedgemini or Traefik puts the host at risk. The proposal puts memories, and now every session log, on that box with no comment.
- **Change:** Either restate the move-out trigger and keep slice 5 behind it, or decide openly to accept the risk. If you accept it, add encryption at rest for `$DSH_HOME` and the memory folder.

### 1.6 The spike and slice order leave the hardest risk, voice, to slice 3 - important
- **Lens:** zoom-out
- **Where:** lines 86-92
- **Gap:** Jarvis is meant to be voice-first. Moving to Electron loses the Rust wake word, which caught 20 of 20 in testing (ADR-015), and the helper's supervisor. Voice was where most of the old project's rework went: the cold start up to 60 s, echo on loudspeakers and the Windows timer faults.
- **Change:** Add a second half-day to the spike in which Electron starts the existing `helper/` build and gets one `heard` line and one spoken reply. Decide where the wake word lives before slice 1 (see 3.4).

### 1.7 Two moving parts where one may do: relay plus "window bridge" plugin - important
- **Lens:** zoom-out
- **Where:** lines 49, 53, 98-99
- **Gap:** The proposal has a separate relay process that starts DSH in the sdk profile, and also a DSH plugin for the window bridge, with a fallback in which the plugin "opens a link to the relay". That is three ways of wiring it and no choice between them.
- **Change:** Pick one main design. The simplest is a long-running headless DSH host whose own Jarvis plugin opens a WebSocket bound only to the server's Tailscale address. The plugin does the auth, streaming, window calls and approvals, and there is no separate relay process. Keep the sdk JSON-RPC route only if the spike shows plugins cannot hold a socket. Either way, this also settles whether the scheduler keeps running (1.1).

### 1.8 No latency target - important
- **Lens:** codebase-details
- **Where:** absent
- **Gap:** The old target was under 3 s from end of speech to panels (news-wall spec), with a measured 1.3-1.9 s to the first reply chunk. The proposal adds a hop (PC to Mumbai relay to DSH to the model) and sends even "close the news" through the model.
- **Change:** Carry over the 3 s target and the time-to-first-speech target. Add a local fast path: deterministic window commands such as close, minimise, bring back, louder, pause, stop talking and clear the screen are handled on the PC with no model call. They are reported to the server afterwards as context.

### 1.9 The model choice ignores tool-calling quality and data residency - minor
- **Lens:** zoom-out
- **Where:** line 9
- **Change:** Decide on the evidence of the old brain eval set (about 30 phrasings per action, `jarvis-eval`), run through DSH against both models. Note that DeepSeek's API would receive personal memory content, and let the user decide on that.

---

## 2. UI/UX of the orb and window system

### 2.1 Offline and server-unreachable behaviour is unspecified - blocker
- **Lens:** design, implementation-readiness
- **Where:** absent (line 45 says only "keep running on the server when the PC is off")
- **Gap:** The proposal does not say what the orb shows or does when Tailscale is down, the VPS is down, DSH has crashed or the model API is down. It does not say whether typed text is queued or refused, or what happens to open windows, a reply in flight or a pending approval card. The old system named every fallback: "My voice is unavailable" with Try again, the screen naming the voice in use, Claude-down holds, and a status line for the link.
- **Change:** Add an orb state table: connected / reconnecting / server unreachable / model unavailable / over budget / voice unavailable. Give each state a visual cue, a spoken line and what still works locally. Local window commands and "stop" should always work. Refuse requests while offline rather than queueing them, or expire queued ones after 1 h, as in the old K2-5 rule. Use reconnect with backoff. Restore the session on reconnect. Mark any approval card stale when the link drops.

### 2.2 The approvals UI is undefined and can be fooled by audio - blocker
- **Lens:** design, codebase-details
- **Where:** lines 36, 60, 103
- **Gap:** The proposal does not say what the card shows, where it appears, when it expires, or what happens to more than one card. The old rules were: say "approve" only when exactly one card is showing; approval cannot be given from the Board; an own-voice guard stops George's words being taken as a request (README; ADR-015 addendum R21-R24). The new design adds live TV and YouTube windows that play speech through the same speakers the mic hears. A news anchor saying "approve" could approve an action.
- **Change:** Specify the card: the exact object (file name, size, folder), a cost estimate, an expiry countdown, and an Approve button on the orb only. Accept voice "approve" only when one card is showing, while no media window is playing (or with media paused automatically while a card is up), and only if the helper's own-voice guard passes. Approval is never possible from task windows; their IPC does not expose it.

### 2.3 The window lifecycle, focus and multi-monitor behaviour are unspecified - important
- **Lens:** design
- **Where:** lines 51-52
- **Gap:** The proposal does not say:
  - where a new window opens;
  - whether it takes focus away from what the user is typing;
  - what happens with two monitors (the old Board went full screen on the monitor Jarvis was not on);
  - how windows are restored when a monitor is unplugged or the scaling changes;
  - how many windows can be open at once;
  - what "bring back the canvas" refers to after a restart;
  - whether closed windows are kept (the old Board had "Recently closed" and kept panels across restarts).
- **Change:** Add a window-manager spec:
  - Open without taking focus (`showInactive`).
  - Remember placement per monitor arrangement, and pull a window back on screen if it falls off.
  - Cap open windows (for example 6) and minimise the oldest beyond that.
  - Give each window a short spoken name and a number, so voice can refer to it.
  - Keep a recently-closed list and restore windows after a restart.
  - Choose a second-monitor default.

### 2.4 The orb is always on top, see-through and clickable, with no rules for any of it - important
- **Lens:** design, zoom-out
- **Where:** line 51
- **Gap:**
  - A transparent always-on-top window on Windows blocks clicks over its whole square unless you forward mouse events for the transparent pixels.
  - It sits over full-screen video and games.
  - It has no summon or hide gesture. The old backlog had a global hotkey (Ctrl+Shift+J), start at login and a single instance.
  - The `backdrop-filter` glass look in widget.js does not blur the desktop behind an Electron window.
- **Change:** Specify click-through outside the orb circle, auto-hide when a full-screen app is in front, a global hotkey, a tray icon with Quit and Settings, a single-instance lock, start at login, and a choice of `alwaysOnTop` level.

### 2.5 Voice control of windows needs a referent model - important
- **Lens:** implementation-readiness
- **Where:** lines 33, 45, 54-55
- **Gap:** The proposal does not say how "open number 3", "louder", "pause" and "close it" map to a window. It does not say whether that state lives on the PC or the server, or how the brain learns what is on screen. The old desktop sent a short screen summary with every utterance (phase-2 spec §8, step 1).
- **Change:** Send a screen summary with every turn: open windows, their ids and numbers, the focused one, and what is playing. Define "it" as the most recently opened or focused window. Handle media controls locally (1.8).

### 2.6 Galaxy and settings windows are listed without scope - minor
- **Lens:** zoom-out
- **Where:** lines 69, 72
- **Change:** Move the galaxy window to "later" unless memory ships with enough notes to be worth drawing. In Settings, keep API keys off the PC (4.6). Settings holds voice, greeting, humour dial and model choice only.

---

## 3. Front end (Electron app, windows, audio)

### 3.1 No Electron security baseline - blocker
- **Lens:** design, codebase-details
- **Where:** lines 56-57, 83, 90
- **Gap:** "Sealed off from files and network" is the whole spec. The old seal took six layers and two reviews (hostile-page review). A page policy alone leaked through prerender, WebRTC, navigation lookups, autoplay and the app-wide CSP that allowed YouTube. That check has also never been run on Windows ("Result on Windows: Not yet run"). Electron needs its own version of the seal.
- **Change:** Write the baseline into the proposal:
  - **Every window:** `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, and a narrow per-window preload exposing only that window's commands.
  - **Navigation and permissions:** deny `will-navigate` and `setWindowOpenHandler`; open https links in the system browser after re-checking the address; refuse mic, camera, notifications and clipboard through `setPermissionRequestHandler`.
  - **Canvas and artifact windows:** each gets its own in-memory `session` partition with `webRequest.onBeforeRequest` cancelling everything except the app's own scheme, a strict CSP, no autoplay, the audio muted, and WebRTC IP handling off.
  - **Origin:** pages are served from a custom protocol, never `file://`.
  - **Hostile test:** port `crates/jarvis-node/examples/hostile.html` and `canvas-hostile-check.py` into an Electron test, and run it on Windows before slice 4 ships.

### 3.2 IPC trust is not defined - blocker
- **Lens:** design
- **Where:** lines 53, 82
- **Gap:** The old rule was that each window can call only its own commands, and the Board had none for quit, approve, enrol or the key (README). Electron main-process IPC is open to any renderer unless you check the sender.
- **Change:** Validate `event.senderFrame` against a window-to-allowed-channel table in main. Validate every payload against a schema. Give task windows no channels for approvals, settings, keys, the relay link or PC actions.

### 3.3 Reusing widget.js is a rewrite of its edges, not a copy - important
- **Lens:** codebase-details
- **Where:** lines 63-73
- **Gap:** `widget.js` is one roughly 1,550-line IIFE built to be embedded in someone else's web page.
  - It sits in a shadow DOM in a fixed-position host div (lines 38-49).
  - It finds its server from its own `<script src>` (line 24) and calls `/api/config`, `/api/graph`, `/api/ask`, `/api/speak` and `/api/voice-log`.
  - It listens with the browser's `SpeechRecognition` (line 25, about lines 1285-1343). That does not work in Electron, which ships without Google's speech service.
  - It falls back to `speechSynthesis`.
  - It turns into a full-page galaxy on a question.
  - Its own notes say barge-in leaves Chrome's mic silent on some Windows PCs (lines 29-31).
- **Change:** Say it plainly: we fork the orb's visuals and state animation (idle, listening, speaking and the mini galaxy canvas), and replace its transport, listening, speech and full-page mode. Budget it as a task in slice 1, not a copy.

### 3.4 The voice sidecar's source is misidentified, and the wake word has no home - blocker
- **Lens:** codebase-details
- **Where:** lines 61, 71, 89, 100
- **Gap:** `web-assistant/voice/` is a server-side HTTP text-to-speech service (`POST /speak` returns WAV, plus `GET /health`; `voice/README.md`). It does not listen and has no wake word. The PC-side source is `jarvisdesktop/helper/`, a Pipecat 1.17 program. It talks one JSON message per line over stdin/stdout and includes faster-whisper, Silero, Smart Turn, talk-over and the own-voice guard. Three things around it were in Rust and are dropped with Tauri:
  - The wake word stayed in the Rust app (sherpa-onnx, `crates/jarvis-ears`; ADR-015: "The wake word stays in the Rust app").
  - The supervisor: restart once, a 60 s ready limit and the built-in fallback voice.
  - The SHA-256-pinned downloader for the helper (about 143 MB) and its models (about 140 MB plus 354 MB): `crates/jarvis-helper/src/install.rs`.
- **Change:**
  - Name `jarvisdesktop/helper/` as the voice source.
  - Add a task to move the wake word into the helper, for example openWakeWord or sherpa-onnx KWS in Python, or to keep it in a small native piece.
  - Port the supervisor and the pinned downloader to the Electron main process.
  - Decide the fallback voice. In Electron that could be the web-view speech that ADR-015 removed on purpose; say whether it comes back.

### 3.5 Known voice defects carried over are not mentioned - important
- **Lens:** codebase-details
- **Where:** line 31 ("talk-over stops George mid-sentence: Yes")
- **Gap:** On loudspeakers with talk-over on, George cuts his own replies short, and cut-off words become paid requests. Echo cancellation was planned for slice 3 and never built (status 29 Nov; ADR-015). Media windows in the new design add a second sound source the mic will hear.
- **Change:** Put echo cancellation, including the media windows' audio as a reference or ducking media while listening, into slice 3's scope. Keep the `mic_open_while_speaking` escape hatch.

### 3.6 Packaging, signing and auto-update are missing - important
- **Lens:** implementation-readiness, codebase-details
- **Where:** absent
- **Gap:** The web-assistant .exe is unsigned and shows a SmartScreen warning (README). The old backlog listed auto-update with a signing key. Electron with the helper and models adds up to several hundred MB of first-run downloads.
- **Change:** Choose electron-builder with NSIS and electron-updater, publishing to GitHub Releases. Decide whether to code-sign: a certificate, or accept SmartScreen for personal use and say so. Pin the Electron version and keep it current for Chromium security fixes. Write down where the per-user data folder lives and how to uninstall the old Tauri app (`%LOCALAPPDATA%\in.mhsurgery.jarvis`, the Credential Manager entry, `node.toml`).

### 3.7 The YouTube and live TV window needs a check in the spike - important
- **Lens:** implementation-readiness
- **Where:** lines 33, 55
- **Gap:** Embedded YouTube needs a real HTTP origin and referrer; embeds from `file://` or bare custom schemes fail. Live streams go offline; the old spec moved to the next channel and said which one was playing. Media windows need network, so they cannot share the canvas lockdown.
- **Change:** Add a spike check that a live channel plays from the app's origin in Electron. Carry over the channel list and the fallback order. Give media windows a separate session that allows only YouTube and the image hosts.

### 3.8 Credentials on the PC - minor
- **Lens:** design
- **Change:** Store the device token for the relay with Electron `safeStorage` (DPAPI on Windows), never in plain config.

---

## 4. Back end (DSH on the VPS, relay)

### 4.1 Auth between the PC and the relay is unspecified - blocker
- **Lens:** design, codebase-details
- **Where:** lines 79, 98
- **Gap:** The proposal drops enrolment and signing, and puts nothing in their place. Being on the tailnet is not identity: phones "later", shared nodes or a compromised device could drive the brain and trigger PC actions. The old gateway checked the peer's Tailscale identity with `whois` on each connection, never trusting the message, bound only to the tailnet address, and refused `0.0.0.0` (phase-2 spec §6, line 261).
- **Change:**
  - Bind the relay to the server's Tailscale IP only.
  - Check the caller's identity with Tailscale `whois` against an allowlist of device names and tags.
  - Add a per-device token issued by a one-time enrolment code and kept in `safeStorage`.
  - Add a Tailscale ACL so only `tag:jarvis-client` reaches the relay port.
  - Use TLS (Tailscale certs) or rely on WireGuard, and write down which.
  - Audit connection refusals.

### 4.2 The streaming and session model is unspecified - blocker
- **Lens:** implementation-readiness, design
- **Where:** lines 44-45, 98, 103
- **Gap:** The proposal does not say whether there is one long-lived session or one per conversation. It does not say:
  - what happens when a second utterance arrives mid-turn, or after talk-over (old turn numbers, R19/R23);
  - how a dropped PC connection resumes an in-flight reply;
  - how the server speaks first (approval expiring, cap near, reminder) when no turn is open, which the old outbox handled;
  - how a session log that only grows is kept inside the context window.
- **Change:** Write a relay protocol section with:
  - message types: `utterance` (with a turn id and screen summary), `delta`, `final`, `cancel`, `window.*`, `approval.request`/`approval.decision`, `notify`, `status`, `ping`;
  - one session per day or per topic, with a rollover rule and a summary carried forward;
  - one turn at a time, where a new utterance cancels the old turn;
  - server-to-PC messages held until delivered or expired.

### 4.3 The spend cap has no mechanism - blocker
- **Lens:** codebase-details, design
- **Where:** lines 37, 60, 102
- **Gap:** DSH has no budget feature listed. The old design was Rs 5,000/month, with a reservation made under a lock before each call, settled with the real token cost afterwards, a daily ceiling, held requests expiring after 1 h, and a warning near the cap (phase-2 spec §5.6, §10, K2-5). In the new design the agent loop is DSH's, so a plugin only sees the calls if it wraps `ctx.llm`. That is unverified.
- **Change:** Specify a `ctx.llm` wrapper plugin that reserves an estimated cost before each call and settles the real cost after. It refuses when the reservation would pass the cap. It keeps prices per model in INR. It writes a small append-only usage file and reports month-to-date spend to the orb. Add a spike check that every model call, including tool-loop turns and sub-agents, passes through that wrapper.

### 4.4 Deployment on the shared server is unspecified - important
- **Lens:** implementation-readiness, codebase-details
- **Where:** lines 4, 103 ("DSH home folder location")
- **Gap:** The proposal does not say:
  - whether DSH runs in a container (the old stack used Hostinger's Docker manager with images from GHCR) or on the host's Node 24.9;
  - what memory and CPU limits it gets on a KVM 2 that already runs Traefik, pubmedgemini, Ollama, Postgres 16 and the live old Jarvis stack (gateway, core, scheduler, Postgres 17);
  - how and when the old stack is shut down, including the gateway on the tailnet port 8443;
  - what happens to the existing memory git repo.
- **Change:** Add a deployment section covering:
  - a container with a pinned image, `npm ci --ignore-scripts` from a lockfile (never `npx @deepseek-ai/dsh` in production), memory and CPU limits, a non-root user, and no published host ports;
  - `$DSH_HOME` on a named volume;
  - a decommission checklist for the old stack, with its data exported first;
  - a runbook in the repo, so the server can be rebuilt from the repo as ADR-009 requires.

### 4.5 Backups, retention and the privacy of session logs are not covered - important
- **Lens:** codebase-details
- **Where:** lines 24, 80
- **Gap:** The old backups were Postgres dumps. Now the state is files: session `.jsonl` logs, memory markdown and the usage and approval files, and nothing backs them up. The old rule was "nothing said is logged: counts and timings only" (ADR-015). DSH's session log stores everything said, word for word, forever, on a shared box.
- **Change:** Back up `$DSH_HOME` and the plugin data daily (restic or tar to a second location), and run one restore drill. Set a retention period for session logs, for example 30 days, then summarise and delete. Keep spoken content out of the relay and app logs.

### 4.6 Where secrets and API keys live - important
- **Lens:** codebase-details
- **Where:** lines 9, 72
- **Gap:** The Settings window lists "keys", which suggests keys are typed on the PC and sent up. ADR-009 says secrets live in `/etc/jarvis/secrets/` (0600) as Docker Compose file secrets, never in the Hostinger Docker manager environment field (its API returns them in plain text) and never in the repo.
- **Change:** Keys live on the server only, read from a mounted secret file; the PC never holds or sends a model key. Settings shows "key present / last 4", as web-assistant does. Keep provider errors scrubbed of keys.

### 4.7 Upgrading a developer-preview harness - important
- **Lens:** design, zoom-out
- **Where:** line 97
- **Gap:** "Pin exact version" is necessary but not enough. Plugins rely on `ctx.*` interfaces that the vendor says will break. Node 24.9 on the server must be kept patched separately. Nothing says whether DSH sends telemetry.
- **Change:** Add a contract test suite to CI that boots the pinned DSH with our plugins. It runs a scripted turn, a window call, an approval, a cap refusal and a cancel, and every upgrade must pass it. Keep our plugin code behind a thin adapter so a DSH API change touches one file. Check for and turn off telemetry.

### 4.8 Memory design is unspecified - important
- **Lens:** codebase-details, implementation-readiness
- **Where:** lines 35, 59, 91
- **Gap:** The old engine had stable ids, categories, tags that only a person can confirm, deterministic retrieval and a per-viewer visibility check ("no automatic parental access to PRIVATE"; ADR-010). The proposal has only "notes as markdown files".
- **Change:** Decide whether the old engine's rules carry over, and how memories are retrieved into a turn: injected before each turn, or by a tool. Set the write policy: what the model may save without asking, and how the user lists, corrects and deletes memories by voice.

### 4.9 Observability - important
- **Lens:** implementation-readiness
- **Where:** absent
- **Change:** Add timing logs from end of speech to first word and to window open, as the old timing logs did. Add a relay health endpoint on the tailnet, a daily spend line, a log of DSH crashes and restarts (with restart on failure), and an alert to the orb when the server is degraded.

### 4.10 News fetching and caching on the server - minor
- **Lens:** codebase-details
- **Where:** line 45
- **Gap:** The old design pre-cached headlines every few minutes so a request never fetched while the user waited, and moved to the next channel when a live stream was offline. In the new design this would be a DSH background job (`ctx.jobs`), which is unverified.
- **Change:** Specify a news cache job with the old source list. Test against saved feeds, including a broken one.

### 4.11 Test and eval plan - important
- **Lens:** codebase-details
- **Where:** line 83 (evals "survive as reference")
- **Change:** Each slice keeps:
  - the brain eval set, re-run through DSH;
  - feed fixtures;
  - the hostile-page test;
  - relay protocol contract tests;
  - Windows CI for the Electron app;
  - the helper's Windows timer and task-order tests (`helper/tests/coarse_timer.py`, `shuffled_tasks.py`).

  Give each slice acceptance criteria and a live check on the PC.

### 4.12 Licences - minor
- **Lens:** codebase-details
- **Change:** Carry over ADR-015's note: espeak-ng (GPL-3.0), faster-whisper, CTranslate2, PyAV/FFmpeg. Add Electron and DSH (MIT) and any community plugins.

### 4.13 Small factual fixes - minor
- **Lens:** codebase-details
- Line 22: the "Windows restricted-token runner" does not apply to DSH on a Linux VPS. Remove it or say it is not used.
- Line 2 of the decisions (line 10): "same JS as DSH and the web-assistant orb" is true only of `widget.js`; web-assistant's backend and voice are Python.
- Line 35: "Memory ... Today": the old engine was built, but Phase 1 held no real memories, so there is no user data to migrate yet. Check this before planning a migration.

---

## Missed entirely

- **A PC-side action executor:** the allowlisted test folder, Recycle Bin deletes and a journal. It was the only risky action Jarvis had.
- **Prompt-injection defence** for news and web content that flows into tool calls and canvas pages.
- **Messages the server starts** (approval expiring, cap near, reminders, "Claude is down") and delivery when the PC comes back online.
- **Cancel and interrupt** of a turn when the user talks over George, and turn numbering so a reply that was talked over is dropped.
- **Global hotkey, tray icon, single instance, start at login and a Quit path.**
- **Code signing and auto-update** for the Windows app.
- **Decommissioning the live old Jarvis stack** on the shared server, and uninstalling the old desktop app and its stored key.
- **Rules for content on the PC:** what the app keeps locally (old: `conversation.jsonl`, `board.json`), for how long, and how to clear it.
- **Household and multi-person identity:** the old design was family-scoped, with a viewer on every memory read.
- **A local fast path** for window and media commands, so they work offline and without a model call.
- **Mic and media interaction:** ducking or pausing media while listening, and keeping TV speech from triggering the wake word or "approve".
- **A go/no-go exit plan** if DSH fails the spike.
