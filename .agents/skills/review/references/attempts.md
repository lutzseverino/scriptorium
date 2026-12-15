# Implementation attempts and stops

From the repository root, use `node <review skill directory>/round.mjs <PR>`
with the current supplied GitHub credential. Use `--repo <owner/name>` when
the checkout does not identify the PR repository.

The report includes head, draft state, linked issues and gates. `attempts`
and `attempt-heads` give the shared allowance used and the full counted SHAs.
`round`, `reviewed` and `held` track the acting account's own review authority.
`base`, `implement-rounds`, `first-reviewed-head`, `first-added-lines`,
`added-lines`, `growth` and `simplify` give the [Simplify](simplify.md)
trigger's figures across accounts. Missing Git history stops the reader.

## Continuation gate

Run with `--continue` before handing back or continuing implementation on an
existing PR. Check the actual PR even on issue-only launches, after readiness
is reapplied, or when resuming with local work. Resolve ambiguous PR identity
before continuing. Exit 0 provides the reviewed-head allowance and current PR
head. Exit 4 prints the nonconvergence stop card. Exit 1 prints the read
failure and stops the continuation. Retain the draft and publish the card in
the existing handoff or stop route. For permission refusals follow
`CONTRIBUTING.md`'s Credentials.

## Stop routing

For a non-holding review, keep the PR draft. Use the existing counted heads
and the assessment of the new head to choose the review's lead line. After
posting, use the continuation gate to confirm the allowance before acting.

- If the count is exhausted and the second non-holding review has a
  repeated-criterion contract finding, record the full stop card in that
  contract question and route it to `state:grill`. Use `--stop` to name the
  repeated criterion as the reason. Both this stop and nonconvergence end
  implementation on this PR.
- For any other exhausted count, publish the complete nonconvergence stop card
  in the existing issue handoff or owner-question route, using the PR for work
  without an issue. Keep the draft and both reviews. A session report or
  temporary file alone does not publish the stop.
- With allowance left, record the stop card for a contract finding and ask
  through the planning rules' owner-question route in `state:grill`. For a
  larger finding in a later round, use `--stop` to record nonconvergence.
  For a first-round larger finding, hand back once with the review link and
  end this reviewing run. The operator or factory launches fresh implementation,
  then fresh independent review; this reviewer does not relaunch its own
  implementation child and review the result.

## Stop card

For another review or implementation stop, use `--stop "<reason>"` to print
the card for the current PR head. Use a checkout with the PR base and both
reviewed commits when available. The card reports each merge-base, counts
authored additions and names paths whose added lines changed. It uses code
file names and extensions, committed Linguist attributes and conventional
fixture, vendor and generated paths. Missing objects make that measurement
unavailable.

If the command cannot start or a read is refused, record the reason, known
PR and head, and mark unavailable facts explicitly. Include the default owner
disposition, a **simplify pass**. With no PR, the head measurements are
unavailable. Keep existing contract questions and permission refusals on their
own routes.

| Exit | Recovery                                                                                                                              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `1`  | Report invocation or platform failure. Follow Credentials for permission refusals.                                                    |
| `2`  | `--post` or `--reassess`: correct the incomplete review for the current head. `--ready`: the acting account's review has yet to hold. |
| `3`  | The acting account already reviewed this head or has no eligible reassessment. Reread [Resumption](resumption.md).                    |
| `4`  | The shared allowance is exhausted. Leave the PR draft and stop implementation.                                                        |
