#!/bin/sh
# Alfred's code-review-graph: the real tool (/opt/codemap), for reading only. Only the worker
# builds or updates the map (it runs /opt/codemap directly), so a subcommand that writes, installs
# or serves is refused here, wherever options put it. A lookup first waits (up to 15 s) while the
# worker is writing the map, so it never reads a half-updated graph: the worker holds
# .code-review-graph/.alfred-lock exclusively while it builds or updates; lookups take it shared.
real=/opt/codemap/bin/code-review-graph
for a in "$@"; do
  case "$a" in
    query|impact|search|detect-changes|status|flows|flow|communities|community|architecture|large-functions|dead-code|hook-status) break ;;
    install|init|uninstall|build|update|postprocess|embed|watch|context-history|forget|visualize|wiki|register|unregister|repos|eval|enrich|hook-update|refactor|serve|mcp|daemon)
      echo "code-review-graph $a is the worker's job (the worker updates the map when you ask it, after a quiet minute, and before the receipt): ask with the code_map tool, or query / impact / search / detect-changes" >&2
      exit 2 ;;
  esac
done
top=$(git rev-parse --show-toplevel 2>/dev/null) || exec "$real" "$@"
lock="$top/.code-review-graph/.alfred-lock"
[ -f "$lock" ] || exec "$real" "$@"
exec 9<"$lock"
flock -s -w 15 9 || echo "code map: still updating after your last edit; this answer may miss it" >&2
exec "$real" "$@"
