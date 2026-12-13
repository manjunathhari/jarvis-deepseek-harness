# Council reports reach the phone and the tray

The two research councils run in the DSH admin chat every Sunday morning, outside Dan's
conversation:

| Council | Folder (outside the repo) | Runs |
|---|---|---|
| DeepSeek Council | `/data/dsh/jarvis-council/reports/` | 09:00 IST |
| Claude Council | `/data/dsh/jarvis-claude-council/reports/` (also `…-two-councils.md`) | 11:00 IST |

Their briefs are saved in those folders and in the document library, and nothing told the user.
`server/relay/src/council-watch.ts` now looks at both folders every 5 minutes. For each new
report (`YYYY-MM-DD.md` or `YYYY-MM-DD-<topic>.md`) it does two things, once:

- It adds a markdown artefact with the report to the current conversation's artefact tray.
- It sends one quiet phone notification (kind `council`): "Claude Council brief is ready", or
  "The two councils compared" for the comparison note. Quiet hours and the usual dedupe apply
  ([notifications.md](notifications.md)).

Rules:

- The very first scan only records what is already there, so old reports never buzz.
- A report counts only after it has gone unchanged for 2 minutes, because the chair may still be
  writing it.
- What has been told is kept in `$DSH_HOME/jarvis-council-watch/seen.json`, so a restart doesn't
  tell it again.
- It only reads. It never writes in a council's folder.

Settings: `JARVIS_COUNCIL_WATCH=0` turns it off. `JARVIS_COUNCIL_DIRS="Name=/path/reports;…"`
replaces the two folders.

The phone shows any notification kind on its quiet "Dan" channel, so there's no new app build.
The gate's `check_notify` allows `council`.
