# Push finished assignments straight to main

An assignment with `deliver` ends with its commit on `main`, pushed with plain
Git. There is no pull request, and nothing waits for hosted checks. The check
and the one review already ran here, and Git refuses the push when `main`
moved. Any Git host works, and an outage delays only the push.

The writer weighs the review instead of the conversation that asked, so
finished work needs nobody. The conversation can still correct it afterwards.
The change is moved onto the newest `main` as one commit without touching any
checkout, and a check runs again whenever that changes its files.

This gives up the host's own block on a bad merge, its check history and a page
per change. Work from others still arrives as pull requests.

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
