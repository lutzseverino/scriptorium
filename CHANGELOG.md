# Changelog

Earlier notes are on [GitHub Releases](https://github.com/lutzseverino/scriptorium/releases).

## Unreleased

### New

- Assignment checks can use `SCRIPTORIUM_BASE` to compare `HEAD` with the commit the change started from, even after `main` moves.

## 7.0.0

This release adds the `scriptorium` command, which runs bounded coding work in your local Git repositories and can take a labelled GitHub issue to `main`. It also makes the factory's status, comments and label handling clearer. Your host configuration, repository configuration and state directory stay as they are. It is a new major version so that no host moves to it without you.

### Before you update

- **Release tags are now named `v7.0.0` instead of `scriptorium-v7.0.0`.** An updater that looks for `scriptorium-v`, or that stops at version 6, keeps your host on 6.0.0. Change it when you want to move. Older releases keep their old tag names.
- **Every sandbox image is rebuilt once.** This happens by itself after the update. It needs internet access and free disk space, and a repository starts no new work until its image is built.
- **Check for Git workarounds in `.scriptorium/Dockerfile`.** The image build now fails if your toolchain image already contains `/libexec/git-core` or `/share/git-core/templates`. If your Dockerfile creates either path, remove those lines. Scriptorium now creates both.
- **Check scripts that read the factory's comments or text status.** Hold comments now start with `⏸️ **Held:**` or `✅ **Resolved:**`. The default comment on closing a parent issue starts with `✅ **All sub-issues closed**`. The text output of `status` has a new `release=` line. Existing hold comments are edited in place when the factory next updates them, and your own comment templates don't change.

### New

- **Run work in a local repository with `scriptorium`.** Submit a task, and a sandboxed Codex or Claude Code worker does it in a private copy. Your check command runs on the result, which comes back as a local branch.
  - It can also answer a question about a repository, review an existing change, or make a change and have it reviewed once by a fresh reviewer.
  - Workers can ask you questions, take corrections and continue after an interruption or a usage limit.
  - It needs Linux, Node.js 24 or 26, Git 2.40 or later, bubblewrap and a signed-in Codex CLI or Claude Code. Put the checkout's `bin` directory on your `PATH`. The factory doesn't use it, and nothing starts until you submit work. See [Assignments](https://github.com/lutzseverino/scriptorium/blob/v7.0.0/docs/usage/assignments.md).
- **Let finished work merge itself.** With `"deliver": "main"`, a checked and reviewed change goes to `main` on `origin`.
  - On GitHub it goes through a pull request and waits for the checks that the branch's rulesets require.
  - If a required check hasn't started within 15 minutes, had no runner or can't be read, the check that passed on your machine decides. Merging then needs an account that may bypass the branch rules.
  - Run `scriptorium tick` on a timer so that waiting work continues.
- **Start work from a GitHub issue.** Put the label `scriptorium` on an issue, and it is worked on and merged to `main`. Questions appear as comments on the issue.
  - Only the label and words of the one owner you configure count. The label is that owner's yes to the issue's title and text, whoever wrote them, so read an issue before you label it. If somebody else changes it afterwards, Scriptorium asks first.
  - The work runs in Claude Code, without network access, your other files or any credentials.
  - It is off until you add `issues` to the command's `config.json`. See [Work from GitHub issues](https://github.com/lutzseverino/scriptorium/blob/v7.0.0/docs/usage/issues.md).
- **See which release the factory is running.** `status` shows the version, commit and start time of the running factory, as of its last completed pass. With `--json` they are under `release`.

### Fixed

- After triage finishes or stops with a new question, the labels for questions already answered are removed. An old reporter label no longer asks the wrong person or blocks implementation. The `wontfix` label stays.
- A readiness hold comment is no longer marked resolved just because GitHub couldn't be read. It stays as it is until the facts are known.
- A sandbox can no longer change the proxy, certificate or other HTTP settings that the host uses when it recovers a run's work.
- In the sandbox, `git init`, `git clone` and HTTPS remotes work even when a tool clears Git's environment variables.
