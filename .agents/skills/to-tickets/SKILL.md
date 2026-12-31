---
name: to-tickets
description: Use when asked or assigned to split a plan into tickets, or called by another skill to publish the split and its native links.
disable-model-invocation: false
---

Split the plan into tickets that can each merge with passing checks.
Publish blockers first and return the contracts for independent review.

## Gather context

Read the plan or conversation and fetch referenced issues with their
discussion.
For a grill missing its specification, call `to-spec` first. For an amendment,
take only the revised specification's delta and update affected contracts
and native links.

Check unfamiliar code, glossary terms and reasons behind relevant ADRs.
Reuse dated answers and plan approval. Decide open choices and mark them as yours. Return any only the owner can answer.

## Draft the split

Put preparatory refactors first. Each ordinary ticket cuts one demonstrable
path through the relevant layers and tests and fits one fresh context.

- **Wide refactor** where no vertical slice can pass alone. Add the new form
  alongside the old. Block each migration batch on that expansion. Group
  callers by impact, combining batches that cannot pass separately. Block
  removal of the old form on every migration.
- For **deepening** under the `codebase-design` skill, state the structural
  outcome and `Behaviour changes: none` or list each change. Write one
  criterion naming a type, parameter or function that must disappear.
  Include durable removals in `Deletes:`.
  Replace shallow-module tests. Keep external assertions unchanged except
  for listed behavior changes.
- When a **cross-repository switch** could break a deployed producer,
  consumer or host, give each release, adoption, host step and recovery
  its own ticket where owned. Prerequisites block the switch, which
  blocks steps only possible afterwards. Keep host and access details in
  owner setup. Show who can deliver each step in every intervening deployed
  state, checking base-branch merge tooling, ready contracts and results,
  and installed versions. Later activation changes need an amendment.
- **Live evidence** follows Implementation contracts in the contribution
  guide. In the split case block live acceptance on the source, require
  recorded evidence and link the ticket from the source PR without closing it.
- **UI, visual or icon work** takes the
  [design acceptance criteria](../triage/AGENT-BRIEF.md#design-acceptance-criteria).

Keep blockers acyclic. Include real prerequisites and put a ticket declaring
a surface in `Deletes:` ahead of tickets editing it. Serialize overlapping
writes only for the same authored passage or shared list, table or registry.
Name it in **Blocked by**. Different passages in one file can proceed together.

Present a numbered split with title, blockers and what each delivers.
Supply evidence for size, dependencies, independent merges and test seams.
Flag facts still needing verification for review.

## Publish

Resolve destination and labels from `docs/agents/issue-tracker.md` and
`docs/agents/triage-labels.md`. Default to canonical roles. Ask if local
versus hosted remains unclear. Copy relied-on decisions, dates and quotes
into each contract. Omit paths and code except precise excerpts credited
to a prototype.

### Hosted tracker

Follow the ticket form and end each body as `comment` says. Publish one issue
body per ticket in its responsible repository. Fill in the three footprint lines with superseded ADRs and issues
and durable surfaces separated by semicolons.

```markdown
## Parent

Link to the specification. Omit this section for a standalone ticket.

## What to build

End-to-end behavior from the user's perspective or the deepening outcome.

Supersedes: none
Adds: none
Deletes: none

## Acceptance criteria

- [ ] Independently verifiable outcome.

## Blocked by

Blocker references and overlap reasons or "None (readiness still required)".
```

As each issue opens, link it as a native sub-issue of the one specification
and add a native blocking relationship for each prerequisite, passing the
blocker's numeric database ID as `issue_id`. Check each response. Body references alone establish neither link. On failure stop
publication immediately and report the exact missing relationship and
platform error.

### Local tracker

Number from 01 in dependency order. Write one file per ticket at
`.scratch/<feature-slug>/issues/<NN>-<slug>.md`.

```markdown
# <NN>: <Ticket title>

**What to build:** End-to-end behavior or deepening outcome.

**Blocked by:** Numbers and titles with overlap reasons or "None (readiness still required)".

**Status:** state:triage

- [ ] Independently verifiable outcome.
```

## Handoff

Return exact contracts and native-link responses for independent acceptance
with `triage`, including the parent's after linking and any edited contract's. Keep the parent open. Only ready tickets with closed
blockers can start. Track progress in PRs, comments and sub-issue states.
