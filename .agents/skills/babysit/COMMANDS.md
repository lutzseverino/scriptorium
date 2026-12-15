# Command outcomes

Read the relevant table when request, wait or merge exits.
All commands run from the repository root.
For a startup failure, follow the stop in [SKILL.md](SKILL.md).

## Land

```sh
node <this skill's directory>/land.mjs <number> <reviewed SHA> <holding-review URL> \
  --validate '<required local command>' --max-duration <seconds> \
  --owner-approval none
```

Use the destination as `origin`, the full reviewed SHA, and its GitHub
holding-review permalink. Supply trusted validation and its temporary-worktree
setup. The duration bounds Git, validation, API calls, and waits.

`--owner-approval none|<review link>` is required with no default. Under both
forms, read the selected contract, Delivery handoff, and discussion. Resolve
open owner questions, verify or post applicable designation and approval
records, and stop before invoking if any of that evidence is uncertain.
`none` asserts no designation and no open owner question. Otherwise link this
PR's native `APPROVED` review of the full live head by the owning user, who
must differ from the merging account. Land rechecks for dismissal and later
changes requested by that owner. Both forms recheck linked issue decision
states, gates, and holds before squash. Gates and holds take precedence.

Org-owned, comment-style, and self-account approvals return `owner`. Use the
existing babysit procedure. Land cannot detect another session holding the
owner's token. A replacement push with a supplied
review link returns `owner` with the full new SHA for renewed approval before
any Delivery edit or merge.

Land supports same-repository GitHub Actions PRs with Delivery. Keep the
repository check command in Required checks. Each verified unchanged update
records local validation. The trusted default-branch workflow
must identify and attest to the body edit. GitHub allows concurrent edits
between the final read and write and between the verified read and squash.
Land names an identifiable overwritten revision and returns `owner` for
intervening or unverifiable history. The caller handles recovery. Squash uses
the verified body verbatim.

Stdout is one `<outcome> <owner/repo>#<pr> <head12> <detail> <evidence-url>`
line. Unusable PR and SHA inputs appear as `unknown/unknown#0` and `000000000000`.

| Exit | Outcome         | Next action                                               |
| ---- | --------------- | --------------------------------------------------------- |
| `0`  | `merged`        | Use the confirmed squash commit as delivery evidence.     |
| `1`  | `error`         | Correct the invocation, check location, or platform error. |
| `2`  | `review-needed` | Establish current review or settle findings and threads.   |
| `3`  | `owner`         | Hand off the named decision, conflict, or refusal.         |
| `4`  | `held`          | Resume after the live gate or hold clears.                |
| `5`  | `failed`        | Fix the failing local validation or checks.               |
| `6`  | `timeout`       | Check the last completed step and any uncertain write.    |

Unchanged patch proof carries completed review only, for up to three updates
per attempt. Resume with a holding review for the live head. The caller
handles conflicts, ambiguous history, and concurrent destination advances
during publication.

## Request

`node <this skill's directory>/request.mjs <number>`; for a verified unchanged
update, add `--updated-from` from [branch-update recovery](BRANCH-UPDATE.md).

| Exit | Action |
| --- | --- |
| `0` | Continue to wait; this does not mean a review occurred. |
| `8` | Replace the listed own-head body links with commit-SHA links; rerun request before waiting. |
| `7` | Use wait's owner-handoff action below. |
| `1` | Use wait's error action below. |

## Wait

`node <this skill's directory>/wait.mjs <number>`; for a verified unchanged
update, use `--updated-from` from recovery.

| Exit | Outcome and action |
| --- | --- |
| `0` | Checks passed; reviewer reviewed or none configured. Continue with findings. |
| `2` | Listed checks failed. Continue with findings. |
| `3`, `4` | Checks passed; reviewer did not review this head (`3`: unavailable; `4`: reason in output). Continue with findings; apply the rules for merging without review and record its absence under `.repo-standards/rules/comments.md#delivery-records`. |
| `5` | Still waiting; rerun wait. |
| `6` | Checks passed and app-author policy skipped external review. Continue with findings. Complete both internal reviews and post the filled full-head template under `.repo-standards/rules/comments.md#reviews`. |
| `7` | Invalid trusted configuration. Leave the PR open and stop. Under `.repo-standards/rules/comments.md#owner-questions`, name the repository, revision, declaration, diagnostic and correction. Resume under the installed Trusted review configuration and continuation rules once corrected. |
| `1` | For permission refusal, follow `CONTRIBUTING.md`'s Credentials section; otherwise fix the invocation or platform error and rerun. |

## Merge

`node <this skill's directory>/merge.mjs <number> <SHA>`

| Exit | Outcome and action |
| --- | --- |
| `0` | Merged. Record any installed-rule-required outcome under `.repo-standards/rules/comments.md#delivery-records`: delivered head, validation/review results and printed merge commit SHA. |
| `2` | Head changed or current-head validation has not succeeded. Run request and wait again. |
| `3` | Leave the PR open. For confirmed gates, retain ready and independent question stops; publish an action record naming each gate and location under the GitHub rules' Delivery gates, without a gate-induced workflow stop label. For any other exit-3 diagnostic, use the planning rules' owner-question handoff in `state:owner`, naming the issue (or PR without an issue) as the answer path, and end the attempt. |
| `4` | Stale base. Enter [branch-update recovery](BRANCH-UPDATE.md). |
| `5` | Current-head policy-skip review missing/incomplete. Complete both internal reviews, post under `.repo-standards/rules/comments.md#reviews` using wait's full-head template, verify other merge conditions and rerun merge. No owner handoff. |
| `6` | Configured-reviewer threads remain unresolved. Resolve them on the platform, verify the other gates and rerun merge. Replies alone do not resolve threads. |
| `9` | Another open issue/PR has the repository-hold label, or another open PR has the release-hold label. Leave this PR open; retry only after the hold ends. Factory runs end for factory relaunch after the hold; other runs rerun merge after it ends. No owner handoff. |
| `1` | For permission refusal, follow `CONTRIBUTING.md`'s Credentials section; otherwise fix the invocation or platform error and rerun. |
