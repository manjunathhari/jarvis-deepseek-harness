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

1. Dan loads the `archify` skill, writes a `candidate.json` under
   `.archify/<type>-<slug>-<time>/` in his working folder, and runs
   `node …/archify.mjs finalize …` with his `bash` tool (about 4 s per diagram).
2. He shows the result with **`open_artifact_from_file`** (relay, `artifacts.ts`):
   it reads an `.html`, `.svg` or `.md` file inside the working folder (links out of it
   are refused), up to 1.6 MB, and opens it in the artifact panel. With `artifactId`
   it adds a version. A diagram page is about 0.9 MB, so it never passes through the
   model.
3. `get_artifact` reads back at most 60,000 characters; for a bigger version it says
   which file it came from instead, so Dan repairs the candidate and re-runs finalize.

The app's artifact limit is 1.6 M characters (was 300,000; `app/src-tauri/src/artifact.rs`).
An older app refuses a diagram page, so the Windows app and the APK need a new build.

## Checked

- Trial (7 Dec 2026, throwaway profile, DSH 0.2.2-rc.5): the skill is listed and loads;
  an architecture diagram passed all four finalize gates (validate, deliver, check,
  browser-check), also when run through DSH's own `bash` tool; the page rendered with no
  errors and no outside requests under the artifact panel's exact CSP in a
  `sandbox="allow-scripts"` frame.
- `server/test/fake-pc.mjs`: "a big page from a file (an Archify diagram) opens in the
  panel" sends a 0.93 MB page through relay and gate.

## Upgrading

New Archify version = read its changes and its `cordis.patch.yml` again (it is host
code), then change `ARCHIFY_DSH_VERSION` and `ARCHIFY_DSH_SHA256` together.
