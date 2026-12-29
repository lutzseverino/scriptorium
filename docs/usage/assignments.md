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

| Field        | Meaning                                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version`    | `1`                                                                                                                                                                      |
| `key`        | Your name for this request in this repository. The same key and content returns the existing assignment; different content is refused.                                   |
| `operation`  | `implement` returns a tested change on `branch`. `run` returns an answer and cannot write. `outcome` runs nothing: it is a result you owe that other assignments supply. |
| `title`      | A short name shown in status                                                                                                                                             |
| `brief`      | Everything the worker needs. It sees no conversation, plan or private context.                                                                                           |
| `branch`     | `implement` only: a new local branch                                                                                                                                     |
| `base`       | Optional committed revision, or an assignment such as `A2` to build on its result. Defaults to `HEAD`.                                                                   |
| `root`       | Optional assignment this one contributes to. Without it, the assignment is itself a root: one request, one closing reply.                                                |
| `dependsOn`  | Optional assignments that must complete first                                                                                                                            |
| `references` | Optional sources to pass to the worker                                                                                                                                   |
| `priority`   | Optional `high`, `normal` or `low`                                                                                                                                       |
| `group`      | Optional label for holds                                                                                                                                                 |
| `check`      | Optional check command. Defaults to `npm test` when `package.json` defines it.                                                                                           |

`implement` needs a check command and a clean checkout. The worker edits a
private copy with no network. The copy includes your installed
`node_modules`; other toolchains must already be installed on the host.
Install packages in your checkout before submitting, and use tools that work
offline. `scriptorium` commits its change, runs the checks in a
sandbox and creates the branch in your repository. It never merges or pushes.

`implement_and_review` and `review` are not available yet and are refused.

## Follow and steer

| Command                                                                                | Effect                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scriptorium status [--json]`                                                          | What needs attention, runs, waits and is owed. Changes nothing.                                                                                                                                                                     |
| `scriptorium show <A> [--json]`                                                        | One assignment's brief, root amendments, attempts, result, question and next action                                                                                                                                                 |
| `scriptorium wait <A>`                                                                 | Block until the assignment needs you or settles, then print it. On a root, it returns as each result under it lands, once per result, so act and wait again while work remains. Run it in the background so your harness wakes you. |
| `scriptorium amend <root> --text <instruction>`                                        | Append a change of instructions to an open request. The owning conversation can amend it, including after takeover.                                                                                                                 |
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

When a requester changes instructions, record the change with `amend`. Read the
original `brief` first and then the `amendments` in order. Later amendments
override earlier instructions where they conflict. Both `show <root> --json`
and root entries in `status --json` expose these fields. Plain `show <root>`
lists amendments below the brief. The conversation uses the combined
instructions to steer and judge the work.

A live worker with no new events or output for 900 seconds (configurable
with `idleSeconds`) needs inspection. Both `status` and `wait` report the last
activity and limit. Quiet checks can be healthy. Inspect the logs before
intervening. A stalled worker still owns its work.

Two failed implementation attempts stop an assignment and raise a question for
the owner. Answering it allows one more.

## Answer the requester

| Command                                               | Effect                                                                            |
| ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| `scriptorium note <root> --text <choice and reason>`  | Keep something the requester must be told in your next substantive message        |
| `scriptorium reply <root> --text <message>`           | Record a progress message that covers the pending notes                           |
| `scriptorium reply <root> --closing --text <message>` | Judge the result accepted, complete an `outcome` and record its one closing reply |
| `scriptorium delivered [<root>]`                      | Confirm that this conversation's recorded messages reached the requester          |

A closing reply is refused while work under the root is unsettled. A recorded
message stays unconfirmed until `scriptorium delivered`. Delivery clears pending notes but keeps their text in
`show <root> --json` under `notes`. Check the conversation for every unconfirmed
reply before confirming the root. Resend only a message known to be missing.
If history is incomplete, ask the requester to confirm receipt.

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
