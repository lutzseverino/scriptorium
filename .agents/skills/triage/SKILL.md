---
name: triage
description: Use when asked to triage filed issues or PRs, assigned triage, or called by another skill. Includes factory triage and exact-revision acceptance.
disable-model-invocation: false
---

Prepare a filed request for implementation or identify what holds it up.
For a factory run with a result path, follow [Factory triage](FACTORY.md)
only. For `triage accept <issue>`, start at [Accept mode](ACCEPT.md).

## What needs attention

Resolve numbers and PR scope from `docs/agents/issue-tracker.md`. If missing,
ask the orchestrator which tracker and limit triage to issues. Map labels
through `docs/agents/triage-labels.md`.

Without a target, list open requests in three groups, oldest first, with
counts and a line per item. Include external PRs where enabled, marking
`[issue]` or `[PR]`. A named PR qualifies regardless of author.

1. Unlabeled requests.
2. Requests in `state:triage`.
3. Requests waiting on reporter, grill or owner with reporter activity or
   a decision since the last triage notes.

Return the list for selection. Flag conflicting states or unusual transitions
to the orchestrator before changing them.

For hand triage, send direct specifications and tickets straight to
[acceptance](ACCEPT.md). For intake, choose the [path](#hand-triage) by
uncertainty, then gather facts. Revisit the path when evidence changes.

## Gather context

Read the whole issue or PR, including discussion, labels, author, dates and
diff. On resumption check answers against the last notes. Surface matching
rejections in `.out-of-scope/*.md` by concept. Check the code, applicable
rules, glossary, linked issues and dated decisions behind relevant ADRs.
Pass any reservation of owner review and its dated source to the writer.

For either path, do both checks before proposing an outcome.

1. Search for an existing implementation by concept. Record where you looked.
2. Reproduce a bug from the reporter's steps. For a PR, check out the diff
   and run relevant tests. Record confirmation with its code path, failure
   or missing detail. If a bug lacks detail or won't reproduce, also search
   the changelog, release notes and usage docs for the symptom before asking.

For any proposed fix, including question options and notes, apply the first
two steps of the [Ownership check](../codebase-design/OWNERSHIP.md).

## Hand triage

Post through `comment`. Explain category, priority, path and state. Apply
intake labels unless assigned only to gather facts or write. Use
`priority:high` for security, data loss or a broken default branch and
`priority:low` for the rest. Keep a priority a person set. If verification fails or facts are missing, go to
[Waiting and closing](#waiting-and-closing).

- **Code-bound** means the expected result is clear and facts settle the
  rest. Once verified, publish an [Agent Brief](AGENT-BRIEF.md).
- **Intent-bound** includes bugs whose fix would choose policy. Gather
  current behavior, constraints, dated decisions, options and costs before
  writing. Apply the [inference test](#inference-test). If that settles every
  choice, publish the brief. Otherwise return numbered questions with the
  facts to your caller. Once settled, publish a brief. For specifications and tickets, check the
  split, copied decisions, native links and test evidence.

The writer stops after returning links and evidence for independent
[acceptance](ACCEPT.md) of each revision, including amendments.

### Inference test

Infer an answer only from a dated approved goal, a recorded owner decision or
the owner's quoted words, when it stays within the goal and scope and is
reversible within the work. Never infer a lasting default, limit, timeout or
fallback, a public name or a breaking change. List each inference with its
citation under **Inferred intent**, for veto.

## Waiting and closing

- `state:reporter` for facts only an outside reporter holds. Use the
  [reporter template](#reporter-template).
- `state:grill` for unresolved intent. Send the facts and questions to the
  orchestrator. For other owner-only answers or work, include a recommendation
  and set `state:owner`.
- `state:triage` for continuing evaluation. For an answered stop follow its
  named action. A changed contract needs a separate writer and fresh acceptance.
- `state:carried` when a record or ticket settles the request. Link it and
  explain how. Leave work carried by an open ticket for its PR to close.
- For `wontfix`, explain the reason before closing. Link existing code for
  work already implemented. Only rejected enhancements, including PRs, get
  a record. Write and cite `.out-of-scope/<kebab-case-concept>.md` with the
  decision, durable reason and issue link under **Prior requests**.
  Append to a confirmed match. If the owner reverses it, update or remove
  the record and resume triage without reopening old issues.

An explicit owner state change counts as their review. Confirm the actions
and skip the grill. For readiness, follow [Grant readiness](ACCEPT.md#grant-readiness)
at the current notice. If intake lacks a brief, have the orchestrator
check whether the owner wants one written.

### Reporter template

In the summary or separate question, include `## Triage Notes` with
**What we've established so far:** resolved points, reproduction on current
code and any recorded fix or documented behavior with its version. Under
**What we still need from you (@reporter):** ask for the missing facts,
including version and steps that distinguish the report from a known fix
or documented use.

## Publication mode

Before publishing or accepting, check the validator's mode and selected
source. `.github/issue-contracts.json` on the default branch names the mode.
If it's confirmed absent, the mode is `prepared` and the brief is a comment.
Follow the selected source even if that contract is invalid. Recognize direct specifications and tickets by body, regardless of category.
Hold publication and readiness for unknown mode, missing proof or missing
or ambiguous original input. For body conversion capture proof first and
preserve one verbatim `## Original request` at the end. Keep questions and
research outside the contract.

## Review a contract

Judge the design first. Does it solve the requested problem? Challenge the
approach, including the whole direction if warranted. Check scope, adjacent
exclusions, alternatives, granularity, dependencies, test seams and the
[Ownership check](../codebase-design/OWNERSHIP.md), including the claimed
triggers, Value owner, consumers, reversibility and costs.

Then check correctness for situations someone will realistically meet.
Trace claims to the issue, code or reproduction. Spot-check the decisive
claim and run every named read-only live check. Verify
[inputs and decisions](AGENT-BRIEF.md#inputs-and-decisions) for every
contract. Reject private references in place of copied decisions.
Check that acceptance criteria are concrete and independently testable,
including live evidence under the contribution guide's Implementation contracts.
Name missing inputs and unresolved intent, including choices disguised as
implementation details. Meet written requirements or flag them for the
orchestrator to raise with the owner.

For a direct contract check its form and the exact notice's footprint. Include
any refusal and each named correction in the findings and withhold readiness.
An unknown footprint alone needs no correction.
