# Factory usage

This directory explains how to run a self-hosted service that implements ready GitHub issues with coding agents, for operators who install it on a host and maintainers of the repositories it serves.

A repository it serves carries only two files: `.scriptorium/config.json` names
its labels, enabled run kinds and trusted contract result, and `.scriptorium/Dockerfile` builds its toolchain image.
[Repo Canon](https://github.com/lutzseverino/repo-canon), a set of shared
repository conventions, supplies these files through its `factory` profile.
Place them under `.scriptorium/` for Scriptorium v4.0.0; the rename takes effect
immediately, with no legacy-directory reading window.

- [Host installation and configuration](host.md): starting the process, the
  host configuration schema, the agent CLIs and models it runs, the token command's
  contract, redaction, the state directory, sandbox image retention, the
  status file, and the live terminal view of it.
- [Model advice](host.md#model-advice): the last pass's launch and skip decisions for each issue and pull request, as the status file records them.
- [Repository factory configuration](factory-configuration.md): repository
  labels, model label prefix, enabled run kinds, trusted contract result, pauses, and protection.
- [Sandbox image contract](sandbox-image.md): repository toolchain requirements,
  the factory's agent layer, pinned tools, and image reuse.

- [Body-backed triage contracts](body-contracts.md): publication, exact evidence, legacy compatibility, staged activation and recovery.
- [Read terminal run results](terminal-results.md): read-only external observation
  of published outcomes and stable identities, including edits to existing reports.
- [Assignments](assignments.md): running bounded work in local Git repositories
  with the `scriptorium` command, without the factory or GitHub.
- [Work from GitHub issues](issues.md): taking an issue to `main` by putting one
  label on it, and what the work can and can't see.
