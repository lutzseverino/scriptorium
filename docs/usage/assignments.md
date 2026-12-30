# Assignments

`scriptorium` accepts bounded work in local Git repositories, runs it with a sandboxed
worker and keeps the result. It needs no GitHub repository, no Repo Canon
files and no host configuration. The [factory](host.md) keeps its own queue
and state; the two share nothing yet.

## Requirements

Linux, Node.js 24 or 26, Git 2.31 or later, [bubblewrap](https://github.com/containers/bubblewrap)
and a signed-in [Codex CLI](https://github.com/openai/codex). Put this checkout's
`bin` directory on `PATH`.

`SCRIPTORIUM_HOME` names the state directory, by default
`~/.local/state/scriptorium/assignments`. `SCRIPTORIUM_SESSION` names the conversation
that is calling, and is where its results return. Commands that change work
require it. An optional `config.json` in the state directory selects workers:

```json
{ "model": "gpt-6.2-sol", "effort": "medium", "workers": 2 }
```

These are the defaults. `workers` limits how many run at once. Where a systemd
user manager is available, each run gets its own scope, so it survives when a
harness stops the conversation that started it. An optional `slice` names the
systemd user slice for those scopes, for example to keep a memory limit.

## Submit work

`scriptorium submit [--local <repository>] --input - [--urgent] [--json]` reads one
assignment on stdin, accepts it and returns at once. Eligible work starts
immediately.

```json
{
  "version": 1,
  "key": "receipts-export-1",
  "operation": "implement",
  "title": "Export receipts",
  "brief": "Implement exportReceipts(receipts, date). Return CSV. Test empty input.",
  "branch": "export"
}
```

| Field        | Meaning                                                                                                                                               |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`    | `1`                                                                                                                                                   |
| `key`        | Your name for this request in this repository. The same key and content returns the existing assignment; different content is refused.                |
| `operation`  | `implement`, `implement_and_review`, `review`, `run` (read-only answer), or `outcome` (a result you owe that other assignments supply).               |
| `title`      | A short name shown in status                                                                                                                          |
| `brief`      | The approved request and its requirements. Workers receive only the context supplied to the assignment.                                               |
| `intent`     | Optional extra requester context. Answers and corrections recorded on the assignment are included in review.                                          |
| `branch`     | A new local branch for `implement` or `implement_and_review`.                                                                                         |
| `base`       | For implementation, a committed revision or an assignment such as `A2`. Defaults to `HEAD`. For `review`, an explicit committed revision is required. |
| `head`       | Required committed revision for `review`.                                                                                                             |
| `root`       | Optional assignment this one contributes to. Without it, the assignment is itself a root: one request, one closing reply.                             |
| `dependsOn`  | Optional assignments that must complete first                                                                                                         |
| `references` | Optional sources to pass to the worker                                                                                                                |
| `priority`   | Optional `high`, `normal` or `low`                                                                                                                    |
| `group`      | Optional label for holds                                                                                                                              |
| `check`      | Check command. For implementation it defaults to `npm test` when `package.json` defines it. For standalone review it runs only when supplied.         |

Both implementation operations need a check command and a clean checkout.
The worker edits a private copy and can run local servers on its private
loopback (`127.0.0.1`). It cannot reach the internet or host services.
The copy includes your installed
`node_modules`; other toolchains must already be installed on the host.
Install packages in your checkout before submitting, and use tools that work
offline. `scriptorium` commits its change, runs the checks in a
sandbox and creates the branch in your repository. It never merges or pushes.

A closing reply triggers best-effort removal of ignored `node_modules`
directories in that request’s implementation copies, including combined review
and cancelled work. Git history, edits and run evidence stay available.
Reopening a standalone implementation restores missing dependencies from
your checkout on the same branch.

Dispatch defers starts when it observes less than 1 GiB free on the state,
work or run filesystem. The assignment stays queued without using an attempt.
`show` and `status` identify where to free space and how to retry with
`scriptorium resume`. If a filesystem reading is unavailable, dispatch
continues. Large copies and simultaneous work can still exhaust space later.

### Review a change

Submit `review` with `--local`, the approved `brief`, and explicit `base` and
`head` revisions. Both revisions are resolved to commit IDs at submission.
The review uses a clean snapshot even if your checkout has local edits. It
returns an approval or a rejection without updating your branch. Rejections
list the failed requirements, how to reproduce them and the expected behavior.

Use `implement_and_review` with the same fields as `implement`. The assignment
completes on either verdict and publishes the tested branch in your local
repository for inspection. It returns the verdict, findings and reviewed
commit pair. Each review starts one fresh, read-only worker that
assesses correctness and maintainability together. It receives the exact diff,
check evidence, brief, requester intent and references. When supplied, the
runner's check command can write to a disposable copy. The reviewer can run
checks that work in its read-only snapshot. Reviewers block approval only for
defects (including clearly missed requirements) or failed checks and report
missing evidence in the summary for the requester to judge.

`show` and `wait` display the verdict and the exact base and head it covers.
The verdict stays with those two commits when refs move or disappear, including
after a merge or a correction to an assignment used as the base. Before
merging, compare the actual base and head with the reviewed commit IDs. To
review a different pair, submit a new `review` with a new key and the desired
base and head. If a finding is wrong or immaterial, submit a standalone
`review` with a new key, the same commit IDs and your clarification in
`intent`. Earlier verdicts remain in the attempt history when a correction
or a new attempt clears the current verdict. Plain `implement` and `run` report
`review: null`.

A missing, invalid or interrupted review remains pending. Run
`scriptorium resume <A>` to retry only the review on the saved pair without
using another failed attempt. On a stopped or completed `implement_and_review`,
`scriptorium resume <A> --text <correction>` sends the correction to the original
writer on the same branch. The runner checks the resulting commit and starts
a fresh review. For standalone
`review`, a correction goes to a fresh read-only reviewer on the original pair.

## Follow and steer

| Command                                                                                | Effect                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scriptorium status [--json]`                                                          | What needs attention, runs, waits and is owed. Changes nothing.                                                                                                                                                                     |
| `scriptorium show <A> [--json]`                                                        | One assignment: brief, attempts, result, question and next action                                                                                                                                                                   |
| `scriptorium wait <A>`                                                                 | Block until the assignment needs you or settles, then print it. On a root, it returns as each result under it lands, once per result, so act and wait again while work remains. Run it in the background so your harness wakes you. |
| `scriptorium expect <root> --until <ISO-time> --text <event> [--file <absolute-path>]` | Name an outside wait, its source and end condition. Check again at the deadline or when the named file appears. Use the host’s watch for other events. Replace the wait or use `scriptorium expect <root> --clear` before closing.  |
| `scriptorium handled <A> --if-current <run>`                                           | Record that you checked a completed contribution. Until then it stays under Needs attention even after a wait. A correction produces a new result to check.                                                                         |
| `scriptorium ask <outcome> --text <question>`                                          | Keep a question for the requester on an open outcome, even before submitting any work. Independent work continues. Use `answer` to record the decision before closing.                                                              |
| `scriptorium answer <Q> --text <reply>`                                                | Answer the question `Q`. The same worker continues with it. A second or stale answer is refused.                                                                                                                                    |
| `scriptorium resume <A> [--text <instruction>]`                                        | Reconcile interrupted work and continue it, or send a correction to stopped or completed work on the same branch                                                                                                                    |
| `scriptorium hold <A or group> --reason <why>`                                         | Prevent starts, retries and continuations. Running work finishes.                                                                                                                                                                   |
| `scriptorium release <A or group>`                                                     | Remove that hold                                                                                                                                                                                                                    |
| `scriptorium urgent <A> [--withdraw]`                                                  | Move work ahead of ordinary work                                                                                                                                                                                                    |
| `scriptorium cancel <A> --reason <why>`                                                | Stop the worker and give up the assignment. Its branch, if any, stays.                                                                                                                                                              |

`--text -` reads stdin. Every command accepts `--json`.

A live worker with no new events or output for 900 seconds (configurable
with `idleSeconds`) needs inspection. Both `status` and `wait` report the last
activity and limit. Quiet checks can be healthy. Inspect the logs before
intervening. A stalled worker still owns its work.

Failed implementation checks retry automatically up to the two-failed-attempt
limit. At the limit the assignment asks the owner a question, and answering
allows one more attempt. Review rejections never retry automatically. Neither
rejections nor pending reviews use the failed-attempt budget.

## Answer the requester

| Command                                               | Effect                                                                            |
| ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| `scriptorium note <root> --text <choice and reason>`  | Keep something the requester must be told in your next substantive message        |
| `scriptorium reply <root> --text <message>`           | Record a progress message that covers the pending notes                           |
| `scriptorium reply <root> --closing --text <message>` | Judge the result accepted, complete an `outcome` and record its one closing reply |
| `scriptorium delivered [<root>]`                      | Confirm that this conversation's recorded messages reached the requester          |

A closing reply is refused while work under the root is unsettled. A recorded
message stays unconfirmed until `scriptorium delivered`. Plain `scriptorium show <root>`
lists pending notes under **Tell the requester** and confirmed notes under
**Delivered notes**, omitting empty sections. `show <root> --json` retains
both under `notes`. Check the conversation for every unconfirmed reply before
confirming the root. Resend only a message known to be missing. If history is
incomplete, ask the requester to confirm receipt.

### Closing after a GitHub merge

For a checkout with a GitHub.com `origin`, sign in to `gh` with read access
to the repository, pull requests and Actions. Only `reply --closing` checks
GitHub. It checks the root and all its contributions, including standalone
reviews. Progress replies, local repositories without a GitHub origin and
requests with no matching merge need no Actions result.

Scriptorium looks through recently updated merged PRs for the recorded head
commit, including earlier completed attempts. For implementations it also
requires the recorded branch in the same repository. Reviews have no branch
and match by exact head. GitHub supplies the merge commit and merge time, so
squashing and deleting the branch are fine. A renamed branch or rewritten
head can prevent a match.

Retry the same closing command after the listed push workflows succeed.
Queued, failed, missing and unverifiable runs hold the reply until **15
minutes after each merge**. A successful Actions run for that PR and head
can cover the same workflow on an identical Git tree. When GitHub returns
an empty PR list for a run, its source repository and branch must also
match the PR. An explicit link to a different PR cannot qualify this way.

A failed push, a push-only workflow or a job that depends on the event or
ref still needs a successful push run. A workflow-level concurrency group
using `github.ref` doesn't prevent reuse. Scriptorium ignores tag-only
push triggers on branch merges. It conservatively counts other filtered
workflows that might never start and doesn't evaluate Actions expressions.
At the cutoff, send the full message returned by the command. It includes
the last known problems and is saved under `replies` in `show --json`.

The command takes a snapshot, without polling. Reads have a five-second
limit each and share a 15-second budget shortened by known deadlines.
Retries retain observed merges across outages. Scriptorium also checks the
last 100 first-parent commits on the locally known default branch (otherwise
`main`). A merge parent matching the head or a squash with a PR number and
identical tree supplies a commit time, even while GitHub's merged PR list
still omits a fresh merge. If discovery fails on first contact without local
evidence, Scriptorium cannot distinguish an unseen merge from unmerged work.
It allows closure with an explicit warning instead of starting a new 15-minute
wait.

## Take over

`scriptorium takeover <root> --if-current <number>` moves one root, with everything
under it, to the calling conversation. `scriptorium show` gives the current number. The
former conversation can no longer change that root. Workers keep running.

`SCRIPTORIUM_SESSION` identifies conversations of one trusted user. It does not
authenticate them. Workers do not receive it and cannot write the state.

## After you leave

A started worker finishes and its result is kept, along with starting the next
eligible assignment. Nothing watches for a host restart or a killed worker, and
nothing wakes a conversation that is not waiting. `scriptorium status` shows interrupted
work, and `scriptorium resume` continues it.
