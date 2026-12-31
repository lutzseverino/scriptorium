# Command outcomes

Run from the repository root. For startup failures see [SKILL.md](SKILL.md).

## Land

```sh
node <this skill's directory>/land.mjs <number> <reviewed SHA> <holding-review URL> \
  --validate '<required local command>' --max-duration <seconds> \
  --owner-approval none
```

For authorized hand delivery, point `origin` at the destination and supply
trusted validation with its temporary-worktree setup. The duration bounds
the entire attempt. Run request before invoking Land.
An active wait returns `review-needed`. Land records permitted reviewer
absence and its reason on the PR after squash.

`--owner-approval none|<review link>` is required. Read the selected contract,
Delivery handoff, and discussion. Resolve owner questions and verify or post
applicable designation and approval records before invocation. Pass `none`
when no designation or owner question applies. Otherwise link the owning
user's native `APPROVED` review of the full current head from a different
account than the merger. Land rechecks dismissal, later change requests,
linked issue decision states, gates, and holds. Gates and holds take precedence.

For org-owned, comment-style, or self-account approvals, use the existing
babysit procedure. Land cannot detect another session using the owner's token.
A replacement push with a review link returns `owner` and the full new SHA
for renewed approval before editing Delivery or merging.

Land supports same-repository GitHub Actions PRs with Delivery. Keep the
repository command in Required checks. Land records local validation of each
verified unchanged update. The trusted workflow must attest to the body edit.
GitHub permits concurrent edits before the Delivery write or squash. Land
names identifiable overwritten revisions and returns `owner` for intervening
or unverifiable history. Squash uses the verified body verbatim.

Stdout is one `<outcome> <owner/repo>#<pr> <head12> <detail> <evidence-url>`
line. Unusable PR and SHA inputs appear as `unknown/unknown#0` and `000000000000`.

| Exit | Outcome         | Next action                                               |
| ---- | --------------- | --------------------------------------------------------- |
| `0`  | `merged`        | Use the confirmed squash commit as delivery evidence.     |
| `1`  | `error`         | Correct the invocation, check location, or platform error. |
| `2`  | `review-needed` | Resolve the named conflict, establish current review or settle findings and threads. |
| `3`  | `owner`         | Hand off the named decision or refusal. |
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
| `3`, `4` | Checks passed; reviewer did not review this head (`3`: unavailable; `4`: reason in output). Continue with findings, merge without it and comment its absence and reason on the PR. |
| `5` | Still waiting; rerun wait. |
| `6` | Checks passed and app-author policy skipped external review. Continue with findings. Use the Round step for a missing internal review. |
| `7` | Invalid trusted configuration. Leave the PR open, ask the owner through `comment` with the printed repository, revision, file and problem, and stop. Only a correction merged to the default branch counts. Run again after it lands. |
| `1` | For permission refusal, follow `CONTRIBUTING.md`'s Credentials section; otherwise fix the invocation or platform error and rerun. |

## Merge

`node <this skill's directory>/merge.mjs <number> <SHA>` in a factory run.
Append `--hand` for every other merge, including without a factory.

| Exit | Outcome and action |
| --- | --- |
| `0` | Merged. The printed merge commit is the delivery evidence. |
| `2` | Head changed or current-head validation has not succeeded. Run request and wait again. |
| `3` | Leave the PR open. For confirmed gates, retain ready and independent question stops; comment naming each gate and location, without a stop label. For any other exit-3 diagnostic, ask the owner through `comment` with `state:owner` and end the attempt. |
| `4` | Stale base. Enter [branch-update recovery](BRANCH-UPDATE.md). |
| `5` | Required internal review evidence is missing or fails the review gate. Outside a factory run, rerun with `--hand`. For a factory hand-back, follow the review handoff. Otherwise use the Round step and verify the other merge conditions. |
| `6` | Configured-reviewer threads remain unresolved. Resolve them on the platform, verify the other gates and rerun merge. Replies alone do not resolve threads. |
| `9` | Another open issue/PR has the repository-hold label, or another open PR has the release-hold label. Leave this PR open; retry only after the hold ends. Factory runs end for factory relaunch after the hold; other runs rerun merge after it ends. No owner handoff. |
| `10` | The factory found the configured skip label on the PR. Leave it open for the authorized hand-delivery agent. |
| `1` | For permission refusal, follow `CONTRIBUTING.md`'s Credentials section; otherwise fix the invocation or platform error and rerun. |
