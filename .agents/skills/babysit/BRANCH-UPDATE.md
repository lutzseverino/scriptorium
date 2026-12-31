# Branch-update recovery

Enter for an authorized stopped-run continuation, merge exit `4`, or a
conflict or overlap that land names.
Count updates across this invocation, including stopped-run entry;
wait and merge retries do not reset the count.

1. Preserve committed, staged, unstaged and untracked work and PR review and
   handoff context. Keep the previously integrated full base and head SHAs;
   before the first update use the merge-base and current head, count `0`.
2. Fetch origin, resolve its default branch again, inspect outgoing history,
   including each merge parent, and the whole diff, then run
   `node <this skill's directory>/branch-update.mjs <previous-base> <previous-head> <new-base> <updates-used>`.

   | Exit | Action |
   | --- | --- |
   | `0` | Update is permitted. |
   | `3` | Hand off to the owner with the printed reason. |
   | `1` | Resolve missing or invalid Git evidence before further updates. At count `0`, the unconditional first update remains permitted; no review carries. |

3. Rebase or replay only the PR's work onto the refreshed base. Preserve
   unrelated work separately. Never merge the base into the PR branch or use
   GitHub's update button. Resolve conflicts from what each side meant, reading
   the changes and issues behind them, and regenerate hashes and generated
   indexes. Comment on the PR what you kept and why. Ask the owner only when
   two of their own decisions contradict each other.
4. Run required local validation to a final successful exit. Before pushing,
   fetch origin and resolve its default branch again; inspect
   `git log --stat --patch -m origin/HEAD..HEAD` and
   `git diff origin/HEAD...HEAD`. Keep history and diff confined to this PR.
   Revalidate any reconstruction; push with an explicit lease when history
   changed. A permission refusal ends recovery under Credentials.
5. Rerun branch-update with the same four inputs and the replacement head as
   a fifth argument. Carry review only when both `nonOverlapping: true` and
   `patchUnchanged: true` are reported. Record carried internal outcomes on
   the current head, citing the prior review and proof SHAs; keep unresolved
   findings. Otherwise repeat internal and external review.
6. For verified unchanged updates, pass
   `--updated-from <previous-base>:<previous-head>:<new-base>` to request and
   wait. Both verify the live PR head and require the new base to match the
   destination branch tip. Keep the original reviewed pair for proof and the
   latest integrated pair for overlap and update counting.
7. Renew designated owner approval for every replacement head. Run request
   and wait again under fresh trusted policy, then re-establish merge ownership.
   Complete this PR before refreshing the next waiting PR independently.

The commands' [exit actions](COMMANDS.md) apply throughout recovery.
