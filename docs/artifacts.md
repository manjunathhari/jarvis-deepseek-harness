# Dan's artifact panel

Rich content Dan makes (an app such as a calculator, a chart or dashboard, a formatted
document, a diagram, an SVG picture, a file of code) opens in an **artifact panel**: docked
beside the orb's chat on the PC, a full-screen card on the phone. When Dan revises it, the
new content becomes the next version and the panel shows it; arrows flip back to earlier
versions. It is the artifact part of the Claude interface, nothing else.

```
Dan (server)                          gate (Rust)                 the app (PC or phone)
open_artifact / update_artifact  ──▶  window.open kind artifact ──▶ keeps every version (artifact.rs)
  versions on disk                    checks type, id, version      artifact: scheme serves each version
  $DSH_HOME/jarvis-artifacts/                                       panel / card: <iframe sandbox="allow-scripts">
```

## Tools (server/relay/src/artifacts.ts)

| tool | arguments | what it does |
|---|---|---|
| `open_artifact` | `type`, `title`, `content`, `language?` | New artifact, v1, opened on the device the user is using. Returns `artifactId`. |
| `update_artifact` | `artifactId`, `content`, `title?` | The whole new content becomes the next version. Updates the open panel, or reopens a closed one with its history. |
| `get_artifact` | `artifactId`, `version?`, `show?` | Reads a version back (so Dan can revise it); `show` reopens it. |
| `list_artifacts` | | Recent artifacts: id, title, type, latest version, when changed. |

`type` is one of `html`, `react`, `markdown`, `svg`, `mermaid`, `code`. Up to 300,000
characters a version, 100 versions kept. A short system-prompt section (`ARTIFACT_RULES`,
its own section so adding it does not start a fresh conversation) tells Dan when to use an
artifact rather than a note and what each type may contain.

## Wire format (docs/relay-protocol.md)

- `window.open` with `kind: "artifact"`: `content` is the latest version, and
  `artifact: { artifactId, type, version, language?, older?: [{ version, content }] }`.
  `older` carries as many earlier versions as fit in one 2 MB frame, newest first.
- `window.update`: `content` is the new version and `artifact: { version }`.
- The gate refuses an unknown type, an odd id or language, a version outside 1 to 10,000,
  extra fields, and artifact details on any other kind of window. Nothing in a frame can
  turn on the network: only the user's switch on the panel can.

## Rendering (app/src-tauri/src/artifact.rs, app/ui/artifact/)

- Each version is served by the app's own `artifact:` URI scheme
  (`http://artifact.localhost/v/<windowId>/<version>/<preview|code>` on Windows and Android).
- An HTML artifact's preview is its own page. Every other type, and every Code view, is
  `frame.html` with the content embedded as JSON (with `<` escaped), rendered by `frame.js`:
  - **react**: compiled in the frame with sucrase (JSX, TypeScript, imports); may import
    `react`, `recharts`, `lucide-react` and `lodash`; Tailwind (v4 browser build) styles it;
    errors show in the frame, never a blank page.
  - **markdown**: marked (GitHub tables), highlight.js for code blocks, Mermaid for
    ```` ```mermaid ```` blocks. **svg** inline. **mermaid** with Mermaid. **code** highlighted
    with line numbers.
- The libraries are built by `app/artifact-lib` (`npm ci && npm run build`, pinned in its
  lockfile) into `app/ui/artifact/lib/` (not committed) and embedded in the app. An
  artifact never loads code from the internet.

## Security

Inside the artifact frame:

- `<iframe sandbox="allow-scripts">` with no `allow-same-origin`: an opaque origin, so no
  cookies, no localStorage, no access to the panel, the orb or any other window; no popups,
  forms or top-level navigation.
- Every page from the scheme carries its own Content-Security-Policy: scripts, styles,
  images and fonts only from the app (or inline), `connect-src 'none'`, `frame-src 'none'`,
  `form-action 'none'`. No Tauri: the frame's origin is in no capability, and it cannot
  reach the IPC endpoint.
- `guard.js` runs first in every artifact page and removes WebRTC (which can reach the
  network around CSP). If an artifact navigates its own frame elsewhere (a link), the panel
  notices the extra load and puts the artifact back.
- **Network**: off by default. The globe button on the panel lets that one artifact use
  `https:` (fetch, images, scripts) until the user turns it off or the panel closes. Only
  the panel (the user) can switch it; the brain cannot.
- Dan's folder, memory and keys are never reachable from the frame. The panel's own buttons
  call `artifact_*` commands that only work for that panel's own window.

What the frame could still do with the network off: navigate itself (caught and reset, as
above). It only ever holds the artifact's own content, which Dan wrote.

## Panel controls

| | PC panel (task window) | phone card |
|---|---|---|
| Preview / Code | toggle | tabs |
| Versions | ‹ v2 of 3 › (Alt+← / Alt+→) | ‹ v2 of 3 › |
| Copy | button (the shown version) | ⧉ in the card header |
| Download | to Downloads, never replacing a file (`calculator-v2.jsx`, `.html`, `.md`, `.svg`, `.mmd`, code by language) | to Download/Dan |
| Save to Dan folder | `Artifacts\name-vN.ext`, after a yes on the orb (the PC's own card, checked by dan-files like Dan's writes) | not on the phone (the folder is on the PC) |
| Network | globe switch | globe switch |
| Full screen | ⛶ / F11, Esc to leave | ⛶ hides the header |
| Dock | puts it back beside the chat | n/a |

On the PC the panel opens docked to the right of the orb's window (or to the left when
there is no room; the right 45% of the screen when the chat is maximized), 720x640 or the
orb's height, resizable. It is a normal Jarvis task window, so `snap_window`,
`arrange_windows`, `move_window` and the rest work on it.

## Tests

- `app/artifact-lib`: `npm test` renders a calculator (clicks 7 × 6 = 42), a Recharts chart
  with a Lucide icon, a document with a table, highlighted code and a Mermaid diagram, plus
  SVG, Mermaid, code and HTML, in Chromium with the same CSP and sandbox; checks the sandbox
  (no fetch, images, storage, cookies, parent, Tauri, popups, WebRTC); drives the PC panel
  (v2 arrives, flip back to v1, Code, download, save, network) and the phone card.
- `app/src-tauri`: `cargo test --lib` (versions, sizes, CSP, data escaping, file names, docking).
- `server/gate`: `cargo test` (artifact frames). `server/relay`: `npm test` (store, frames).
- `server/test/run-e2e.sh`: Dan makes a calculator, revises it to v2 in the same panel, and a
  panel closed by hand reopens at v3 with v1 and v2.

## The tray (11 Dec 2026)

Every artefact now belongs to the conversation that made it, and each device has a tray
listing this conversation's artefacts, earlier conversations and "+ New conversation". See
[conversations.md](conversations.md).
