#!/bin/sh
# yt-dlp for Dan's video tools (docs/video-tools.md). YouTube needs a JavaScript runtime;
# this image has Node, not Deno (yt-dlp's default). The video plugin runs yt-dlp with
# --ignore-config, so a config file would be skipped: the flag goes here instead.
exec /opt/yt-dlp/venv/bin/yt-dlp --js-runtimes node "$@"
