# Run unattended work in a sealed room

Work from a labelled issue has nobody watching it, so its worker, reviewer and
check must not be able to read the host or any credential, including the
worker's own model sign-in. Separating only the commands isn't enough, because
the agent's own tools read files too.

The whole of Claude Code therefore runs in one bubblewrap sandbox with the
system's programs, the copy of the repository and no network. There is no second
sandbox inside, which hosts such as Ubuntu refuse and which
[ADR 0020](0020-let-assignments-deliver-themselves.md) worked around for watched
work. Its model is reachable through a relay on the host that adds the sign-in,
so a worker that is talked into looking for a secret finds none to repeat in a
pull request or a question. A separate account for the service adds a second
wall, but isn't what hides these files.

The engine runs Git over what a worker leaves. A repository nested in the copy
can name commands in its own settings, so it is turned into plain files first.

GitHub is just another requester. An issue's address takes the place of a
conversation's, a question becomes a comment, and the existing scheduling,
review and delivery stay as they are. The owner's label is their yes to the
issue as it then stands, because agents write most issues and repeating them in a
comment adds nothing. Others' comments and later changes are left out, which is
simpler and safer than judging them.

Codex isn't supported there. It would need its own relay, and one provider is
enough to start with.
