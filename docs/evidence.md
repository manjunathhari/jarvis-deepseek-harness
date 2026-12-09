# PubMed Ai evidence for Dan

Dan can ask **PubMed Ai** clinical evidence questions. PubMed Ai is the user's own researcher
([manjunathhari/pubmedgemini](https://github.com/manjunathhari/pubmedgemini)), running beside
Dan on the VPS. Dan doesn't copy its engine; it asks PubMed Ai and shows the answer.

PubMed Ai searches PubMed and Europe PMC, selects the key trials and meta-analyses, and writes
an answer from the abstracts. Every number must appear in a cited abstract, there is a [PMID]
after each sentence, and each outcome gets a GRADE certainty. It also makes a PDF. It runs on
the user's free Gemini key (Flash-Lite), with no Anthropic API.

Scholar helpers ([scholar.md](scholar.md)) stay for writing and reviewing papers. For "what
does the evidence say" questions, Dan uses PubMed Ai.

## Tools

| tool | what it does |
|---|---|
| `evidence_ask(question)` | Starts a run and returns at once. The relay checks the run every 15 s. When it finishes, Dan gets an `[evidence update]` line in a turn of his own, on the device that asked, as helpers do. It stops watching after 25 minutes. |
| `evidence_status(run_id?)` | State, searches, selected studies and latest step. Without an id, the latest run. |
| `evidence_show(run_id?)` | Opens the answer as Markdown in the artifact panel: the bottom line, outcomes with certainty, clinical practice and references. It returns the link to the run's page in PubMed Ai, which has the PDF, the forest plots and the checks. |

| `evidence_save_pdf(run_id?, target?)` | Fetches the answer's PDF (the full report: studies, outcomes, forest plots) through the same link and saves it in the user's Dan folder as `PubMed Ai/<date> <question>.pdf`, after a yes card on the device ("pc", the default, or "phone"). It uses the folder tools' `save` action (docs/pc-folder.md), so the path guard, the audit log and the pause switch apply. Dan does this after `evidence_show` unless told not to. |

Dan's windows can't show a PDF, so the PDF lands in the Dan folder (open it like any file),
and the link opens the full page in the user's own browser, where they are signed in to PubMed Ai.

## How it connects

```
Dan (relay) ──http://danlink:8100/dan/v1/...  Bearer token, X-Gemini-Key──▶ danlink (nginx)
            network pubmedgemini-danlink (made by Dan's compose)                │ /dan/ only,
                                                                                 ▼ identity headers blanked
                                                                     PubMed Ai app (its internal network)
```

- PubMed Ai's side is "Dan's link" (`src/pubmedgemini/danlink.py`, and the `danlink` service
  in its `compose.yaml`, `dan` profile). See its `infra/README.md`, "Dan's link".
- Dan only joins `pubmedgemini-danlink`, never PubMed Ai's internal network, so it can't reach
  PubMed Ai's database or its signed-in pages.
- Every question is the user's own run. It shows in their PubMed Ai Library, counts toward
  their daily free limit, and passes the same patient-details check: a question with a
  patient's name, id, dates, phone or address is refused before anything is sent anywhere.
- The Gemini key goes with each question in a header. PubMed Ai holds it in memory for that
  run only, and Dan never logs it.

## Settings (jarvis-brain)

| variable | what |
|---|---|
| `JARVIS_EVIDENCE_TOKEN` | The same value as PubMed Ai's `DAN_LINK_TOKEN` (at least 32 characters). Unset: the tools are off. |
| `JARVIS_EVIDENCE_GEMINI_KEY` | The user's free Gemini key (from a Google project with billing off). |
| `JARVIS_EVIDENCE_WEB_URL` | PubMed Ai's web address, for the links to the run page and PDF. |
| `JARVIS_EVIDENCE_URL` | Default `http://danlink:8100`. |
| `JARVIS_EVIDENCE` | `0` turns the tools off. |

## Turning it on

1. Deploy Dan with this compose. It makes the `pubmedgemini-danlink` network.
2. In PubMed Ai's `.env`, add `COMPOSE_PROFILES=dan` and `DAN_LINK_TOKEN=<token>`, then deploy PubMed Ai.
3. Set the three `JARVIS_EVIDENCE_*` values on jarvis-brain and redeploy Dan.

The container log says `jarvis-relay: evidence on` at start.
