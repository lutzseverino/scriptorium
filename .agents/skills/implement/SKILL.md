---
name: implement
description: "Implement a spec or ticket, or address review findings on its existing pull request."
---

Read `CONTRIBUTING.md`. Without network, start from the commit, contract and
findings you were given. Otherwise find the issue's existing pull request from
the handoff, branch and issue links, even on a resume. When there is one, run
`babysit`'s continuation gate before changing or delegating anything, then
continue on its branch with its recorded findings.

Apply the [Ownership check](../codebase-design/OWNERSHIP.md) to the change,
including its route for a contract you disagree with. Use `tdd` where
possible, at pre-agreed seams. Typecheck and run single test files as you
go, and the required validation on the final commit.

For questions and stops use `comment`, with `babysit`'s stop card once a pull
request exists. A factory run returns its result to the host.

## Open the pull request

If you have no network or your brief ends at a commit, commit and return the
branch, checks and evidence. Whoever launched you publishes.

Otherwise commit, push and write the body with `pr`. Open one draft, or push
review fixes to the existing one and answer each thread with the fix or the
reason for declining. Stop after the handoff. A separate `babysit` agent
reviews and merges. The one exception is a factory whose
`.scriptorium/config.json` turns on no `review` run. There, open a ready pull
request and deliver it with `babysit` yourself.

When the issue carries that file's `labels.skip` label, create the pull
request with the same label and read it back. Hand it over unmerged. The
orchestrator delivers it.

## Hand off

Meet `CONTRIBUTING.md`'s Worker handoff before reporting success, leaving any
step the environment performs to it. Keep the body's `### Delivery` record
from `pr` current after every push. A body edit reruns the checks that read
it, so confirm the results after the last edit.

At `self-reported` your own run of the check command on the pushed head is
the result. After every body edit run `node vendor/repo-canon/validate.mjs <file>`
with `{"kind": "pr-metadata", "repository": "https://github.com/<owner>/<repo>", "pullRequest": <number>}`
and the supplied GitHub credential as `POSTERN_TOKEN`, and confirm `PR metadata`
succeeded. Record a missing validator in the handoff.

Report one lead line with the pull request and its check state, such as
`✅ **Draft PR #N** · checks green on <short SHA>` or
`❌ **Draft PR #N** · Test failed on <short SHA>`, and at most a few lines
after it. That report is a factory run's result body.
