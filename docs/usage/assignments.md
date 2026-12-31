# Assignments

`scriptorium` accepts bounded work in local Git repositories, runs it with a sandboxed
worker and keeps the result. It needs no GitHub repository, no Repo Canon
files and no host configuration. The [factory](host.md) keeps its own queue
and state; the two share nothing yet.

## Requirements

Linux, Node.js 24 or 26, Git 2.40 or later, [bubblewrap](https://github.com/containers/bubblewrap)
and a signed-in [Codex CLI](https://github.com/openai/codex) or
[Claude Code](https://code.claude.com/docs). Put this checkout's
`bin` directory on `PATH`.

`SCRIPTORIUM_HOME` names the state directory, by default
`~/.local/state/scriptorium/assignments`. `SCRIPTORIUM_SESSION` names the conversation
that is calling, and is where its results return. Commands that change work
require it. An optional `config.json` in the state directory selects workers:

```json
{ "model": "gpt-6.2-sol", "effort": "medium", "workers": 2 }
```

These are the defaults. A `model` that starts with `claude` runs in Claude Code,
any other in Codex. `workers` limits how many run at once. Where a systemd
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

| Field        | Meaning                                                                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`    | `1`                                                                                                                                                                                      |
| `key`        | Your name for this request in this repository. The same key and content returns the existing assignment; different content is refused.                                                   |
| `operation`  | `implement`, `implement_and_review`, `review`, `run` (read-only answer), or `outcome` (a result you owe that other assignments supply).                                                  |
| `title`      | A short name shown in status                                                                                                                                                             |
| `brief`      | The approved request and its requirements. Workers receive only the context supplied to the assignment.                                                                                  |
| `intent`     | Optional extra requester context. Answers and corrections recorded on the assignment are included in review.                                                                             |
| `branch`     | A new local branch for `implement` or `implement_and_review`.                                                                                                                            |
| `deliver`    | Instead of `branch`, for `implement_and_review`: the branch of `origin`, such as `main`, that the finished commit is [merged into](#deliver-to-main).                                    |
| `model`      | Optional model for this assignment and its reviewer, such as `claude-opus-5-6`. Defaults to the configured one.                                                                          |
| `base`       | For implementation, a committed revision or an assignment such as `A2`. Defaults to `HEAD`, or to the newest `deliver` branch. For `review`, an explicit committed revision is required. |
| `head`       | Required committed revision for `review`.                                                                                                                                                |
| `root`       | Optional assignment this one contributes to. Without it, the assignment is itself a root: one request, one closing reply.                                                                |
| `dependsOn`  | Optional assignments that must complete first                                                                                                                                            |
| `references` | Optional sources to pass to the worker                                                                                                                                                   |
| `priority`   | Optional `high`, `normal` or `low`                                                                                                                                                       |
| `group`      | Optional label for holds                                                                                                                                                                 |
| `check`      | Check command. For implementation it defaults to `npm test` when `package.json` defines it. For standalone review it runs only when supplied.                                            |

Both implementation operations need a check command and a clean checkout.
The worker edits a private copy and can run local servers on its private
loopback (`127.0.0.1`). It cannot reach the internet or host services.
The copy includes your installed
`node_modules`; other toolchains must already be installed on the host.
Install packages in your checkout before submitting, and use tools that work
offline. `scriptorium` commits its change, runs the checks in a
sandbox and creates the branch in your repository. It pushes only when you ask
with `deliver`.

The check can run `git diff --name-only "$SCRIPTORIUM_BASE" HEAD` to list
the files the change touches. `SCRIPTORIUM_BASE` is the full commit ID of
the starting point in the checkout, including the reviewed base for a
standalone review or the new tip of `main` when the runner combines changes.

A Codex worker runs in Codex's own sandbox. A Claude worker gets tools that only
read, and a shell whose every command runs in bubblewrap without a network and
can write only in the private copy. It reads the repository's own instructions,
not your Claude settings, hooks or connectors.

A closing reply removes that request's private copies, also those of cancelled
work and of runs that were killed. Edits that never became a finished commit go
with them. Prompts, results and logs stay. A correction afterwards starts from
the finished commit in a new copy.

Dispatch defers starts when it observes less than 1 GiB free on the state,
work or run filesystem. The assignment stays queued without using an attempt.
`show` and `status` identify where to free space and how to retry with
`scriptorium resume`. If a filesystem reading is unavailable, dispatch
continues. Large copies and simultaneous work can still exhaust space later.

### Deliver to main

With `"deliver": "main"`, finished work reaches `main` on `origin` by itself, as
one commit. Your checkout and local branches stay as they are.

1. After the check, a fresh reviewer advises once.
2. With findings, the writer weighs them once, fixes or declines each and says
   so in the record. The check runs again. Without findings this step is
   skipped.
3. The change is moved onto the newest `main` and, when that changes its files,
   checked again. The commit message is its record: what changed and why, what
   was checked, what the review advised, and what could go wrong. A change
   without a complete record, or with a host path in it, returns to the writer.
4. On GitHub, the engine opens a pull request with that record from the branch
   `scriptorium/a<number>`. When the checks the repository requires have passed,
   it merges exactly that commit. Other Git hosts get the commit without a
   pull request.

Just before pushing to `main`, the runner checks for a hold on the assignment,
its group or its root. If held, it frees the worker slot and keeps the merge
pending. `scriptorium release` lets the merge proceed without a timer or
`resume`. A hold can't stop a push that has already started.

A conflict, or a check that fails here or on GitHub, returns to the writer with
its output. After a second failure it stops for you.

No process stays open for the waiting. `scriptorium tick` asks again every
minute while checks run, and every two minutes when the remote doesn't answer.
Other work goes on, and an assignment with this one as its `base` can start.
When a required check hasn't started within 15 minutes of the pull request, had
no runner or can't be read, the check that passed here decides. `show` then says
so under `Note`.

Pushing uses the repository's `origin` and your own Git sign-in, and pull
requests use `gh`. The merge is a plain push, which GitHub accepts once the pull
request meets the branch rules. To merge when required checks couldn't run, the
account must be allowed to bypass them. A push the remote refuses stops for you
as `push_refused`. `completed` means the commit is on `main`. A later correction
adds another commit.

### Review a change

Submit `review` with `--local`, the approved `brief`, and explicit `base` and
`head` revisions. Both revisions are resolved to commit IDs at submission.
The review uses a clean snapshot even if your checkout has local edits, and
never updates your branch.

Use `implement_and_review` with the same fields as `implement`. The assignment
publishes the tested branch in your local repository and returns the review
with it.

A review is advice, given once by a fresh, read-only worker. It has no verdict
and blocks nothing. It judges design first: the approach the reviewer would
have taken, which can differ completely from the brief's, and what the
difference costs. Then it lists findings: missed requirements and faults
someone will realistically meet, with how to reproduce them and the expected
behavior. You decide what to act on. After a correction only the check runs
again. If the approach itself changes, submit a new `review` with a new key.

The reviewer receives the exact diff, check evidence, brief, requester intent
and references. When supplied, the runner's check command can write to a
disposable copy. The reviewer can run checks that work in its read-only
snapshot. When the supplied check fails, the review stops before a reviewer
starts, and `scriptorium resume <A>` runs both again.

`show` and `wait` display the review and the exact base and head it covers. It
stays with those two commits when refs move or disappear, including after a
merge or a correction. Plain `implement` and `run` report `review: null`.

A missing, invalid or interrupted review remains pending. Run
`scriptorium resume <A>` to retry only the review on the saved pair without
using another failed attempt. On a stopped or completed `implement_and_review`,
`scriptorium resume <A> --text <correction>` sends the correction to the original
writer on the same branch. The runner checks the resulting commit, and reviews
it only if the assignment has no review yet. For standalone `review`, a
correction goes to a fresh read-only reviewer on the original pair.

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
| `scriptorium hold <A or group> --reason <why>`                                         | Prevent starts, retries, continuations and merges. Running work can finish checks and review and open a pull request.                                                                                                               |
| `scriptorium release <A or group>`                                                     | Remove that hold                                                                                                                                                                                                                    |
| `scriptorium urgent <A> [--withdraw]`                                                  | Move work ahead of ordinary work                                                                                                                                                                                                    |
| `scriptorium cancel <A> --reason <why>`                                                | Stop the worker and give up the assignment. Its branch, if any, stays.                                                                                                                                                              |

`--text -` reads stdin. Every command accepts `--json`.

A live worker with no new events or output for 900 seconds (configurable
with `idleSeconds`) needs inspection. Both `status` and `wait` report the last
activity and limit. Quiet checks can be healthy. Inspect the logs before
intervening. A stalled worker still owns its work.

A failed implementation check goes back to the worker once. After a second
failure the assignment stops for the conversation that submitted it.
`scriptorium resume <A>` then reruns only the check, for a cause outside the
change. `scriptorium resume <A> --text <instruction>` allows the worker one more
attempt. Pending reviews don't use the failed-attempt budget.

At a usage limit the assignment gives up its slot, waits for the reset its
provider states and continues the same session. Without a stated reset it tries
again after half an hour. No attempt is used. `scriptorium resume <A>` tries at once.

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

## Take over

`scriptorium takeover <root> --if-current <number>` moves one root, with everything
under it, to the calling conversation. `scriptorium show` gives the current number. The
former conversation can no longer change that root. Workers keep running.

`SCRIPTORIUM_SESSION` identifies conversations of one trusted user. It does not
authenticate them. Workers do not receive it and cannot write the state.

## After you leave

A started worker finishes and its result is kept, along with starting the next
eligible assignment. For the rest, run `scriptorium tick` regularly. Each pass:

- continues work whose process is gone, such as after a host restart, and stops
  it for you when that happens a fourth time in one run;
- starts whatever was queued or waited for a time;
- wakes the conversation that owes something, once per thing, and again after a
  host restart. This works for [T3 Code](https://github.com/pingdotgg/t3code)
  conversations, whose `SCRIPTORIUM_SESSION` is `t3:<thread>`. A busy or snoozed one,
  or one with an open question, is left alone;
- confirms a recorded reply that it can see in that conversation.

While passes run, work continues for every conversation. Only a T3 Code
conversation can end its turn and expect a wake. In Claude Code or the Codex
CLI, use `scriptorium wait` in the background.

A systemd user timer is enough, with lingering enabled so it starts at boot:

```ini
# ~/.config/systemd/user/scriptorium.service
[Service]
Type=oneshot
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment=SCRIPTORIUM_HOME=/path/to/state
ExecStart=/path/to/scriptorium/bin/scriptorium tick

# ~/.config/systemd/user/scriptorium.timer
[Timer]
OnActiveSec=2s
OnCalendar=*-*-* *:*:00,30
AccuracySec=1s
[Install]
WantedBy=timers.target
```

`scriptorium status` says `Watched` only while passes run and the caller's
`SCRIPTORIUM_SESSION` starts with `t3:`. Otherwise it says `On demand`, including
when no session is set. Without passes, status lists interrupted and waiting
work, and `scriptorium resume` continues it.
