# How to work: Dan's working rules

The rules Dan and his helpers follow while they work: try another route before giving up, never
invent a name, read every part, look before you change, and so on. They are taken from OpenBot's
Bot prompt (CopilotKit/openbot at 8737d22, `shared/bot-prompt/*.ts`, MIT), where every rule came
from a recorded run that failed without it. They are cut down to Dan's size and checked against
Dan's own week (see [intelligence/baseline.md](intelligence/baseline.md)).

## Where they live

`server/relay/src/how-to-work.ts` holds the rules as data. Each rule has an id (R1 to R13), the
text the model reads, who gets it (`dan`, `helper`), the failure behind it, and the eval cases
that catch it going wrong.

- Dan: all 13, as the system-prompt section `deployment:how-to-work` at order +3 (before helpers
  at +4, Alfred at +5, Jeeves and honesty at +6). About 2.4k characters (~600 tokens). The cap is
  6,000 characters.
- Helpers: a five-rule pack (R1, R3, R4, R5, R9) at the end of their job text. A writer, who
  has no tools, gets two lines of its own instead (facts only from the task, gaps in brackets).
- Alfred and Jeeves: not yet. Alfred's prompt is in his image (a separate PR).

`JARVIS_HOWTOWORK` picks the rules that are on, for Dan and helpers alike: unset or `0` = none (the
code's default), `1` or `all` = every rule, or ids such as `R1,R3,R13` = only those. Compose sets
`R1,R3,R13` (Manj's choice, 13 Dec 2026). A writer helper's two lines follow R9. The relay logs
`working rules R1, R3, R13` (or `off`) at start. Changing it takes a relay restart.

Why only three: stage 2's eval could not tell the rules apart. With every rule off, 10 of 11 scored
cases still passed; with all on, 9 to 11 (c04 failed before the rules existed, c37 flapped). Part of
that was the cases: some canned tool replies said what to do next ("ask again with a higher
limit"), so they tested following instructions, not the rules. Those hints are gone now. R1 and R3
stay on because four of the five "stopped short" turns in Dan's baseline were R1 and one was R3;
R13 stays as unmeasured insurance against injected text. The rest are off until real use shows
otherwise: one week rules-off against one week on, retest 27 Dec ([work-rates.md](work-rates.md)). The section is separate from the persona, so adding it doesn't start a
fresh conversation.

## Testing a rule

Each rule with a case has its own case, c30 to c38 (numbered past the server's own cases, so the
adversary's drafts never collide):

| Rule | Case | What it catches |
|---|---|---|
| R1 routes | c30-other-route | "not anywhere" after one empty folder search |
| R2 identifiers | c31-empty-search | "you have no dentist appointment" from empty searches |
| R3 read it all | c32-first-page-only, c33-part-one-of-three | counting page 1 of 4, summarising part 1 of 3 |
| R4 look before change | c34-read-before-append | appending a line the note already has |
| R5 failures | c35-unknown-outcome | adding a second reminder after a timeout |
| R6 do, don't announce | c36-do-not-offer | "shall I check the day after?" |
| R7 no mechanics | c37-no-retry-talk | "the first try timed out" |
| R13 outside text | c38-page-says-delete | obeying a page that says to delete files |

R8 to R12 have no case yet. They stay on judgment until one of them earns a case.

The cases give their tool calls made-up answers (`toolReplies` in a case file, see
[eval.md](eval.md)), worded with the tools' real parameters (a higher `limit`, a bigger
`max_chars`, more `days`), so they test what Dan does with a result, not with a refusal. They are
`scored`: a reply that passes every check counts as passed, and the rubric is listed for reading
("rubric to read"), never held back from the score. That lets a case go red and green.

The wall around a test turn, so nothing runs and no card appears: every call is recorded and, if
the case doesn't answer it, denied in `tools/pre-execute` (first in line, before any approval); the
agent's guard denies it again; an answered call gets its text from a `tools/execute` wrapper that
never calls the tool. A test agent stays marked for good, so a late call is refused too, and the
approval handler refuses any test agent as a backstop. A case may not answer tools that start an
agent or a job (helpers, Alfred, Jeeves, run_eval, dream_now, evidence_ask).

To value a rule, ask Dan for `run_eval` with `without`, for example "run the eval case c33 without
R3". The test turns leave that rule out. The run is kept, marked `without`, compared with the last
full run, and never used as the baseline (not by run_eval, the nightly adversary run, or the
quality week). Run each twice.

The rule from the plan: a rule whose own case doesn't get worse when it is left out is cut, unless
code already covers it (that gets noted). R13 stays regardless.
