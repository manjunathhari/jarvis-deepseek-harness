---
name: code-map
description: Use when you need to find where something lives, who uses it, what a change touches, or which tests reach it: ask the code map (code-review-graph) before reading or grepping.
---

# The code map

`code-review-graph` is installed in your box and already holds a graph of this checkout:
every function, class, import, call and test, for TypeScript, JavaScript, Rust, Python and
the rest. The worker builds it when the job starts and updates it after every edit (yours
and your helpers'), so it is current: a lookup waits (up to 15 s) while an update is running. Only the worker
builds or updates it: `build`, `update`, `install`, `watch`, `serve` and the like are refused.
If an answer ever disagrees with the files, trust the files. Run it in the shell from the checkout.

| Question | Command |
|---|---|
| What does changing these files touch? | `code-review-graph impact --files a.ts b.rs --detail-level compact` |
| Who calls this function? | `code-review-graph query callers_of <name>` |
| What does it call? | `code-review-graph query callees_of <name>` |
| Who imports this file? | `code-review-graph query importers_of <path>` |
| Which tests reach it? | `code-review-graph query tests_for <name>` |
| What is in this file? | `code-review-graph query file_summary <path>` |
| Where does a name or idea live? | `code-review-graph search <words>` |
| What does my whole change touch, and what is untested? | `code-review-graph detect-changes --base main --brief` |

Answers are JSON with `file_path` and `line_start`: open just those lines. Long answers:
pipe through `head -60` or `grep -E '"(name|file_path|line_start)"'`.

When to use it:
1. **Discussing**: after the notes' recipe names the files, run `impact` on them to see
   what else the change reaches. Put what you find in the plan's Files and Risks.
2. **Before changing a function's signature or behaviour**: `callers_of` and `tests_for`.
3. **Before the receipt**: `detect-changes --base main --brief`; cover what it calls untested
   or say why not.

What it cannot see: links made by name rather than by code. Examples are Dan's tools, which
are registered as strings in `server/relay/src/index.ts`, the frames between the apps and the
relay (`protocol.ts`), compose service names and environment variables. Use the recipes in
your notes and grep for those.

Your brief says when the map is off, still being built (the first one takes about half a
minute) or behind. If it says there is no graph, carry on with grep and try again later.
