# Archify: Dan's diagrams

Dan can draw polished, interactive diagrams (architecture, workflow, sequence, data
flow, lifecycle, database tables, class, tree, timeline, waterfall) and one-page
explainers with [Archify](https://github.com/tt-a1i/archify), a third-party DSH skill.
Review: project files `jarvis-dsh/reviews/archify-dsh-review.md` (7 Dec 2026).

## How it is installed

- `server/Dockerfile` (stage `archify`) fetches exactly `@tt-a1i/archify-dsh@1.2.0` from
  npm and checks its SHA-256 (`6dbe684f…342a`, the author's published value). It bundles
  Archify skill 3.3.0 and was built and tested for DSH 0.2.2-rc.5, the version we pin.
- `server/entrypoint.sh` installs the tarball into the `jarvis` profile and adds
  `@tt-a1i/archify-dsh` to the pinned bundle list. `JARVIS_ARCHIFY=0` leaves it out.
  The start log prints `archify: 1.2.0, browser Chromium …` or `archify: off`.
- The bundle is skill-only: one `dsh-skill-filesystem` provider (`archify-plugin`)
  with one `!!js` line that resolves the package folder. No tools, no hooks, no telemetry.
- Image settings: `ARCHIFY_UPDATE_CHECK_DISABLED=1` (no daily check against GitHub
  Pages), `ARCHIFY_CHROME=/usr/bin/chromium` and `ARCHIFY_CHROME_NO_SANDBOX=1`.
  Archify's last gate (`browser-check`) opens each page in Chromium; without a browser
  `finalize` exits non-zero. Chromium runs without its own sandbox because Docker and
  Ubuntu 24.04 block the user namespaces it needs; it only opens the page Archify just
  wrote, offline.

## How Dan uses it

DSH's web profile switches its generic `skill` and `bash` tools off for Dan's session (only
the admin screen's coding presets have them), so Dan cannot run the skill himself. The relay
runs it for him (`server/relay/src/archify.ts`), only when the bundle is installed
(`jarvis-relay: archify on (...)` in the DSH log), and only then is the prompt section added:

1. **`archify_guide(type, part?)`**: the skill's own example and JSON schema for that type
   (`part: common` for shared definitions, `defaults` for layout advice).
2. **`archify_draw(type, title, diagram, artifactId?)`**: writes the diagram JSON to
   `.archify/<type>-<slug>-<time>/candidate.json` in the working folder (the output path is
   always set there), runs `archify finalize … --json` (validate, render, check, real-browser
   check; one at a time, 3 min limit, with no API keys in its environment) and, only when every
   gate passes, shows the page as an artifact. With `artifactId` it becomes the next version.
   A failure returns Archify's diagnostics and shows nothing.
3. **`get_artifact`** on an Archify artifact returns its diagram JSON, so a revision is
   "change it, archify_draw with the same artifactId".

Any other `.html`, `.svg` or `.md` file in the working folder can be shown with
**`open_artifact_from_file`** (inside the working folder only, up to 1.6 MB).
`get_artifact` reads back at most 60,000 characters of a big page.

The app's artifact limit is 1.6 M characters (was 300,000; `app/src-tauri/src/artifact.rs`).
An older app refuses a diagram page, so the Windows app and the APK need a new build.

## Checked

- Lesson (7 Dec): the first trial used DSH's headless profile, where `skill` and `bash` are on,
  so it missed that Dan's web-profile session has neither. The e2e row below uses Dan's real setup.
- Trial (7 Dec 2026, throwaway profile, DSH 0.2.2-rc.5): the skill is listed and loads;
  an architecture diagram passed all four finalize gates (validate, deliver, check,
  browser-check), also when run through DSH's own `bash` tool; the page rendered with no
  errors and no outside requests under the artifact panel's exact CSP in a
  `sandbox="allow-scripts"` frame.
- `server/test/fake-pc.mjs`: "a big page from a file (an Archify diagram) opens in the
  panel" sends a 0.93 MB page through relay and gate; with the real Archify installed in the
  e2e profile (`ARCHIFY_E2E=1`, the default) Dan draws a diagram, revises it to v2, and a
  diagram that fails its checks is reported and not shown.

## Upgrading

New Archify version = read its changes and its `cordis.patch.yml` again (it is host
code), then change `ARCHIFY_DSH_VERSION` and `ARCHIFY_DSH_SHA256` together.

## What archify_draw returns

Every result names the saved page and its size (`file`, `sizeKB`, and "The page is kept at .archify/…/name.html (N KB)" in the message), on success and on any failure after the page was written. A page over the panel's 1.6 MB limit is refused as "Too big to show: N KB (limit 1600 KB)" and no version is made. An Archify page carries its whole viewer inline, so even a small diagram is about 0.9 MB. Dan apps built before 7 Dec 2026 (before dan-android-87 and dan-windows-164) refuse anything over 300 KB, and archify_draw says so plainly instead of passing on the raw error.
