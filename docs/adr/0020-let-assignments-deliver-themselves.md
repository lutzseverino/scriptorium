# Let assignments deliver themselves

An assignment with `deliver` ends with its commit on `main`. After the check
and the one review here, the engine opens a pull request, waits for the checks
the repository requires and merges exactly the commit they ran on. The writer
weighs the review instead of the conversation that asked, so finished work
needs nobody. The conversation can still correct it afterwards.

A required check that fails blocks the change. One that can't run says nothing
about the change, so after a while the check that passed here decides. An
outage at the host therefore delays one delivery and stops nothing.

The merge is a plain push of the checked commit, which Git refuses when `main`
moved. GitHub accepts it under the branch rules once the pull request meets
them, and marks the pull request merged. Its own merge would make a commit no
check has seen. Merging without checks that couldn't run needs an account that
may bypass the rules. For that account the engine, not GitHub, holds back a
failed check.

The commit and the pull request carry the same record: what changed and why,
what was checked, and what the review advised and the writer declined. A change
without one doesn't go out, because the assignment that holds the reasons is on
one machine and `main` is what people read later.

A usage limit and an unreachable remote are the same thing to the scheduler: a
time before which the assignment doesn't start. `scriptorium tick` starts it
again, continues work that lost its process and wakes conversations. It is one
short pass on a timer instead of a service, so it always runs the installed
code and has no state of its own. This replaces the explicit resume in
[ADR 0019](0019-run-local-assignments-in-detached-runners.md).

Claude Code can't run in bubblewrap when its commands need a second sandbox
inside it, because hosts such as Ubuntu refuse nested user namespaces. It gets
only tools that read, and its shell commands run in bubblewrap, so there is one
place that can write.
