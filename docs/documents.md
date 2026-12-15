# Dan's document library

Dan can find things in the user's files instead of asking them to describe them:
"find the electricity bill from March", "what does the offer letter say about notice?".

Dan wrote this for himself on 8 Dec as a separate DSH plugin (`jarvis-documents`), which the
entrypoint drops on every restart. It now lives in the relay (`server/relay/src/documents.ts`),
with the same folder and index format, so everything he already indexed and saved is kept.

## Tools

| Tool | What it does |
| --- | --- |
| `documents_scan` | Index a folder (the whole library by default). Only new and changed files are read again. |
| `documents_find` | Search names and text by words, kind (pdf, office, text, image) or file date. |
| `documents_open` | The text of one document (default 4,000 characters, at most 20,000), or the picture for an image. |
| `documents_save` | Keep notes or a report as markdown in the library, in `Research/` unless asked otherwise. Never overwrites: a second save in the same second gets `-2`. |

## What it reads

- PDF: the text in its content streams (a scan has none; Dan says so).
- Word, PowerPoint, Excel: read straight from the Office XML, no programs needed.
- Text: txt, md, csv, json, html, log, yaml, srt and similar.
- Images: indexed by name and date; Dan looks at one when he opens it.

## Where it may look

Only inside the library (`$DSH_HOME/jarvis-documents/library`, or `JARVIS_DOCUMENTS_DIR`), Dan's
workspace (`JARVIS_WORKSPACE`), the nightly dream reports (`$DSH_HOME/dream/reports`, or
`JARVIS_DREAM_DIR`/reports: that folder only, not the dream state or the copies of emptied memories
beside it), and any folders listed in `JARVIS_DOCUMENTS_ROOTS` (colon separated). The library writes
only inside its own folder, so the workspace, the reports and these roots are read-only to it.
Never the rest of the server, where keys and passwords live. Real paths are checked, so a link cannot
lead out, and links inside a folder are not followed. An entry indexed before this limit existed, from
another folder, never shows in a search (not even its excerpt), cannot be opened, and is dropped from
the index (with its extracted text) at the next scan. `documents_save` writes one plain folder inside the library (`..` and paths
are stripped). Nothing it scans is changed.

Limits: files over 25 MB are skipped, a scan looks at 20,000 files at most, a PDF stream or Office part
inflates to 16 MB at most (a zip bomb stops there), and one scan runs at a time.

## Data

`library/index.json` (one record per document: path, name, kind, size, dates, a 600-character excerpt),
`library/text/<id>.txt` (extracted text, up to 400,000 characters), and what Dan saved in
`library/<Folder>/`. All under `/data`, so it survives a redeploy. `JARVIS_DOCUMENTS=0` turns the tools off.
