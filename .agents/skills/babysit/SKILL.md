---
name: babysit
description: Take a draft or ready pull request through review, fixes, checks and merge or its required handoff.
---

From the repository root use Node.js 24 or 26, Git 2.38+ and authenticated
GitHub CLI. Use the complete release or adoption. On startup failure report
the error, untouched PR and head, repair the runtime and retry. Never bypass it.

Check who merges. A worker someone launched on a ticket with the
`labels.skip` label records its handoff in Delivery and stops, and whoever
launched it runs this skill to the merge. Resume from that record, retaining
open findings and independent question stops. For authorized stopped-run
continuation use [branch recovery](BRANCH-UPDATE.md). Use `comment` for
anything you post that no command posts or prints for you.

## Continuation and stops

Fetch base, head and reviewed commits. Run
`node <this skill's directory>/round.mjs <PR>` with `--issue <n>` for each
non-closing issue and `--repo <owner/name>` if needed.

Before continuing or delegating implementation on an existing PR, add
`--continue`. Only exit 0 permits continuation on the reported head.
Exit 4 ends implementation. Exit 1 stops on error. Keep the draft and publish
the printed card through the issue handoff or question route (PR without an
issue). For other stops use `--stop "<reason>"`. If unavailable give the
reason, known PR and head, mark missing facts unavailable and recommend a
simplify pass. Follow Credentials for refusals.

## Round

For a draft needing review, run as an agent who wrote none of the
implementation. On ready PRs apply the same procedure when internal review
is required. Run `round.mjs` and follow its next steps. Reuse a holding
review without reposting. Retain unsettled stops. For an existing draft
without a review requirement, mark ready under the authorized delivery route.

1. Read the selected contract, issue and discussion (PR body without an
   issue), Delivery, earlier reviews and accepted decisions. Check out the
   reported head separately. Get one independent `review` of the merge-base
   diff against those inputs. After hand-back give it only the printed scope.
2. Decide what to act on. Meet written requirements or ask the owner, and
   record what you decline and why. File out-of-scope findings under Findings
   in `CONTRIBUTING.md`. If any contract or larger finding
   remains, carry all open findings unchanged. Otherwise fix small ones and
   follow any simplify instruction once. Validate, commit and push actual changes,
   rerun the command and verify the final head.
3. Before holding at `self-reported`, [rerun checks](RERUN.md). Treat failure
   as a larger finding. Post the final outcomes per the printed command and
   follow its hand-back, stop or ready route. Exit 2 needs a complete record
   or holding result for readiness. On exit 3 reread the round. Stop on exit 1.

## Deliver

For authorized hand delivery with a current holding review use
[land](COMMANDS.md#land) after its caller preflight. For an adoption pull
request, whose handoff is a comment, or any other delivery, run the
following commands from this skill's directory by path, following their
linked exit actions.

1. On each new or resumed head run [request](COMMANDS.md#request)
   `node <dir>/request.mjs <PR>`, adding `--fixes-review` when the push fixes a
   finding you couldn't decline, and not for declines, failing checks, tests,
   documentation or wording. At `self-reported` rerun on every new head including branch
   updates, and refresh PR metadata after title or body edits.
2. Run [wait](COMMANDS.md#wait) `node <dir>/wait.mjs <PR>` to exit, in the
   foreground if necessary, with 600000 ms command timeouts where supported.
   Verify failing checks (including reruns) and findings against source even
   after a policy skip. Fix failures, answer threads with fixes or reasons
   for declining, and resolve configured-reviewer threads. Complete
   required internal evidence through Round. Repeat after pushes or requests.
3. Before each merge recheck ownership, `round.mjs` on reviewed PRs, and
   current-head approval against the contract, Delivery and PR comments.
   For a changed head follow [branch recovery](BRANCH-UPDATE.md) or return to
   Round.
   - **A live `gate:` label** on the PR or a closing issue holds the merge.
     Leave the PR ready and open, name every gate and where it is in one
     comment, and add no stop label. Resume the same PR once all are gone.
   - **An owner review** asked for in the contract or Delivery needs the
     owner's explicit approval of this exact head. Checks, other reviews and
     a cleared gate never replace it, and every push needs it again. Record
     its source and full SHA on the PR. If it's missing and no gate holds the
     PR, ask through `comment` with `state:owner`.
4. Run [merge](COMMANDS.md#merge) `node <dir>/merge.mjs <PR> <SHA>` with
   wait's latest full head. Append `--hand` outside factory runs. If the
   configured reviewer didn't review that head, comment on the PR that it
   didn't and why.
