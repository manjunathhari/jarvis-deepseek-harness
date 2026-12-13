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
- Helpers: a six-rule pack (R1, R3, R4, R5, R8, R9) at the end of their job text. A writer, who
  has no tools, gets only R8 and R9.
- Alfred and Jeeves: not yet. Alfred's prompt is in his image (a separate PR).

`JARVIS_HOWTOWORK=0` (or `off`) leaves the rules out for both Dan and helpers. Turning them on or
off takes a relay restart. The section is separate from the persona, so adding it doesn't start a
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
[eval.md](eval.md)), so they test what Dan does with a result, not with a refusal.

To value a rule, ask Dan for `run_eval` with `without`, for example "run the eval case c33 without
R3". The test turns leave that rule out. The run is kept, marked `without`, compared with the last
full run, and never used as the baseline (not by run_eval, the nightly adversary run, or the
quality week). Run each twice.

The rule from the plan: a rule whose own case doesn't get worse when it is left out is cut, unless
code already covers it (that gets noted). R13 stays regardless.
