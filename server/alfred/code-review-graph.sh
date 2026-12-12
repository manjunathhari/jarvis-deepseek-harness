#!/bin/sh
# Alfred's code-review-graph: the real tool (/opt/codemap), but a lookup first waits (up to 15 s)
# while the worker is writing the map, so it never reads a half-updated graph. The worker holds
# .code-review-graph/.alfred-lock exclusively while it builds or updates; lookups take it shared.
real=/opt/codemap/bin/code-review-graph
top=$(git rev-parse --show-toplevel 2>/dev/null) || exec "$real" "$@"
lock="$top/.code-review-graph/.alfred-lock"
[ -f "$lock" ] || exec "$real" "$@"
exec 9<"$lock"
flock -s -w 15 9 || echo "code map: still updating after your last edit; this answer may miss it" >&2
exec "$real" "$@"
