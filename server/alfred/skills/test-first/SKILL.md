---
name: test-first
description: Use when building a feature or fixing a bug: write the failing test first, watch it fail for the right reason, then make it pass with the smallest change.
---

# Test first

1. **Find the right test file.** Look at how the nearby code is tested (same folder,
   `test/`, `*.test.mjs`, `#[cfg(test)]`). Follow its style; do not invent a new harness.
2. **Write one failing test** that states the behaviour the plan asks for, in the
   user's terms ("unknown modes fall back to light"), not the implementation's.
   For a bug: the test reproduces it exactly as reported.
3. **Run it and watch it fail.** Read the failure. It must fail because the
   behaviour is missing, not because of a typo, an import or a missing fixture.
   If it fails for the wrong reason, fix the test first.
4. **Make it pass with the smallest change.** No extra features, no refactor yet.
5. **Run the whole suite that covers the area**, not just the new test. Something
   else breaking is information: understand it before you touch it.
6. **Refactor** only with the tests green, then run them again.
7. Repeat for the next behaviour. Commit after each green step with a message that
   says what now works.

When a test is hard to write, that is design feedback: the code may need a seam
(a pure function, an injected clock or runner) more than the test needs cleverness.

Never weaken, skip or delete a test to get green. If a test is wrong, say why in the
receipt and fix the test as its own step.
