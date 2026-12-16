---
name: implement
description: "Implement a spec or ticket, or address review findings on its existing pull request."
---

A prompt or brief naming this skill is its invocation.

Before editing, read `CONTRIBUTING.md`. Resolve the issue's existing PR from
the handoff, branch and issue links, even on an issue-only launch or resume.
For continuation on an existing PR, run the
[continuation gate](../review/references/attempts.md) before changing work or
delegating. Continue on that PR's branch with its recorded findings. When
there is no existing PR, implement the approved contract.

Apply `codebase-design`'s [Ownership check](../codebase-design/OWNERSHIP.md) to the change, including its contract-disagreement route.

Before delegating, read [delegation and session naming](DELEGATION.md).

For questions and stops, use the [stop card](../review/references/attempts.md)
and [Posting](../writing-for-agents/POSTING.md). A factory run returns its result
to the host.

Use /tdd where possible, at pre-agreed seams.

Run typechecking regularly, single test files regularly, and the repository's
required validation on the final commit.

Before opening a PR, read the installed `factory-workflow` rules' Skipped work
section. For skip-labelled work, read configured `labels.skip` from
`.scriptorium/config.json` and supply it when creating each PR, such as with
`gh pr create --label <configured-skip-label>`. Read back its actual labels
before recording a completed Delivery handoff; correct a missing skip label
and verify again under Skipped work.

Before factory delivery, read the installed `factory-workflow` rules' Run kinds
section to determine the configured route. When no
review run is configured, commit and push the work, write the PR body with
`pr`, open a ready pull request (or mark its existing draft ready), and invoke
`babysit` to deliver it under those rules, including any prescribed worker handoff.
Before reporting success, satisfy `CONTRIBUTING.md`'s Worker handoff condition
and report as below. Retain babysit's internal reviews and merge gates.

Otherwise, for new work, commit and push the branch, write the body with `pr`,
and open one **draft** pull request as `CONTRIBUTING.md` directs. For review findings,
commit and push the fixes to the same pull request and leave it a draft;
before replying to findings, read the installed `comments` rules' Review-thread
replies section and answer there as it directs.
Before reporting success on this separate-review route, satisfy `CONTRIBUTING.md`'s
Worker handoff condition, applying the factory rules'
[environment-performed step rule](../../../.repo-standards/rules/factory-workflow.md#run-kinds)
to its passing-checks condition. Report as below, then stop. Leave review, marking
ready, babysitting and merging to the separate `review` agent; do not self-review.

At `self-reported`, which `CONTRIBUTING.md`'s Worker handoff tells from the
trusted required-check declaration, your own run of the check command on the
pushed head is the handoff's check result. After every body edit, run the PR
metadata entry point, `node vendor/repo-canon/validate.mjs <file>` with
`{"kind": "pr-metadata", "repository": "https://github.com/<owner>/<repo>", "pullRequest": <number>}`
and the run's supplied GitHub credential as `POSTERN_TOKEN`, and confirm its
`PR metadata` success. Never wait on or post `Review rerun`; only `review`
posts it.

On both routes, the worker handoff is the PR body's `### Delivery` subsection
that `.repo-standards/rules/comments.md#delivery-records` describes. Write it
when opening the PR and update it after every push and once that head's
handoff results finish; post no delivery-record comment. A body edit reruns
checks that read the body, so confirm the handoff results after the last edit.
Report one lead line naming the PR and its check state, such as
`✅ **Draft PR #N** · checks green on <short SHA>` or
`❌ **Draft PR #N** · Test failed on <short SHA>`, with at most a few lines
after it; the Delivery subsection holds the record. A factory run's result body
is this report.

## Reads

- The `review` skill: the existing-PR continuation gate and stop card. If
  its command is missing, stop continuation and report the missing runtime.
- The `writing-for-agents` skill's `POSTING.md`: ordinary and evidence
  publication. If missing, use the target's installed comment rules.


Paths are relative to the repository root.

- `.repo-standards/rules/planning.md` in the target repository: planning policy
  named by this skill. If absent, use that repository's `CONTRIBUTING.md`;
  if both are absent, report the missing policy and stop the dependent step.

- `CONTRIBUTING.md`: branch, validation and pull request requirements. When
  it is missing, work on a branch dedicated to the change, run the available
  checks, and open a draft pull request with `pr` as above.
- `.repo-standards/rules/comments.md`: the Delivery subsection and how to
  reply to review findings. When it is missing, follow the contribution guide's
  comment requirements; without either source, keep the handoff in the PR
  body's Evidence section and report the fixes there.
- `.repo-standards/rules/factory-workflow.md`: delivery and environment-performed steps.
  When it is missing, use the draft handoff above.
- `.scriptorium/config.json`: the skip label role for skipped work. If missing
  or unreadable on that route, ask the owner before publishing a PR.
- `.github/required-checks.json` at the pinned trusted default-branch commit:
  the required names and check location. When it is missing or unreadable,
  record that in the handoff; delivery refuses until it is corrected.
- `vendor/repo-canon/validate.mjs`: the PR metadata entry point, which Repo
  Canon's adoption installs. When it is missing at `self-reported`, record in
  the handoff that `PR metadata` was not posted.
- The `codebase-design` skill: the check applied above. When missing, report
  the gap through the planning rules' Findings route, or in the handoff
  when neither those rules nor the guide exists; retain the recorded contract.
