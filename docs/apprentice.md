# apprentice: a worked procedure becomes a skill

Part of the [Quality loop](quality-loop.md).

Status: **built** — `server/relay/src/apprentice.ts`, 11 unit tests, relay wiring (patch 0002
in the handover). This document is the spec it was built from, plus what the probe proved.

## 1. Why

Dan's only procedural memory is the skill catalog. `adversary` grows the eval set from
failures; apprentice is the other half of the learning loop: a task that took three attempts
and ended well should not be rediscovered next week. The user skill root on this server is
empty today — every procedure Dan works out is forgotten when the conversation ends.

## 2. The mechanism, proved

DSH's filesystem skill provider scans `<dshHome>/skills` (user root, rank 400) and **watches**
it; a skill is a directory bundle `<name>/SKILL.md` with YAML frontmatter (`name`,
`description`, optional `whenToUse`, …).

On 10 Dec 2026, on this server, I wrote a probe there:

```
/data/dsh/skills/apprentice-probe/SKILL.md
---
name: apprentice-probe
description: Temporary probe skill ...
---
# Probe
...
```

`skill("apprentice-probe")` loaded it, and the session catalog was replaced in place with the
new entry — no restart, no provider change, no image change. The probe was removed afterwards.

So capture is a file write into a watched root, and the skill is available at the next step.
That is the whole mechanism apprentice uses.

## 3. What it is, and is not

- **It is** the capture path: Dan drafts the procedure from the conversation he just had, the
  code checks its shape, and one orb card asks before it is written.
- **It is not** an automatic capturer. The activity log has no turn↔tool correlation, so
  "this turn was a multi-step success" cannot be detected reliably today (see §8). A skill is
  written when the user or Dan decides one is worth keeping.
- No model call inside the plugin (Dan is the model), no overwrite, no delete, no versioning.

## 4. Where it sits

| Piece | Where |
|---|---|
| module | `server/relay/src/apprentice.ts` |
| tests | `server/relay/test/apprentice.test.mjs` — 11 unit tests |
| wiring | `server/relay/src/index.ts`, after adversary; `JARVIS_APPRENTICE=0` off |
| writes | `$DSH_HOME/skills/<name>/SKILL.md` (0600; the provider watches the root) |
| env | `JARVIS_SKILLS_DIR` (default `$DSH_HOME/skills`), `JARVIS_APPRENTICE=0` |
| prompt | `APPRENTICE_RULES`, section `deployment:apprentice` (order +8.5) |

No Dockerfile, entrypoint or profile change: the provider is already mounted and watching.

Prompt section:

> When a task took several attempts and ended well, or the user says "learn this" or "save
> that as a skill", offer to write the procedure as a skill with `apprentice_learn`: the
> steps, how to verify it, and the gotcha that bit you. It is written only after the user
> approves on the orb, and a new skill never overwrites an old one. Keep a skill short and
> concrete; `apprentice_skills` lists the ones you already have, so you do not save a copy.

## 5. Tool surface

### `apprentice_learn`

> Save a worked procedure as a skill the provider will offer from the next step on.

| Param | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | 1–40 lower-case letters, digits, dashes; becomes the directory and catalog key |
| `description` | string | yes | one line, ≤ 200 chars |
| `whenToUse` | string | no | ≤ 200 chars |
| `body` | string | yes | Markdown, ≤ 20,000 chars |

Flow: check the draft → refuse a copy (same name, or a description ≥ 0.8 word-overlap with an
existing skill) → one card → write on a person's yes → reply with the path and "it is in your
skill catalog now".

The description teaches the shape: title, **Use when**, **Preconditions**, **Steps** (tool
names and arguments worth reusing), **Verify** (how to check it worked), **Gotchas** (what bit
you last time).

### `apprentice_skills`

> The skills captured so far, newest first; `query` filters on name/description/whenToUse.

Use it before saving, so a copy is not written, and when the user asks what Dan has learned.

## 6. Approval

The relay's one-card seam (`ctx.approval.request`), and the same stricter rule as adversary:
the write happens only when the outcome is `allowed-once` **and** the call's card was answered
by a person (`cardOutcomes` → `allowed`). A rule-allowed card with no device, an auto-denial,
an expired card and an unknown outcome all write nothing. The card is ≤ 240 characters; the
body is on the user's screen (Dan shows it with `open_window`) before the card appears.

## 7. Format, checks, storage

- Frontmatter uses JSON-quoted scalars, which are valid YAML: a description with `:` or `"`
  cannot break the file, and a `---` inside the body cannot close the frontmatter early.
- A secret-shaped draft is **refused**, not redacted (`sk-…`, `ghp_…`, `AKIA…`, a private-key
  block, `token=`/`password:`/`secret:` assignments, or a redaction token such as `[key]`); a
  procedure with a hole in it would be worse than none.
- Dedupe: same name (case-insensitive) or description overlap ≥ 0.8 → refused before the card.
- Write: `<skills>/<name>/` created 0700, `SKILL.md` written atomically through a temp file +
  hard link, 0600, and an existing skill is never overwritten (a second write returns
  "already exists").

## 8. Limits (v1)

- **No automatic capture.** It would need a turn id on activity events, which the log does not
  have; guessing from timing would produce bad skills. The prompt asks Dan to offer a capture
  after a multi-attempt task; that is the trigger.
- **No usage tracking.** The `skill` tool does not report which skill was loaded to the relay,
  so apprentice cannot say "this skill helped" yet. The eval and the user are the judges.
- **No update or versioning.** A changed procedure gets a new name; the old skill stays until
  someone removes it (a file action, not a tool).
- **No delete.** Deliberately: a skill is user data; removing one is a deliberate file edit.
- English names; the body may be any language.

## 9. Tests

`server/relay/test/apprentice.test.mjs` — 11 tests, no model, no network:

| # | Test |
|---|---|
| 1 | a good draft passes and is trimmed |
| 2 | names, descriptions and bodies are checked (regex, lengths) |
| 3 | a secret-shaped draft is refused, with the reason |
| 4 | frontmatter round-trips through quotes, colons and a `---` in the body |
| 5 | writeSkill writes 0600, never overwrites, leaves no temp file |
| 6 | listSkills reads bundles and flat files; a missing root is empty |
| 7 | findCopy catches the same name and the same description |
| 8 | denied card / no person / person yes: only the last writes |
| 9 | a copy is refused before a card is shown |
| 10 | apprentice_skills lists and filters |
| 11 | only Dan; no agent session → the tool refuses |

## 10. Next (v2, in order of value)

1. **Turn correlation** in the activity log (a turn id on tool events), then "this turn took
   three attempts" becomes detectable and the capture can be *proposed*, not just offered.
2. **Usage log**: record which skill was loaded (the skill tool's argument) so a skill's use
   can be counted and a stale one noticed.
3. **Versioning**: replace a skill with approval when its procedure changes, keeping the old
   version under `.history/`.
4. **Lint**: check that the tools a skill's Steps name still exist, and flag skills whose
   steps refer to removed tools or old paths.
5. **A weekly** "what did you learn?" line in the scorecard, once there are enough skills.

## 11. After the review (Claude, 10 Dec 2026)

Three must-fix findings, fixed in the build thread's commit on top of Dan's two patches:

1. **Dan has no `skill` tool.** DSH's web profile switches the generic `skill` and `bash`
   tools off for Dan's orb session (see docs/archify.md and docs/scholar.md); the probe ran in
   the admin chat, which has them. So a saved skill was in the *admin chat's* catalog, not
   Dan's, and the reply "load it with the skill tool" sent Dan to a tool he does not have.
   Fix: `apprentice_skills` with `name` returns that skill's whole text for Dan to follow, and
   the `deployment:apprentice` prompt section names the saved skills (newest 20, name and
   description) at the start of each conversation. The file still lands in the watched root,
   so the admin chat sees it too.
2. **The person approved text they never saw.** The card said "It is on your screen", but
   nothing put it there, and a skill is a standing instruction to Dan. Fix: the tool opens the
   whole draft as a markdown artifact before the card; if no screen takes it, no card is shown
   and nothing is written.
3. **A kept card's yes was not tied to the draft.** With parked cards (PR 112) a later yes re-runs
   the tool pre-approved; with no binding, a re-run with a *changed* body would be pre-approved
   too. Fix: the card is bound to a hash of the rendered draft (`draftBinding`), same seam as
   adversary's `bindCard`.

Also: a name that an installed skill already has (`archify`, the five scholar playbooks) is
refused so a user skill cannot shadow it; `writeSkill` never writes into an existing folder or
through a link (the bundle folder is made non-recursively); `listSkills`/`readSkill` do not
follow links out of the root. Tests: 17 unit (6 new), and an e2e check (shown, no, yes, list,
read back).

### Second review (Manj, 10 Dec 2026) — all six fixed

1. Name grammar = the provider's (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, at most 40): `tile-`, `a--b`, `-x`
   are refused, and `listSkills` skips any file whose name the provider would drop.
2. Secret check: adds Stripe `sk_/rk_live|test_`, Slack `xox?-`, Google `AIza`, JWT `eyJ…`,
   `Bearer …`, `scheme://user:pass@`, `github_pat_`, `ASIA`, and any `…token/password/secret/key…`
   name with a credential-looking value (6+ chars, no space, not one plain lower-case word, not
   `$VAR`/`<placeholder>`). "password: ask the user" and "secret: the user's birthday" pass.
3. Reserved names: `INSTALLED_SKILLS` (archify, dsh-doc, office, office-docx, office-pptx,
   office-xlsx, diagnose-windows-sandbox-acl; sources in the comment) plus the scholar playbooks.
4. Both lists are bounded: names by the grammar, description/whenToUse collapsed to one line and
   cut at 200, the tool list at 50 entries.
5. e2e: a parked card's later yes saves the same draft with no second card; a re-run with a
   changed body gets a new card and nothing is written before it.
6. Module-written files end with `APPROVED_MARK`; `apprentice_skills({name})` wraps the text in
   `<skill_instructions name source="approved|hand-written">` (a closing tag inside is defused) and
   tells Dan when a skill was not approved on the orb.

### Second pass (Manj, 10 Dec 2026): no must-fix; low should-fixes done

- Reading uses the provider's grammar with no 40 cap (writing keeps 40), so a long hand-written
  name is visible to Dan as it is in the admin chat.
- `readSkill` gives Dan the procedure only: frontmatter and the approval mark are stripped (the
  `source` attribute and note carry provenance).
- `Basic …` joins the `Bearer …` rule.
- A refused or unanswered card says the draft on screen is discarded.
- Kept as is: INSTALLED_SKILLS stays a reviewed list with its sources and a test; the e2e's
  "no second card" check runs after the re-run turn has ended (a card would block that turn, so
  the window is only a margin); card-voice's rerunText wording is shared with every tool and
  errs on the safe side.
