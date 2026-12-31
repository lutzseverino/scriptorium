# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for all operations.

## Conventions

- **Create an issue**: write the body in the sections of the matching issue form under `.github/ISSUE_TEMPLATE/`, as the contribution guide directs, then `gh issue create --title "..." --body-file -` with the body on a heredoc.
- **Read an issue**: `gh issue view <number> --comments`, filtering comments by `jq` and also fetching labels. Read the validator’s selected source/revision. After explicit body-mode activation the body Agent Brief is authoritative, except for the exact unchanged eligible legacy comment recorded at cutoff. In prepared mode, a structurally recognized direct specification/ticket body takes precedence even when malformed; otherwise the newest Agent Brief comment by any author is the contract, otherwise the body. Category labels report classification only and never change selection, kind, revision, validity or readiness. A migration or later body revision needs its own notice and acceptance; a newer comment never supersedes a body contract.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`. Readiness is the exception: apply `state:ready` only through the triage skill's readiness command.
- **Close**: `gh issue close <number> --comment "..."`

Infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view <number> --comments` and `gh pr diff <number>` for the diff.
- **List external PRs for triage**: `gh pr list --state open --json number,title,body,labels,author,authorAssociation,comments` then keep only `authorAssociation` of `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, or `NONE` (drop `OWNER`/`MEMBER`/`COLLABORATOR`).
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`, `gh pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --comments`.
