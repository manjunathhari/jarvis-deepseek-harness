---
name: code-map
description: Use when you need to find where something lives, who uses it, what a change touches, or which tests reach it: ask the code map (the code_map tool) before reading or grepping.
---

# The code map

The `code_map` tool answers from a graph of this checkout: every function, class, import,
call and test, for TypeScript, JavaScript, Rust, Python and the rest (code-review-graph,
installed in your box). The worker builds it when the job starts and updates it when you ask it, after a quiet minute, and before the receipt, so it is current:
a question waits (up to 15 s) while an update is running. If an answer ever disagrees with the files, trust the files.

| Question | code_map call |
|---|---|
| What does changing these files touch? | `ask: impact`, `target: "a.ts b.rs"` |
| Who calls this function? | `ask: callers`, `target: name` |
| What does it call? | `ask: callees`, `target: name` |
| Who imports this file? | `ask: importers`, `target: path` |
| Which tests reach it? | `ask: tests`, `target: name` |
| What is in this file? | `ask: file`, `target: path` |
| Where does a name or idea live? | `ask: search`, `target: words` |
| What does my whole change touch, and what is untested? | `ask: changes` (base main) |

Answers are short lines `name (Kind) path:start-end, call at N`: open just those lines.

When to use it:
1. **Discussing**: after the notes' recipe names the files, ask `impact` on them to see
   what else the change reaches. Put what you find in the plan's Files and Risks.
2. **Building**: your brief already holds the impact of the plan's files and the map's view of
   the code the plan copies (what it holds, who imports it, its tests); the worker asked.
   Before changing a function's signature or behaviour: `callers` and `tests`.
3. **Before the receipt**: `changes`; cover what it calls untested or say why not.

What it cannot see: links made by name rather than by code. Examples are Dan's tools, which
are registered as strings in `server/relay/src/index.ts`, the frames between the apps and the
relay (`protocol.ts`), compose service names and environment variables. Use the recipes in
your notes and grep for those.

The same map is in the shell as `code-review-graph` (query, impact, search, detect-changes)
if you need an option the tool does not take. Only the worker builds or updates it: `build`,
`update`, `install`, `watch`, `serve` and the like are refused.

Your brief says when the map is off, still being built or behind. If code_map says there is
no graph yet, carry on with grep and ask again later.
