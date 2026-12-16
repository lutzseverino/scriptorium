# Later rounds

Read this before launching either axis in round 2 or later, or when the PR
already has a counted non-holding head. Use the same scope when the reviewer
changed accounts and the printed round is 1.

Give both axes the installed review policy's three-check scope. Supply earlier
open findings, the last reviewed head's SHA,
`git diff <last-reviewed-head> <current-head>` for regressions, and realistic
host or adopter input samples for checking acceptance criteria. Use the full
change only as context for those checks. Spec's contract check against its
issue stays within that scope.

File observations outside that scope under planning's Findings exception and
list each as a Filed row. In a factory run, return them for host filing and
identify each returned finding in its Filed row; link an existing issue for a
recurrence.

Before sorting the remaining findings, compare each one's criterion with every
**Open** finding in the latest complete assessment of the preceding reviewed head,
regardless of reviewer account. Sort a match as **contract**
before considering its size; `Criterion: none` never matches. Its grill
question asks what gives way under that criterion, citing the prior review and
criterion. Fixed and Filed rows are history, not active findings: an
intervening holding assessment, even with a retained Fixed row, breaks the
sequence. Sort the rest under step 2.
