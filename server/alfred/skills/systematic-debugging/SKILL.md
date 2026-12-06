---
name: systematic-debugging
description: Use when a test, build, check or run fails unexpectedly: find the root cause from evidence before changing code.
---

# Systematic debugging

Do not change code until you can say what is wrong and why.

1. **Read the whole error.** The first error, the stack, the file and line. For a
   GitHub check, read its annotations and the end of the job log (github_read
   `check-runs/<id>/annotations`, `actions/jobs/<id>/logs`).
2. **Reproduce it locally**, with the exact command. If it only fails on GitHub,
   compare: Node or Rust version, environment variables, ports, timing, network.
3. **Narrow it down.** What changed since it last passed (`git diff`, `git log`)?
   Make the smallest case that still fails. Bisect if needed (`git bisect`).
4. **Form one hypothesis** and test it with one change or one extra log line.
   Write down what you expect to see before you run it.
5. **Confirm the root cause**: you can explain every symptom, and the fix follows
   from the explanation. A fix that "seems to work" without an explanation is a
   guess.
6. **Fix the cause, not the symptom.** No retries, sleeps, wider timeouts or
   swallowed errors unless the cause really is timing, and then say so.
7. **Add a test** that fails without the fix, then run the full suite.

If three fixes in a row did not work, stop and question the hypothesis. The problem is
probably somewhere else, and it may be time to ask_dan.

Keep notes as you go. A gotcha a later job should know goes to remember_work, and a
lasting one goes to docs/alfred-notes.md.
