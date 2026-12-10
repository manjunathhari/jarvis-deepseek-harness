# verify: Dan checks a claim before he calls it true

Written by Dan (DSH admin chat, 10 Dec 2026) as a separate bundle, `jarvis-dsh-verify 0.1.0`,
and brought into the relay with review changes (below). Dan states a claim and the checks
that would prove it; the code decides whether they passed, and every verdict is logged.

| tool | what it does |
|---|---|
| `verify(claim, checks, mode?, record?)` | Runs 1 to 20 checks and returns VERIFIED / NOT VERIFIED with the evidence. `mode: "any"` passes when one check passes; the default `"all"` needs every one. |
| `verify_log(limit?, days?, failuresOnly?)` | The recent verdicts, newest first: what was claimed and whether it held. |

A check is one of:

| kind | passes when |
|---|---|
| `file` | The path exists (or is absent, with `exists: false`), holds every `contains` text, lacks every `notContains` text, and is at least `minBytes` big. |
| `search` | The literal `query` appears at least `minMatches` times under `path` (optionally only in files with the given `extensions`). |
| `url` | A public http(s) page returns `status` (200-399 by default) and contains / lacks the given text. |

A prompt line tells Dan to check before he says something is done, saved, live or true,
and to say "unchecked" when a claim can't be turned into a check.

## What it may read

- **Files:** only Dan's own folders: the workspace, the artifacts folder, the document
  library and `JARVIS_DOCUMENTS_ROOTS`, plus `JARVIS_VERIFY_ROOTS` (colon-separated). Real
  paths are compared, so a symlink can't lead out. Names that look like keys, tokens or
  cookies (`.env`, `*.pem`, `*.key`, `id_rsa`, `.credentials*`, `*cookies*`, `secrets/`,
  `*token*`) are never read, even inside those folders. Search does not follow symlinks.
- **Web:** public addresses only, using the browser's rules (`browse-policy.ts`): no
  localhost, private, link-local, tailnet (`*.ts.net`, 100.64/10) or Docker names. Every name
  is resolved first and refused if it points at a private address, and every redirect is
  checked again (at most 5). GET only.
- **Not the PC folder:** verify runs on the server; files Dan wrote with `fs_write` live on
  the PC or phone. Use `fs_info` / `fs_read` for those.

## What was changed from Dan's bundle, and why

1. **No `command` check.** The bundle ran any program, or any `/bin/sh -c` line, with the
   whole server environment (model keys, gate tokens) and no approval card. Dan's session has
   no shell on purpose (docs/archify.md), and he reads untrusted web pages, so one injected
   instruction could have run a command and printed a key. If the user wants command checks,
   they come back as a separate change: a fixed list of programs, a cleaned environment, and
   a yes card on the orb.
2. **No `git` check.** There is no repository on the server that is Dan's work (Alfred works
   in his own box), and `git status` in an unknown repository can run that repository's
   hooks and fsmonitor.
3. **Folders and addresses fenced** as above. The bundle could read any file (for example
   `/data/secrets/youtube-cookies.txt`) and fetch the gate or the DSH admin on 127.0.0.1.
4. **Evidence is not kept in the log**, only the claim, the verdict and each check's one-line
   detail, so page text and file lines don't pile up on disk.
5. **In the relay, not a separate bundle.** No Dockerfile or entrypoint change, so nothing new
   can stop Dan from starting. The handover's `pin-image.py` put its block before `BUNDLES`
   is first set; with the entrypoint's `set -u` that is `BUNDLES: unbound variable` and the
   container exits. It also wasn't in PR 103's pinned list, so every boot would have logged
   it as a dropped runtime plugin.

`JARVIS_VERIFY=0` turns the tools and the prompt line off. The DSH log says
`jarvis-relay: verify on` or `off`. Helpers and Jeeves don't get these tools (their tool
lists are fixed).

## Limits

20 checks per call; a url check times out at 15 s by default (60 s at most). Files over
4 MB are not read for text; search reads at most 4,000 files of 2 MB; page bodies up to
200,000 characters. Verdicts go to `$DSH_HOME/verify/verdicts.jsonl` (0600; the folder is
0700; `JARVIS_VERIFY_DIR` moves it).

A passing verdict means "these checks passed", not "the work is right". Picking the checks
is still a judgement.

## Tests

`server/relay/test/verify.test.mjs`: every check kind, folder and symlink escapes, secret
names, private addresses (also after DNS and after a redirect), command/git refused, all vs
any, the log (mode, no evidence, filters), and registration through a fake ctx. End to end:
`verify: checks a claim in the library, refuses the server outside it and local addresses,
logs the verdict` in `server/test/fake-pc.mjs`.
