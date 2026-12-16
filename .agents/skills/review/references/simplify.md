# Simplify

Read this at review step 3 when the round reader reports `simplify yes` and
there is no contract or larger finding. The installed review policy owns the
trigger and behavior-preservation requirement. This method uses source, Git
and the repository's checks on any provider.

1. **Pin the baseline.** Record the head, base SHA, first reviewed head,
   implementation-round count and added-line figures from `round.mjs`. Run the
   required checks before editing; retain their outcomes and the test inventory.
   A failure follows the existing failed-check route. Done when the passing
   behavior and coverage to preserve are identified.
2. **Simplify the whole change.** Read the merge-base diff and touched source.
   Remove duplication, fold special cases into the existing model, shorten
   indirection and delete code made unnecessary by earlier fixes. Preserve the
   contract, observable behavior and every acceptance criterion's test coverage.
   Keep scope inside this PR. If no useful simplification exists, record the
   inspected opportunities and why each would change behavior; retain the head
   rather than manufacture a commit. Done when each edit has a behavioral
   equivalence argument, or the no-change assessment is recorded.
3. **Verify and publish.** Run every previously passing test and the required
   checks again. Justify any removed test in the review and identify the
   retained coverage for its acceptance criterion. Inspect the complete diff,
   commit and push actual changes, then rerun `round.mjs`. Record additions
   before and after against the same pinned base and tests before and after.
   Do not delete tests to reach a line target. Done when checks pass on the
   published head, or the existing failure route has stopped delivery.
4. **Review the result.** Return to review step 2 on the simplified head with
   both independent axes. Carry the original findings and simplify evidence
   forward; post the holding review only for that final head. This pass does
   not replenish implementation attempts or override a nonconvergence stop.
   Do not repeat it on the simplified head solely because the trigger still
   holds; any later new head needs its own assessment.
