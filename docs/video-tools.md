# Dan's video tools: yt-dlp and ffmpeg

Dan's `video_probe`, `video_storyboard` (and `video_subtitles`, `video_zoom`, …) come from the
third-party DSH plugin **dsh-video-storyboard** (npm, by SAOS-3624). It is not installed by this
repo: it was added to the live profile on the server outside the repo, so its version is whatever
was installed there. This repo only ships the programs it runs:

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

- `health_check` scope `video`: `video.ytdlp` and `video.ffmpeg` ([health-check.md](health-check.md)).
- CI job `brain-video` builds the real image and runs `server/test/video-smoke.sh` in it: the
  programs, the plugin's own doctor, probe and storyboard of a generated clip (must pass), then a
  YouTube link (allowed to fail: YouTube may refuse a CI runner as a bot).

## Known limits

- CI result (7 Dec): from a GitHub runner, YouTube asked for a signed-in session, as expected for cloud IPs. The VPS is untested until deploy.
- YouTube may ask a server's IP to sign in ("confirm you're not a bot"). Then the plugin needs a
  `cookies.txt` (`DSH_VIDEO_COOKIES`); none is set up. Try the link first.
- The plugin itself is unreviewed and unpinned (it lives on the server's data volume, not in this
  repo). Pinning it here like Archify would need a review first.
