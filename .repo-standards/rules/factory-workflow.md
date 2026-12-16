# Factory workflow rules

These rules apply to all work in a repository a factory serves, including
tracker work that changes no file. The contribution guide holds the general
implementation contract, credential and pull request
requirements, and the `comments` rules hold what agents and the factory post on
issues and pull requests. The `factory` skill holds the method for handing work
to the factory, interpreting holds, delivering skipped work, and pausing or
resuming one repository.

## Canonical stages

Canonical stages are ordered below. Configured run kinds determine coverage;
uncovered stages are factory gaps.

| Stage                      | Configured factory coverage                                                                                                                                                                                                                                       | Hand skill                                                                            | Input                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Intake                     | An owner's idea enters through conversation with the orchestrating agent, then a grill unless the owner approves a shorter path. No run kind covers ideas. Filed requests enter through triage; its run covers them where enabled, within Triage run's limits.    | `triage` for filed requests; ideas stay conversation, with no launch                  | The filed issue                                                       |
| Grill                      | No run kind conducts the owner grill. Triage can gather facts and prepare questions; the decision maker answers under the planning rules.                                                                                                                         | `grill-with-docs`                                                                     | The request's issue; owner-facing, started by the orchestrating agent |
| Specification              | No run kind publishes the grill's specification; the planning rules govern publication.                                                                                                                                                                           | `to-spec`                                                                             | The grill's decision record                                           |
| Tickets                    | No run kind publishes the ticket split; retain native parent and blocking links.                                                                                                                                                                                  | `to-tickets`                                                                          | The specification issue                                               |
| Brief review and readiness | Triage accepts its own brief or a direct contract it reviewed and did not write under Triage run's exception. Other direct contracts need independent authorized acceptance of exact revisions. Plan approval remains the owner's gate; Parent readiness applies. | `triage` in accept mode                                                               | The contract's issue                                                  |
| Implement                  | Implement takes an eligible ready ticket through code and checks to a draft PR. Readiness never bypasses blockers.                                                                                                                                                | `implement`                                                                           | The ticket issue                                                      |
| Review                     | Configured review independently reviews the implemented draft and handles findings under Run kinds.                                                                                                                                                               | `review`                                                                              | The pull request                                                      |
| Merge                      | Configured review delivers through merge; otherwise implement follows Run kinds' delivery route. Skipped work retains separate merge ownership.                                                                                                                   | `babysit`                                                                             | The pull request                                                      |
| Release                    | No configured run kind supplies release; follow the repository's existing rules.                                                                                                                                                                                  | `release`                                                                             | The release's planning issue                                          |
| Live acceptance            | No run kind supplies live access. In the contribution guide's split case, the separately blocked live-acceptance ticket closes only on recorded live evidence, as Skipped work says.                                                                              | `implement`, under a time-bounded grant                                               | The live-acceptance issue                                             |
| Close                      | Issue closure follows the contract and Issue closure below. A merged source PR never closes its live-acceptance ticket. No run kind supplies plan closure.                                                                                                        | `improve-codebase-architecture` for architecture Close reviews; `retro` for the retro | The plan row; owner-facing                                            |

Owner grills, plan approval, independent contract acceptance outside Triage
run's direct-contract exception, and live access retain their existing gates.
The planning rules own decision rights, publication, acceptance and amendments.
Consumers reference this definition.

## Run kinds

`.scriptorium/config.json` enables run kinds under `runKinds`, mapping each to a
skill and its arguments:

- **Triage** researches one issue and ends with its Agent Brief, acceptance of
  a direct contract it reviewed, or the question that stops it, changing no
  code, as Triage run says.
- **Implement** takes a ready issue to a draft pull request.
- **Review** reviews that draft pull request as an agent that wrote none of
  it, under the `github-repository-configuration` rules' Review of an
  implemented pull request section, and delivers it to its merge.

Implement is the minimum; triage and review are optional. Without triage,
readiness comes only from a person; without review, implement delivers and
merges its own PR. Otherwise only review merges. Triage stays read-only, and
every run ends with a result the factory posts and turns into labels.
Configuration holds mechanics; execution choices follow Model selection below.

Where the run's environment states it performs a named step, the run leaves
that step to it.

## Handoffs

Runs hand off through the issue's workflow state and pull request:

1. **Trigger.** A person whose current repository role the host authorizes
   starts triage by opening the issue or applying `state:triage`; an agent on
   their account counts as that person. An outside reporter's issue waits for
   that person.
2. **Triage** ends with the grant application and its result labels, or a
   stop. Triage removes `state:triage` when it accepts its own brief or a direct
   contract it independently reviewed. Acceptance at the same revision reuses a
   kept grant.
3. **Readiness** starts implementation when the issue carries `state:ready`,
   the validator's grant matches the latest application and current observed
   source, and no workflow stop is present. The host checks these live facts;
   the validator judges grant authority under the GitHub rules' Readiness roles.
4. **Implement** ends at a draft pull request, which starts review on it.
5. **Review** ends in a merge, a hand-back to implement on the same pull
   request, a stop at an owner gate, or a `state:grill` stop for a wrong or
   ambiguous contract. When its rounds do not converge, the issue gets
   `factory:failed`.
6. **A stop** holds work until answered under Questions and stops.

## Implementation inputs

Required Agent Brief inputs must be in the repository, issue/comments or public
URLs. Before readiness, check host-originated material for secrets and quote
or attach the non-secret material on the issue; a host-only path cannot be the
sole required source. Independent acceptance checks input availability with
the other requirements; a passing structure check grants no readiness. Sandbox
access is unchanged.

## Contract publication mode

Before publishing triage, the host verifies the repository's mode and cutoff.
Read `.github/issue-contracts.json` at the destination repository's current
default-branch head, the source used by `readContractSourceConfiguration`.
Confirmed file absence means `prepared`; a failed or refused read, or an
unknown mode, holds publication. Establish the mode from that file; no
repository-variable read or other speculative source is required.
Preparation retains legacy comment publication and v1 authorization. Follow
the GitHub rules' Agent Brief section for content-selected precedence and their
Labels and Readiness roles sections for classification-only categories and
authenticated source-change grant invalidation. An explicit per-repository cutoff activates body publication and rejection of
new comment contracts together, after a bridge reader/poster is installed.
Freeze new/revised publication during complete inventory and its final re-read;
include held and skip-routed issues. Unknown mode or proof holds publication.

In body mode the read-only agent still returns its brief; the host preserves
one verbatim Original request and independently captured intake author/writer
proof, publishes the body, and posts separate immutable exact-revision
attestation evidence bound through its own authenticated `run` field.
Mutable run reports never replace contract evidence. Wait for the validator's matching body/proof notice,
then request readiness and wait for approval of that current event. Consume the
validator's verified factory-triage association; never parse a competing contract or infer
authority from an app author. Retain the exact unchanged inventoried legacy
exception indefinitely; edits move it into the body, and deletion cannot resurrect it.
In the contribution guide's split case, compatible release/adoption/host
activation and actual pickup evidence belong to their separately closing
live-acceptance ticket, never to source closure.

## Parent readiness

A parent (a specification or any issue with sub-issues) never runs; its
readiness releases its tickets, which each also need their own readiness.
Parenthood grants no contract exemption: each parent needs its own complete
content-selected contract and revision-bound readiness under the planning rules
and issue-contract validator. Category labels neither create an Agent Brief
requirement nor exempt a parent from one.

With complete sub-issue link actor history, later links preserve the parent's
readiness only when every addition at or after readiness was made by a person
the readiness policy authorizes. Bot, excluded, unauthorized, unknown or
unreadable actors, and unknown link times, hold the parent. A later authorized
link never cancels an earlier unauthorized one. Body edits and Agent Brief
revisions still require the applicable review and renewed readiness.

Platforms without that history use the latest-link-time fallback: apply the
parent's readiness after its tickets are published, and again when a ticket is
published later. Renewed readiness is valid only once the latest ticket link
appears in the parent's timeline. Readiness recorded in the same second as that
link holds the tickets. A platform reporting no link times skips the link
check; contract-review and authorization gates still apply.

## Canon label roles

The factory profile installs this policy in
`.repo-standards/rules/factory-workflow.md`. These are Repo Canon's defaults
where each role applies:

| Role            | Default                | Applicability                                                                                                                                                       |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository hold | `factory:hold`         | Open issues and PRs. The merging PR is exempt from its own hold.                                                                                                    |
| Release hold    | `factory:release-hold` | Open PRs. The merging PR is exempt from its own hold.                                                                                                               |
| Model companion | `model:`               | Readiness for implementation work in destinations with installed factory rules where the serving factory uses `state:ready`. Parents and specifications are exempt. |

Standard mappings require no repository declaration. For custom mappings or a
disabled role, the repository may supply `.github/factory-label-roles.json`.

```json
{
  "version": 1,
  "repositoryHold": "ops:hold",
  "releaseHold": false,
  "modelLabelPrefix": "llm:"
}
```

The object requires `version: 1` and accepts only the three optional role
fields shown. Each field takes a nonempty, trimmed string or `false`.
Omission uses the default where applicability has been established.
`false` disables only its role. An already inapplicable model role stays
inapplicable. The `factory-label-roles` check validates
the optional declaration during adoption and standalone checks. A supplied
malformed or unreadable declaration fails validation.

### Delivery during the transition

The R1 bridge carries this policy, its declaration check and a detector for
`.scriptorium/config.json` at a pinned destination revision. The detector
reads tree metadata only and distinguishes verified absence from a failed,
incomplete or malformed observation. R1 leaves it disconnected from
delivery. Merge still reads its holds from `.scriptorium/config.json` as
Repository and release holds describes. The readiness command still
checks for installed factory rules and uses the ready label and model prefix
from that configuration.

The switch comes after Repo Canon adopts R1. The switched commands use
effective policy from the installed factory rules at the pinned destination
default revision, plus the valid repository declaration there when supplied.
Verify agreement with the serving factory. Installed rules without this
policy, a source merge, a release version or a candidate adoption alone
cannot establish the effective policy.
[Repo Canon #1333](https://github.com/lutzseverino/repo-canon/issues/1333)

For switched merge, a destination with legacy input but without installed
factory rules needs separately established, trusted Canon hold policy that
agrees with the serving factory. Until then, merge refuses and names the
bridge adoption. In that case the model role remains inapplicable because
the factory rules are absent. When the rules are installed but lack this
policy, the switched merge and readiness commands refuse. A verified plain
destination has no applicable Canon factory policy, installed factory rules
or legacy factory input. Failed observations never establish plain status.
Both commands retain their existing contract, review, authorization and
delivery gates. Retire the detector only when supported destinations have
migrated or equivalent trusted applicability evidence replaces it.

## Model selection

The factory runs each ready ticket on its own. Whoever applies `state:ready`
to a non-parent must apply exactly one chosen `model:` label before or with
readiness, even for the host default. A parent needs no model label and chooses
none of its tickets' models.

Triage's suggestion, the accepting reviewer's label, factory triage's issue
label and every hand launch, including hand reviews, choose by the host's
Model guidance: fit first, then narrower, then cheaper. Where several models
fit, choose the one the host declares narrower than another fitting model,
otherwise the cheaper one. The host owns the fit, narrower-model and cost
information; Repo Canon supplies no model ranking or task-difficulty ladder.
The one-line model reason identifies the actual guidance used.
Model guidance states fit and cost, never provider usage.

A model without guidance is never chosen by judgment: it runs only when the
owner explicitly names it for a launch or as a configured default. When guidance
leaves the choice open, use the configured host default (`models.default`), even
if unguided, and say in the one-line model reason that guidance did not settle
the choice.

A hand launch establishes its own model authority and checks applicable
readiness, blockers, repository and owner holds, host capabilities and provider
admission gates before launching. A selected issue model is binding: run it or
wait. Status observations, including partial provider-only advice, grant no
permission to substitute a model. When a fitting provider is draining or
paused, wait, or choose another fitting model only when the launch's authority
permits that choice. Never choose an unfitting model to avoid a hold.

For model resolution, fallback, provider diversity and hand-launch limits, follow
[Scriptorium v5.0.0's model selection documentation](https://github.com/lutzseverino/scriptorium/blob/scriptorium-v5.0.0/docs/usage/host.md#model-selection)
and [model advice limits](https://github.com/lutzseverino/scriptorium/blob/scriptorium-v5.0.0/docs/usage/host.md#model-advice).

The chosen model label uses
`model:<slug>` or `model:<provider>/<slug>`, optionally followed by
`@<effort>`; create the label if the repository lacks it. A `claude-*` or
`gpt-*` slug needs no provider. Create missing model labels with color
`5319e7` and description `Factory model: <model>` where `<model>` is the label
name after `model:`. Preserve an existing repository label unchanged. Triage's
readiness command provisions the chosen label before applying readiness; a
lookup or creation failure grants no readiness. The command accepts a matching
model already on the issue and refuses zero or conflicting models for
non-parent agent readiness.

For a non-parent issue in a repository a factory serves, the triage notes after
its Agent Brief suggest one `model:` label with a one-line reason, for the
reviewer to apply or replace. The suggestion is a triage note, not a field of
the brief. An orchestrating agent that accepts the brief is that reviewer: it
chooses the label itself, weighing the suggestion, and the research run that
suggested it applies no label. The factory's triage run chooses its own, as
Triage run says.

## Triage run

Factory triage uses `triage` on one issue, without an orchestrating agent,
workbench or decision inbox. It only reads: no posts, labels, pushes or fixes.
Its result asks the factory to post its brief, question or cited carrier and
apply its chosen labels, never a `gate:` label.

It applies the planning rules' inference test with sources recorded only
in the repository: its ADRs, its glossary, and linked issues and their
decisions, each cited with its date. The brief's triage notes list every
inferred answer for veto, in place of the orchestrating agent's
report. Every other intent question, and any it is unsure of, moves the issue
to `state:grill` with the facts gathered and the open questions. A fact only
an outside reporter holds moves it to `state:reporter`, and one only the owner
holds to `state:owner`, each with its question. A disposition no record
settles takes the planning rules' Decision rights route. When the records settle it, the run asks for
`state:carried`, citing the carrier: the change on the default branch, the
duplicate, the ticket whose pull request closes it, or a past rejection the
request adds nothing to. A request that brings a new argument against a
rejection stays `state:owner`. For an intake request,
a bug report, feature request or triaged request, the result reports its
classification through `type:` metadata. Missing, multiple or mismatched labels
never hold its notice, validation or readiness; the host need not repair them
to publish a valid contract. A directly authored specification or implementation
ticket needs no category label under the contribution guide's Implementation
contracts rule, so a run on one asks for no `type:` label in any outcome.

A brief it writes with no open question it accepts, as the GitHub rules'
Readiness roles allow, asking for `state:ready` with the labels readiness
needs: one `model:` label it chooses under Model selection, any
`factory:skip` that Skipped work requires, and a `priority:` label as the
GitHub rules' Labels section says.

A directly authored specification or implementation ticket, recognized from
its body content regardless of category labels, gets no Agent Brief. The run
reviews the revision the validator's current notice names, as `triage`'s accept mode
reviews a direct contract. A body that holds and that this run did not write
is accepted at that exact `sha256:` revision, as the GitHub rules' Readiness
roles exception allows: the result asks the host for acceptance with
`state:ready`, the labels a brief it accepts asks for, and the review's
findings. A run that wrote the issue refuses acceptance and stops in
`state:owner`, naming `state:triage` for an independent run to review it.
A body that needs correction stops in `state:owner`, naming
the correction a separate writer makes before the issue returns to
`state:triage`, as the planning rules' Owner questions section says. An
open intent question stops in `state:grill` for the decision maker selected by
the planning rules' Decision rights. Without a notice naming the
revision, the run stops in `state:owner` and says the notice is missing.

## Gates

An owner gate holds work only for what the owner alone can do: a credential or
grant only the owner holds, a blocker the owner tracks, or a `gate:` label. The
owner, or a grill at the owner's request, sets a `gate:` label before the work;
triage never sets one. A contract that designates owner review under the
`github-repository-configuration` rules' Designated owner review section gets
`gate:owner-review` with its readiness. A taste call in copy, UI or look is
the owner's intent, which a grill settles before the work under the
planning rules' Triage section, never a gate.

A gate wait, its action comment and clearance follow the
`github-repository-configuration` rules' Delivery gates. No merge is manual;
an agent always merges.

A genuine owner question before or during a gate wait keeps its separate
workflow stop under Questions and stops. Gate clearance neither clears that
stop nor answers the question. Owner-wait views include open gates on ready
PRs and their issues alongside question stops.

Skipped work whose live steps need host access stays gated on the
maintainer's grant, as Skipped work says.

## State labels

Factory-profile setup provisions and verifies these labels:

| Label                  | Color    | Description                                                |
| ---------------------- | -------- | ---------------------------------------------------------- |
| `gate:owner-review`    | `e99695` | Waits on the owner's review before its pull request merges |
| `gate:major-release`   | `e99695` | Waits on the owner's go-ahead for a major release          |
| `factory:running`      | `0052cc` | Waits on the factory run that holds it                     |
| `factory:paused`       | `c5def5` | Waits on the factory to resume the run it paused           |
| `factory:failed`       | `b60205` | Waits on a person to deal with the failed run              |
| `factory:skip`         | `c5def5` | Ready agent work the factory must not pick up              |
| `factory:release-hold` | `c5def5` | Hold other merges while a release PR is open               |
| `factory:hold`         | `c5def5` | Pause factory pickups and other merges in this repository  |

Standard-profile setup provisions none. `.scriptorium/config.json` names every
factory-read/written label by role. Only the factory sets `factory:running`,
`factory:paused` and `factory:failed`, creating any missing ones. Running marks
an issue a run holds; paused means the factory resumes its own paused run, so
nobody removes it by hand. After fixing a failure's cause, remove
`factory:failed` to request a retry, subject to pickup gates, never a resumption.
Skip and hold labels follow Skipped work and Repository and release holds.

`state:owner` is for an answer, an account, a credential or a grant only the
owner has. Gate-only waits use Gates instead.

`state:carried` means another record or ticket carries the request's fate, and
the factory leaves it; it mentions nobody. The orchestrating agent closes a
carried request whose carrier is done, as an issue verified as done. A request
carried by open work stays carried until that work's pull request closes it.
Removing `state:carried` starts nothing.

## Skipped work

Agent work the factory must not pick up gets `state:ready`, one `model:` label
and `factory:skip`, applied together: work that edits `.github/workflows/`, or
work whose live steps need host access the maintainer grants. A directly
launched worker performs the agent work, including the source changes; host
access gates only the live host steps and does not designate owner review of
the source PR. In the contribution guide's split case, a live-acceptance
ticket, blocked by its source ticket, takes this route and closes only on its
recorded live acceptance; a merge never closes it. The orchestrating agent
that asked the maintainer for a time-bounded host access grant owns it and
records the workers using it. Workers never end a grant: it ends when the last
of them reports back, or at its own time bound. Whoever applies `factory:skip`
creates it if the repository lacks it, as for `model:` labels; the factory
never creates or removes it.

The implementing worker applies configured `labels.skip` to every PR it opens
for skip-labelled work as part of opening the PR. A PR linking or closing a
skipped issue, whether with `Closes #N` or `Part of #N`, still needs its own
label; issue references convey no skip inheritance. Keep that label on the
open PR throughout hand delivery, including waits and resumed work. The worker
verifies the PR's actual label before recording a completed handoff; the
orchestrating agent verifies it before accepting that handoff or continuing
hand delivery. A missing label leaves the handoff incomplete until corrected
and verified on the PR.

For every skip-labelled PR and every PR opened by a directly launched worker,
including a PR without a skip label, the implementing worker delivers an open PR
and hands it to the orchestrating agent without merging. Worker completion is
the recorded PR handoff, the body's delivery record under the `comments` rules; the issue
stays open until delivery finishes. The orchestrating agent continues `babysit`
and owns the merge under the contribution guide and applicable review rules.

Apply the `github-repository-configuration` rules' Designated owner review gate
for designation, provenance and current-head approval. The skip marker alone
requires no owner review. While a designated PR waits for that approval, its
issue keeps `factory:skip` and the PR stays open. If a live `gate:` label
holds delivery, use Gates and preserve the issue's existing workflow state.
Without a live gate, missing approval takes the planning rules' owner-question
handoff in `state:owner`, including a designation recorded only in the handoff
or renewed approval after a head change. No agent adds a gate to avoid that
question route. Once current-head approval is verified and recorded, all
applicable gates are cleared and any question stop is answered under Questions
and stops, the orchestrating agent resumes `babysit` on the same PR.
Every head change requires renewed current-head approval, taking the live-gate
or question route on the new head.

An owner question on skipped work keeps `factory:skip` and the question's
workflow state while unanswered, and the worker or merging agent stops under
the planning rules' owner-question handoff. Once the issue is back in
`state:ready`, as Questions and stops says, the orchestrating agent resumes or
relaunches the worker, or continues the same open PR from its handoff. This is
not a factory retry and needs no factory pickup.

## Repository and release holds

While any open issue or PR carries configured `labels.hold`, that repository
pauses new pickups and merges; started runs finish without merging.

An expedited change carries the hold on its PR until merge or closure. Transfer
an issue's hold to that PR before merge, labelling the PR before removing the
issue label. Only the merging PR is exempt from its own hold; other labelled
open issues/PRs still hold it. A held repository claims and launches nothing:
new expedited work uses a direct worker or the orchestrating agent outside
factory pickup. An open factory PR may carry the hold and finish through its
exempt merge relaunch.

Babysit's merge check enforces the repository hold as well as the release hold
immediately before merging, including when a hold appears mid-run. For the
repository hold it counts open issues and PRs; the release hold counts open
PRs only. Its hold exit leaves the PR open; a hold is not an owner handoff.

### Release holds

Every factory-repository release PR carries configured `labels.releaseHold`
from opening until merge or closure, holding other PRs' merges. Babysit checks
immediately before every merge write, including mid-run release openings,
orchestrator recovery and handed-off worker PRs. The labelled PR is exempt
from its own hold; merges outside babysit are unaffected by its check.

Through R1, babysit reads the hold configuration from the destination default
branch at the same pinned revision as trusted review configuration. Proposed
PR changes cannot remove their own hold. A missing configuration or label key
adds no corresponding hold. Unreadable or invalid configuration permits no
merge. The check accepts configuration versions 1, 2 and 3.

## External review of factory pull requests

Before requesting or waiting for external review, including after fixes,
rebases, retries and resumed runs, apply optional repository-owned
`.github/factory-review-policy.json` from the pinned destination default-branch
commit under the `github-repository-configuration` rules' trusted review
configuration. Installed `babysit` request/wait commands implement it. Absence
keeps configured reviewer behavior without an owner question; the host never
chooses the repository's reviewer policy.

A policy skip preserves required checks and their waits, internal Standards and
Spec reviews defined by the `github-repository-configuration` rules' Internal
Standards and Spec reviews section, merge authorization, and handling of
findings that arrive. Those rules hold the skip outcome, and the `comments`
rules' Reviews section holds the internal review; the contribution guide's
supplied-credential restrictions still apply.

## Questions and stops

When an agent needs an answer only the owner can give, it follows the
planning rules' owner-question handoff and moves the issue's workflow
state to whoever must answer: `state:owner` for the owner's answer,
`state:grill` for the owner's intent, or `state:reporter` for a fact only its
outside reporter holds. A factory run asks for that state in its run result.
Work without an issue uses no state label.

A person answers a stop by removing its label, swapping it for
`state:triage` or `state:carried`, or closing the issue. Each stop names the
applicable action:

- Removing the stop at the unchanged contract lets a still-current grant
  resume the same work and pull request. The factory uses live labels and
  waits for a current source observation. If the answer changes the selected
  source, the new revision needs its validator notice, independent review and
  a new grant. Skipped work resumes as Skipped work says.
- Swapping to `state:triage` starts triage again, including beside a kept grant.
- Swapping to `state:carried` holds the request under State labels.
- Closing ends open-issue work. The validator leaves workflow and factory labels
  with their writers.

An authorized person removes or swaps `state:grill` after the grill settles
the decision. The reporter provides their fact on the issue and the responder
clears or swaps `state:reporter` through the same actions.

An agent that stops without a pull request and without a `state:` stop posts a
stop note on the issue under the `comments` rules.

## Issue closure

When a merged PR's body has an actual closing reference to its still-open
issue, the factory closes the issue and clears its factory state instead of
failing the run. A branch-name match alone grants no authority to close it:
a merged PR without that closing reference that leaves the issue open still
fails the run for good, without a retry. The contribution guide holds the
issue-closing obligations.
