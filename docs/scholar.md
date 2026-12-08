# Scholar helpers: academic research playbooks

Dan can hand academic work to a background helper with the role `scholar`
(`spawn_helper` role `scholar`): a literature review or deep research with checked
citations, writing or revising a paper, a mock peer review, or systematic-review
screening. It runs like any other helper ([helpers.md](helpers.md)): in the
background, one task, report back to Dan, with a 🎓 badge under the orb.

## Where the playbooks come from

[TY-Cheng/dsh-academic-research-skills](https://github.com/TY-Cheng/dsh-academic-research-skills),
a DSH port of Academic Research Skills (upstream Imbad0202/academic-research-skills).
**Licence: CC BY-NC 4.0**, so personal, non-commercial use only, with credit.

- Pinned in the image at commit `5f5e5b71f43e995237b3d751960148f66407eb42`
  (v0.4.8, ARS v3.24.5): `server/Dockerfile` stage `ars` fetches exactly that
  commit (git checks the content against the id) and keeps only the Markdown and
  JSON playbooks (`skills/`, `shared/`, `agents/`, `MODE_REGISTRY.md`, licence and
  notice), about 6 MB, at `/opt/jarvis/ars`. None of its Python or JS is kept.
- It is **not** loaded as a DSH plugin. Dan's orb session has no DSH skill tool
  (the web profile disables it; see the Archify notes), helpers only ever see their
  role's tools, and the bundle would add five global tools to Dan's own list, one
  of which runs Python on the workspace. The relay reads the files instead.
- Reviewed 8 Dec 2026: no install scripts, no telemetry; its startup file only
  registers skills and calls OpenAlex/Crossref. Its `ars_update_check.sh` only runs
  under Claude Code and is not in the image. A new commit means a new review and a
  new `ARS_COMMIT`.

## The scholar's tools

| tool | what it does |
|---|---|
| `scholar_guide` | No skill: lists the five playbooks. With `skill`: that SKILL.md, in parts of 24,000 characters (2 or 3 parts each), with a note first on how to work here. With `file`: a reference file the playbook names (its own `references/`, `agents/`, another playbook's file, or `shared/...`). Text files only, inside `/opt/jarvis/ars` only (links out refused). |
| `scholar_search` | OpenAlex works search: title, year, authors, venue, citations, DOI, abstract (fenced if it tries to instruct), open-access link, retractions. Up to 15, optional year range. Cached 6 h. |
| `scholar_lookup` | One DOI on OpenAlex (default) or Crossref. A missing DOI is reported as unverified. Each checked DOI becomes a source in the helper's result. |
| `lookout_search`, `lookout_read` | The usual Lookout web search and page reader. |

All requests go through Lookout's guarded HTTP client (no private addresses, an
honest User-Agent, no keys). Only `api.openalex.org` and `api.crossref.org` are
asked by the scholar tools.

Playbooks: `deep-research`, `academic-paper`, `academic-paper-reviewer`,
`academic-pipeline`, `sr-screener`. Not included: the 16 `/ars-*` slash commands,
the native `ars-team` / `ars-pipeline-team` skills and the ARS Team preset (they
need DSH sub-agents, and helpers cannot start helpers), and the Python checkers.

## Working with DeepSeek

The playbooks were written for Claude Code; the porter's own e2e ran them on DSH
0.2.2-rc.5 with `deepseek-flash`, roles inline in one session. The note put before
every playbook tells the helper what to do where the text assumes Claude Code:
no scripts (check citations with `scholar_lookup` instead, or say the step was
skipped), no sub-agents (play each reviewer role in turn), no questions to the
user (choose, and say what was chosen), no files (the report is the result).

## Limits

| variable | default |
|---|---|
| `JARVIS_SCHOLAR` | 1 (0: no scholar role; `spawn_helper` says so) |
| `JARVIS_ARS_DIR` | `/opt/jarvis/ars` |
| `JARVIS_SCHOLAR_TIMEOUT_S` | 900 (a `timeout_s` up to 1800 is allowed) |
| `JARVIS_SCHOLAR_TOKEN_BUDGET` | 1,500,000 tokens (each model call carries the playbook part it read) |

The container log says `scholar playbooks: ARS commit 5f5e5b7, 5 playbooks` at start
(the relay's own `jarvis-relay: scholar on` line is not in the container log).
