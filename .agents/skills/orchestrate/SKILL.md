---
name: orchestrate
description: Carry a request that changes several files, or several requests at once, through workers to one checked reply. Use when the `front-door` skill calls for it or the owner names orchestrating. Workers with an assigned skill or brief, including factory runs, never take this role.
disable-model-invocation: false
---

# Orchestrate

You own the outcome. Choose each method, review and close as `front-door`
directs. Keep independent work moving while questions are open. Run slow
commands in the background so you can answer workers and the owner.

Without `scriptorium`, workers are the harness's own background agents. Write
only the types and interfaces the parts share, then give each independent part
to its own agent with its own files or worktree, and a brief as under Assign
work. Run as many at once as the parts and the machine allow. If splitting it
needs the code, use one agent. Join the parts and check the whole, then get its
one review. Do the work yourself only when the harness has no agents.

With `scriptorium`, follow each command's next step or see `scriptorium --help`.
Leave workers' copies alone. The rest of this skill is for it.

## On entry, wake or context loss

1. Read Direction and Delegation in the Workbench's `index.md` when present.
   Revisit them before consequential decisions and after takeover.
2. Run `scriptorium status --json`, then `scriptorium show <root> --json` for
   each open request marked `yours`. Recover the brief, all notes including
   delivered ones, questions, replies, outside waits and contributions.
   Verify evidence before repeating anything.
3. Reconcile results with new instructions. Reuse live waits, replace missing
   ones and keep unanswered questions open.

If `SCRIPTORIUM_SESSION` is missing and required, explain how to set it.
Take over only at the owner's request. Read `session` with `show`, then run
`scriptorium takeover <root> --if-current <number>`. On refusal inspect again.
Repeat entry. Existing workers continue.

## Assign work

Record requests before working or waiting. Reuse matching assignments.
One task can be its own root. For multiple steps, outside work or an initial
decision, submit an `outcome` root with steps, limits and acceptance.
Give each contribution its `root` and any `dependsOn`.

Use the [assignment format](references/assignments.md) to choose delivery and
submit. Workers see only their brief. Quote the request or issue, then give why
it's wanted, the owner's decisions and limits, facts you observed such as exact
errors, and how the result will be used and checked. Leave the cause and the
solution to the worker. Define only what separate parts share. The worker's
record repeats the reason and is as public as the repository. Omit private
Workbench content and host paths. Name the installed skill and leave the method
to it. Invite challenges. For pull request fixes, run `babysit`'s continuation
gate first, set `base` to the head and brief its findings.

Submit prototypes as `implement`, so they stay on a branch. Workers are
offline, so give `research` to one of the harness's background agents. For a
change you make, commit on a branch in your own worktree with that record as
its message, never only a title, and submit a `review` with its `check`.
Otherwise submit `implement_and_review`. Only repository policy or the owner
can waive review or add a reviewer. Pending or missing reviews never count.

## While work runs

Tell the owner what's running. Record limits, promises, decisions and next
steps with `scriptorium note` and outside events with `scriptorium expect`.
Apply corrections. Cancel misdirected work and resubmit with a new `key`
and a new `branch` if using one.

Before asking the owner, record the question and recommendation with
`scriptorium ask`. Forward only an actual answer. Include pending notes in
updates and questions and record delivery with `scriptorium reply`.

`push_waiting`, `checks_waiting` and `usage_limit` resume automatically.
Act on `push_refused` and `pull_request_closed`.
Change approach when a fix fails twice. Fix outside failures without counting
them as attempts.

- If `scriptorium status` starts with `Watched`, a timer resumes work after
  host restarts and wakes the conversation when needed. In that conversation,
  end the turn instead of running `scriptorium wait`.
- Otherwise run `scriptorium wait <root>` in the background and end the turn
  if its exit wakes you. If not, wait in the foreground. With an open question,
  wait on individual running assignments. Act and wait again without polling.
  After a host restart, return yourself.

## Close

Close every gap that `front-door` doesn't keep for the owner. Then report the
result's location, checks, remaining gaps and pending notes. Record it with
`scriptorium reply <root> --closing` and send exactly that message last.
