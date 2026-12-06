---
name: self-review
description: Use before writing the receipt: review your whole change against the approved plan as a strict reviewer would, then fix what you find.
---

# Reviewing your own change

Review the change as if someone else wrote it and you will be blamed for its bugs.

1. **Get the whole diff**: `git diff <base>...HEAD` (the base is where the job
   started: `git merge-base HEAD main` or the first commit before your branch), plus
   `git status` for anything not committed.
2. **Against the plan**: every plan step is done or explained. There is nothing
   the plan did not ask for (move unrelated cleanups out or call them out). The tests
   the plan named were run and pass.
3. **Correctness**: edge cases (empty, missing, huge, unicode, concurrent, a restart
   in the middle), error paths (what the user sees), off-by-one, time zones, units.
4. **Safety**: no secrets, tokens or personal data in code, logs or tests; inputs from
   outside are validated; nothing widens what Dan, Alfred or the gate may do without
   the plan saying so.
5. **Tests**: they would fail without the change, they test behaviour rather than
   implementation details, and they do not depend on the network, the clock or
   ordering unless controlled.
6. **Readability**: names say what things are, comments say why, the change follows
   the file's existing style, and dead code and debug prints are gone.
7. **Docs**: user-facing behaviour or settings changed means `docs/` changed too.

For anything more than a small change, hand the same checklist to a reviewer helper
with the diff and the plan, and check its findings yourself. Fix what matters, run
the tests again, and record in the receipt's Review section what was found and fixed.
