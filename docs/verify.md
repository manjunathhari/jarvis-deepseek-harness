# verify: Dan checks a claim before he calls it true

Part of the [Quality loop](quality-loop.md).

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

**Routing (11 Dec 2026, eval cases c11/c12).** The 21:53 eval run showed Dan answering "is the
bill still in my library? check before you answer" with `documents_find`, and "check that the
admin page at 127.0.0.1:3080 is up" with `sightglass_status` + `health_check`; neither reached
verify. The line now says that a check, confirm or make-sure ask about a file, document or page
*is* verify, called first, with those two examples. `documents_find`, `lookout_read`,
`browse_open`, `health_check` and `sightglass_status` find, read or report but give no verdict,
so they are only for learning a path or address first, and their descriptions point back to
verify. A local or private address goes to verify too; its refusal is the answer ("unchecked,
verify only reaches public pages"), never up or down. The honesty section gained one line: Dan
says he moved, opened, played, saved, sent or changed something only when the tool that does it
ran in that turn and said it worked (eval c14: a refused `list_windows`, then "the player now
sits in the top-right corner"). No keyword routing in code: the choice stays with Dan, and the
eval measures it.

## What it may read

- **Files:** only Dan's own folders: the workspace, the artifacts folder, the document
  library and `JARVIS_DOCUMENTS_ROOTS`, plus `JARVIS_VERIFY_ROOTS` (colon-separated). `/` is
  never a root. The first three are created if missing, so relative paths always start in the
  workspace. Real paths are compared, so a symlink can't lead out; files are opened with
  `O_NOFOLLOW` and the real path is checked again on the open handle, and search re-checks each
  folder before listing it and does not follow symlinks.
- **Never read, inside those folders too** (checked on the path as written and on its real
  path): `.env*`, `*.pem/.key/.p12/.pfx/.kdbx/.jks/.keystore/.ppk/.asc/.gpg`, `id_rsa/dsa/ed25519/ecdsa`,
  `.netrc/.npmrc/.pypirc/.pgpass/.git-credentials/.credentials*`, `.ssh/.gnupg/.aws/.docker`,
  names with a `credential(s)`, `password(s)`/`passwd`, `api/access/private/secret key` or
  `token(s)` part (`my-token.txt`, `tokens.md`; not `tokenizer.ts`), `*cookie*`, `secrets/`.
- **Hard links** can't be told apart by any path rule. They need a process on the server to
  make them, and Dan has no shell.
- **Web:** public addresses only, using the browser's rules (`browse-policy.ts`): no
  localhost, private, link-local, tailnet (`*.ts.net`, 100.64/10) or Docker names. Every name
  is resolved once (5 s limit) and refused if any answer is private, IPv6 included (parsed to
  bytes: `::1`, `fc00::/7`, `fe80::/10`, multicast, and IPv4 inside mapped, NAT64, 6to4 and
  Teredo forms). The connection then goes to exactly those checked addresses (Node's http(s)
  with a pinned lookup; the name stays for Host and TLS), so DNS rebinding can't swap in
  127.0.0.1. Every redirect is checked and pinned again (at most 5). GET only; the body is
  streamed and cut at 200,000 characters.
- **Quoted text is fenced:** evidence lines from pages and files go through Lookout's
  injection guard (`lookout/guard.ts`). Instructions aimed at an AI are marked FLAGGED, and the
  report says the quoted lines are information, not instructions.
- **No query strings in messages or the log:** a URL is shown as origin + path, with
  "(query left out)", so a signed link's token isn't stored.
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

`server/relay/test/verify.test.mjs` (16): every check kind, folder and symlink escapes,
secret names on the real path, roots (`/` refused, folders created), private addresses (also
after DNS, after a redirect, IPv6 forms), the pinned connection, the resolver timeout, the
body cap, query stripping, flagged evidence, command/git refused, all vs any, the log, and
registration through a fake ctx. DeepSeek reviewed the first version (10 Dec); its 12
findings are fixed. End to end:
`verify: checks a claim in the library, refuses the server outside it and local addresses,
logs the verdict` in `server/test/fake-pc.mjs`.
