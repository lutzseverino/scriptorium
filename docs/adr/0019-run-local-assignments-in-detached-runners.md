# Run local assignments in detached runners over one durable record

`scriptorium` accepts bounded work in local Git repositories without GitHub, Docker or
Repo Canon. Accepted assignments live in one SQLite file, and each change is
one transaction, so any process can submit, answer or recover work without a
service. Each run gets a detached process that finishes and records its own
result, then starts the next eligible assignment. Under a systemd user manager
it also gets its own scope, because a harness can stop a whole conversation's
scope, detached processes included.

A result therefore survives the conversation that asked for it, and nobody
installs a service to try `scriptorium`. The cost is that nothing watches between
commands: work a host restart interrupts waits for an explicit resume.
A managed observer can later call the same reconcile and dispatch operations.

Workers run in the Codex CLI's own sandbox and checks run in bubblewrap,
because the factory's Sandcastle path needs Docker access and a toolchain
image. The run copy's Git directory sits outside the copy, extending
[ADR 0014](0014-give-each-run-a-private-git-directory.md).

The factory keeps its queue and state. Until it reads the same record, work
one of them owns is invisible to the other.
