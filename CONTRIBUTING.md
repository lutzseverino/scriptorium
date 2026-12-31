# Contributing

## Issues

Use an issue for behavior changes and substantive work unless the maintainer
requests the change in a thread. Work without a ticket is a Direct change; see
[pull requests](#pull-requests). Agree on the scope and acceptance criteria
before implementation. Open issues with the repository's issue
templates. Specifications and implementation tickets live in the issue tracker;
repository documents keep durable domain language, decisions, usage guidance,
and development knowledge.

Use short, descriptive issue titles in sentence case and the project's
terminology. Name the observed failure for bugs, the desired capability for
features, the action for implementation tickets, and the capability being
specified for specifications. Avoid redundant type prefixes, issue numbers,
and trailing periods; aim for roughly 72 characters without a hard limit.

For intake and triage, follow the [planning rules](.repo-standards/rules/planning.md#triage).

## Implementation contracts

A directly authored specification or implementation ticket carries its
implementation contract in its issue body and needs no intake triage, Agent
Brief, or category label. In prepared mode, a structurally recognized direct
specification or ticket body takes precedence, even when it needs correction;
otherwise the newest Agent Brief comment by any author is the contract,
otherwise the body. Category (`type:`) labels report classification only and
never decide the source, kind, revision, validity or readiness. A triaged request
uses the validator's body Agent Brief after explicit activation. Cutoff preserves
exact unchanged inventoried comments until revision into the body; prepared
precedence never bypasses that protected history. Preserve one verbatim
`Original request` at the body's end.
See [Agent Brief](.repo-standards/rules/github-repository-configuration.md#agent-brief).

Before implementing, read the whole issue, its discussion, its parent
specification, and its blockers, and clarify contradictions. Start a ticket
only after its blockers are closed.

Every ticket's change merges into its base branch on its own, with its checks
passing. An issue closes when its own acceptance criteria hold. After
readiness, nobody edits an implementation contract to record progress: progress
lives in linked pull requests, sub-issue states and comments.

Live evidence is an acceptance criterion of the source ticket; split it into a
live-acceptance ticket only when its live steps need host access the source
work does not or its evidence can only exist after the source pull request
merges. Record the source ticket's live evidence before its pull request
merges, so its closing reference closes it at merge only after its acceptance
criteria hold. For the split case, the source ticket closes when its pull
request merges, and the live-acceptance ticket, blocked by the source ticket,
closes only on its recorded live acceptance.

## Triage

Triagers and grill sessions follow the [planning rules](.repo-standards/rules/planning.md#triage).

## Readiness

Reviewers accept the exact contract revision named in the validator's notice.
Apply `state:ready` and remove `state:triage` when granting. The validator
records the grant and the application event, and all labels remain under their
writers' control. See the [planning rules](.repo-standards/rules/planning.md#readiness) and
[readiness roles](.repo-standards/rules/github-repository-configuration.md#readiness-roles).

## Development setup

See the [development guide](docs/development/README.md) for prerequisites,
local setup, and development commands.

## Validation

Add or update tests for changed behavior where applicable. Run the required
checks documented in the development guide before requesting review.

## Findings

Contributors route out-of-scope observations and requested ideas under the [planning rules](.repo-standards/rules/planning.md#findings).

## Titles and commits

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/)
for pull request titles and final commits on the default branch:

```text
fix(cli): reject incompatible standards versions
feat!: remove the legacy configuration format
```

Use lowercase types: `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`,
`ci`, `style`, `chore`, or `revert`. An optional scope names a stable component
or project. Write a concise action without a trailing period, preserving
proper names and identifiers. Use `style` for formatting changes.

Mark breaking changes with `!` and explain their impact and migration in the
message body. Prefer Conventional Commits during development; temporary
work-in-progress commits are allowed.

For attribution, follow [Agents on the maintainer's account](#agents-on-the-maintainers-account).

## Agents on the maintainer's account

An agent working on the maintainer's account may comment, file issues, open and
merge pull requests, and apply labels as the installed
[GitHub repository configuration rules](.repo-standards/rules/github-repository-configuration.md)
and, where applicable, the factory workflow rules allow;
the [readiness](#readiness), [credential](#credentials), and [merge](#merging)
gates still apply. What it posts on issues and pull requests follows the
[comment rules](.repo-standards/rules/comments.md), as for any account.

The attribution ban forbids crediting an agent, model or tool in commits and
pull request titles and bodies, and never applies to comments. Under it, omit
every `Co-authored-by:` trailer, for any co-author, including people and bots;
any "Generated with …" or "Generated by …" attribution line; and agent session
links. The merging account already records who did the work.

## Pull requests

Use `implement`, then separate `review` through merge; factories without review
use `babysit` instead. Address review hand-backs on the same draft PR.

The maintainer's own changes don't wait on their pull request. Once the
required checks and one fresh review have passed locally, the commit goes
straight to `main`. Its message says what changed and why, what was checked, and
what the review advised, with what was declined and why. A pull request with the
same text is opened first as a page to read, and GitHub marks it merged when the
commit arrives. The rest of this section is for every other change.

Keep each pull request focused. Describe the problem and resulting change,
report the checks you ran and their outcomes, and link the relevant issue.
A pull request that finishes its issue links it with a closing reference, such
as `Closes #123`, so merging it closes the issue. A pull request that does only
part of an issue's work links it without a closing reference, such as
`Part of #123`. A source pull request links its live-acceptance ticket this
way, because a merge never closes one. A closing reference closes the issue
only when the pull request merges into the default branch; with another base
branch, whoever merges closes the issue after the merge. If the work finished
the issue, close it.

A Direct change is work without a ticket, requested by the maintainer in a
thread or making a minor correction, such as a typo, broken link, or formatting
fix. Write `Direct change:` and a meaningful reason instead of the issue link.

Keep the pull request template's sections in order: Summary, Evidence, Merge
Danger, and Related issue. Include checks and outcomes in Evidence, and
relevant limits in Merge Danger. Put any other material, such as scope, impact,
or migration, in a subsection of the section it belongs to.

### Opening a pull request

Open the pull request against the base branch that `docs/agents/project.md`
names, else the default branch. Its branch holds only the work: branch from the
up-to-date base, and leave unrelated changes out of its commits. Title it as
[titles and commits](#titles-and-commits) describe.

Before opening, run the required checks on the final commit. When the checkout
holds unrelated uncommitted edits, run them in a clean checkout of that commit,
such as a temporary Git worktree. Run a check that reads a diff, such as
`git diff --check`, over the whole change against the base.

Exception: when a local run of the required checks command on the final commit
is cut off by the run's own command bound, with no check failing before the
cut-off, opening may proceed if the trusted required-check declaration places
the checks at `github` or `runner`, as [Worker handoff](#worker-handoff)
determines. That environment's required checks decide the head. Any real
failure before the cut-off still blocks opening. At `self-reported`, complete
the full local run before opening; the review run's reruns there also remain
full.

For an ordinary pull request, write the body with the `pr` skill. For an
adoption pull request, use the adoption record as described below.

### Worker handoff

Before worker handoff, the location's handoff results must pass on the latest
pushed PR head; the separate-review handoff's passing-checks condition follows the factory workflow
rules' environment-performed step rule in their Run kinds section.
Required names come from pinned trusted default-branch `.github/required-checks.json`
under the `github-repository-configuration` rules, and so does the location: a
declaration naming `Runner checks` means `runner`, one naming `Review rerun`
means `self-reported`, and any other means `github`. No run reads the
selection. Each location runs the required command, and the handoff needs:

- `github`: the required hosted check results on that head.
- `runner`: the runner's `Runner checks` and `PR metadata` statuses on that head.
- `self-reported`: the worker's own result of the required command on that
  head, plus `PR metadata` from the PR metadata entry point, run after the last
  body edit. The handoff never waits on `Review rerun`, and the worker never
  posts it. The Delivery subsection states that the checks are self-reported,
  with the full head SHA, the command and its outcome.

A head change invalidates earlier evidence. Run-performed gates reject pending,
missing, failing, unavailable or unrun results. Unavailable Actions cannot
substitute a local pass for configured runner results. Fix and revalidate or
follow blocked/failure delivery rules, naming checks and reasons. Add no timeout,
fallback or bypass.

Record the full head SHA, trusted declaration revision, location, required command,
names and outcomes in the body's Evidence section as its `### Delivery`
subsection, under the comment rules'
[delivery records](.repo-standards/rules/comments.md#delivery-records), and
keep it current on each push. Draft-to-separate-review and no-review handoffs
both retain review/merge ownership and gates.

Self-reported success requires the independent review run, another agent and
sandbox, to rerun the same command on the current head before merging, and on
every head pushed during delivery, as the `review` skill does; only that run
posts `Review rerun`. The worker report cannot replace that rerun or clear
designated owner review.

### Adoption pull requests

An adoption pull request holds only one completed Repository Standards adoption or
update run. Record the pinned
`.repo-standards/runtime/node_modules/.bin/repo-standards status` ready-to-commit
verdict before committing. Otherwise finish or recover with `repo-standards adopt`,
using the pinned runtime once a run starts. An empty recorded change set can
remain ready after committing; later readiness never replaces pre-commit evidence.

Title it `chore: adopt <source> <version> with CLI <version>`, using the
source URL's repository name and versions from the record's Selection table.
An adoption is not breaking unless the maintainer judges it so.

Start its body with the complete `status --summary` output, byte for byte,
including its `# Repository Standards adoption record` heading and optional
sections. For a breaking (`!`) title, append Impact and Migration sections
if absent. Then optionally append one `## Related issue` section outside the
byte-preserved record, using the ordinary closing or partial-work reference.
Squash with the complete PR body, including that relationship.
Post one check-outcomes comment with the repository's own
validation outcomes, confirmation of the recorded ready-to-commit verdict, and
out-of-scope notes and opened issue links under the
[findings rule](#findings).
Write the check-outcomes comment under the [comment rules](.repo-standards/rules/comments.md).

The Repository Standards update action uses `chore!:` titles and includes
Impact and Migration sections for major advances and breaking `0.x` minor
advances of either pin.

For issues an adoption or update run opens, use these target repositories:

- For the standards source's guidance, discovery, checks, fixes, installed
  files, or drafter, use the source repository identified by the source URL in
  the adoption record's Selection.
- For the Repository Standards CLI and its `adopt` command, use
  `lutzseverino/repo-standards`.

### Merging

Before delivery, read applicable installed rules for merge ownership and
owner review. When they assign the merge to another agent, the worker records
the prescribed handoff in the body's Delivery subsection and stops without
merging. The designated merging agent resumes delivery from that subsection,
enforcing those rules on the current head alongside the conditions below.

Merge a pull request once every required check passes on its latest head and
every review thread is answered with its fix or a reasoned decline under the
[comment rules](.repo-standards/rules/comments.md). By the location the
[worker handoff](#worker-handoff) tells, merge needs: at `github`, the hosted
checks; at `runner`, `Runner checks` and `PR metadata`; at `self-reported`, the
review run's `Review rerun` plus `PR metadata`. Only merge requires
`Review rerun`. Checks must include the current default branch
under GitHub enforcement wherever available; proven private-plan limitations
require immediate merging-agent verification with the accepted concurrent-base race. The
`github-repository-configuration` rules define freshness, passing checks and
reviewer policy.
Squash-merge pull requests into their base branch, passing the subject
`<title> (#<number>)` and the current PR body explicitly, with the body passed
byte for byte through a file or stdin. GitHub's default squash message must
never apply, because it can add co-author trailers. Preserve issue references
and breaking-change explanations in the final message.

Fix a review finding about a defect in what the change is responsible for.
Decline a finding that does not hold. A real finding may also be declined when
it is outside the change's ticket or scope; when it guards a rule another layer
owns, such as by duplicating that layer's validation; or when it guards against
the owner misconfiguring files only the owner writes, or a component corrupting
state it owns itself, which lie outside the threat model. Answer a decline with
its reason in its review thread under the [comment rules](.repo-standards/rules/comments.md). Note real findings declined because they
are outside the change's ticket or scope, or because another layer owns the
rule they guard, under the [findings rule](#findings). Do not note findings
declined because they do not hold or lie outside the threat model.

## Credentials

Use only supplied credentials. Never look for, test or use another identity,
including tokens, CLI logins, environment variables, connectors, apps or the
agent provider's own login. Searching, such as listing credential variables or
probing other `gh` configurations, counts as looking. Never retry a
permission-refused call; both cases below retain these bans.

A refused write, such as a push or merge, stops the run with an owner handoff,
as does a refused read the work depends on. The work depends on a read when
any step the run must complete uses its result: implementation contracts,
issues and blockers; check, review, readiness and merge gate evidence,
including branch protection and rulesets; state behind writes; and every read
made by scripts the run's skill directs. A read the run cannot show to be
unneeded counts as one the work depends on.

A refused read the work does not depend on ends no run: continue without its
result, never repeat it. Record its method, endpoint, platform refusal message
and what could not be learned in the final report (factory run result) and any
worker handoff, without tokens or credential values. Add no comment occasion;
keep this record out of the internal review template.

## Owner questions

Contributors route questions to the responsible decision maker under the [planning rules](.repo-standards/rules/planning.md#owner-questions).

## Comments

Every rule about what agents post on issues and pull requests, on any account,
lives in the installed [comment rules](.repo-standards/rules/comments.md).
