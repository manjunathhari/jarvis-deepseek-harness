# Dan's video tools: yt-dlp and ffmpeg

Dan's `video_probe`, `video_storyboard`, `video_subtitles` and `video_zoom` (and a few helpers) come
from the third-party DSH plugin **dsh-video-storyboard** (npm, by SAOS-3624, MIT). It is pinned in the
image like Archify: the Dockerfile's `video` stage packs exactly 0.8.5 and checks its sha256
(`a2b9d876…257a`, the tarball npm serves, sha1 matching npm's `ae765015…`), and `entrypoint.sh` adds it to
Dan's profile and to DSH's bundle list on every start. `JARVIS_VIDEO=0` leaves it out.

Why pinned: it used to be added to the live profile by hand (`dsh plugin add`). The entrypoint rewrites
the bundle list on every start, so the 7 Dec restart dropped it and Dan got `unknown tool "video_probe"`.
The entrypoint now logs any bundle it drops (`bundles: not loading …`). A new version means a new review,
a new checksum in the Dockerfile and in `server/test/run-e2e.sh`.

Dan's prompt gets a short "Video:" section only when the tools are registered.

The image also ships the programs it runs:

| program | why | where in the image |
|---|---|---|
| `yt-dlp` | fetch online videos (YouTube links): probe, download, subtitles | `/usr/local/bin/yt-dlp` (wrapper) → `/opt/yt-dlp/venv`; `DSH_YTDLP_PATH` points at the wrapper |
| `ffmpeg`, `ffprobe` | read the video, cut frames, draw the storyboard, read embedded subtitles | Debian's `ffmpeg` package; `FFMPEG_PATH`/`FFPROBE_PATH` give the full paths, which the plugin hands to yt-dlp (found only by name, yt-dlp saves videos without sound) |

## How yt-dlp is installed

- `server/yt-dlp/requirements.txt`: `yt-dlp[default]` at one version, with every dependency
  pinned and hashed (`pip --require-hashes --only-binary :all:`), in its own venv with Debian's
  Python 3.11. The command to regenerate it is at the top of the file. A new version means a new
  file and a rebuilt image; nothing updates itself at runtime (no `pip install` on the server).
- `[default]` includes `yt-dlp-ejs`, the scripts yt-dlp needs to solve YouTube's JavaScript
  challenges. They need a JavaScript runtime: yt-dlp's default is Deno, the image has Node, so
  `server/yt-dlp/yt-dlp.sh` adds `--js-runtimes node`. The plugin runs yt-dlp with
  `--ignore-config`, so a config file would be skipped; the wrapper is the one place it sticks.
- The image build runs `yt-dlp --version`, `ffmpeg -version` and `ffprobe -version`, so an image
  without them does not build.

## Transcripts

The plugin takes, in order: subtitles from the video (for a YouTube link, yt-dlp's subtitles and
automatic captions), then speech recognition only if `DSH_ASR_KEY` (or `$DSH_HOME/asr.json`) is
set. Neither is set up for Dan, so a video without captions gets a storyboard with no transcript.

## Checks

- `health_check` scope `video`: `video.tools` (which of the four tools are registered, the plugin
  version, and why any is missing), `video.ytdlp` and `video.ffmpeg` ([health-check.md](health-check.md)).
- End-to-end (`run-e2e.sh`): the pinned plugin in a real DSH; Dan is offered the four tools and the
  prompt section, health_check says they are loaded, and `video_probe` reads a clip made with ffmpeg.
- CI job `brain-video` builds the real image and runs `server/test/video-smoke.sh` in it: the
  programs, the plugin's own doctor, probe and storyboard of a generated clip (must pass), then a
  YouTube link (allowed to fail: YouTube may refuse a CI runner as a bot).

## Known limits

- CI result (7 Dec): from a GitHub runner, YouTube asked for a signed-in session, as expected for cloud IPs. The VPS is untested until deploy.
- 9 Dec: from the VPS too, YouTube refused both test links ("needs a signed-in session"). The fix is
  YouTube cookies, below.

## YouTube cookies

YouTube refuses the server's IP without a signed-in session, so the video tools get a `cookies.txt`.

1. Use a spare Google account, never the main one (YouTube can flag accounts used from servers).
2. In a private browser window: sign in, open youtube.com, play a video for a few seconds, export the
   youtube.com cookies with the "Get cookies.txt LOCALLY" extension, then close the window without
   signing out (signing out ends the session the cookies belong to).
3. The thread that deploys sets `JARVIS_YT_COOKIES` to the file in base64 (`base64 -w0 cookies.txt`) in
   jarvis-brain's env (vps_docker_get, keep every other line; never in hPanel's Docker Manager) and restarts.

At start the entrypoint writes it to `/data/secrets/youtube-cookies.txt` (0600, folder 0700) only when the
value is new, so cookies yt-dlp refreshes survive restarts; points `DSH_VIDEO_COOKIES` at it; and removes
`JARVIS_YT_COOKIES` from the environment before DSH starts. A value that is not a base64 cookies.txt with
youtube.com cookies is ignored. The log says `video cookies: N youtube.com cookies in use`, never a value.
`health_check video` shows `video.cookies`: none = warn, signed in until a date = ok, expired = fail.
When YouTube ends the session (it can, any time), make a new file the same way.

A daily check (`cookie-check.ts`) asks yt-dlp, with the cookies, for the id of one long-lived public video
(`--simulate`, nothing downloaded). It runs only while the video tools are registered, every
`JARVIS_YT_COOKIE_CHECK_HOURS` (default 24, 0 = off, anything unreadable = 24), never sooner than 10 min
after a start; the last result is kept in `$DSH_HOME/jarvis-video/cookie-check.json`, so a restart keeps the
daily rhythm and the bad spell. It waits while a video tool is running.

- yt-dlp says the account cookies are no longer valid, or the token was rejected: `video.cookies` error,
  one phone buzz per bad spell ("YouTube cookies stopped working"), `video.cookies` in health_check fails.
- "Sign in to confirm you're not a bot": dead cookies and a flagged server IP both look like this, so it is
  a warn (`video.cookies.botcheck`); two checks in a row buzz once ("YouTube is refusing the server").
- No network or a timeout: info only.

yt-dlp writes refreshed cookies back to the file it is given. The check gives it a copy; a whole, valid
refreshed copy then replaces the file by rename, with the old file kept as `youtube-cookies.txt.bak`. A
missing or broken cookies file (for example a video tool killed while writing it) is put back from `.bak`
at the next check (`video.cookies.restored`, warn).

The file is a login: never in git, the project files or a chat log once deployed.

## Review of dsh-video-storyboard 0.8.5 (7 Dec)

- Package: 3.2 MB, pure JS, no dependencies (peer: `@deepseek-ai/dsh-tools`), no install scripts, no
  telemetry. Tools are registered into DSH (`inject: tools, attachments`).
- Runs: ffmpeg/ffprobe, yt-dlp (argv, never a shell), and a Python found on PATH for optional OCR and a
  Windows-only playback reader (both skip when their Python packages are missing, as here).
- Network: only through yt-dlp for the link given; Bilibili's API for Bilibili subtitles; an ASR endpoint
  only if `DSH_ASR_KEY`/`asr.json` is set (not set); `127.0.0.1` DevTools ports for a browser-time feature.
  Links to private or loopback hosts are refused, also after DNS (redirects and DNS rebinding are not
  covered: noted by the author).
- Writes: downloads and frames under `DSH_VIDEO_MEDIA_DIR` (set to `/tmp/dsh-video-storyboard/media`,
  emptied on restart; cap `DSH_VIDEO_MEDIA_MAX_MB=1024`).
- Local paths: any file the server user can read can be given as a video; only Dan has these tools.
- Will not start an ASR server unless `asr.json` says so (`manage.start`); none is configured.
