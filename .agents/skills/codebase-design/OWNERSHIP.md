# Ownership check

For every proposed fix, take these two steps even if no trigger applies.

1. For a workflow or factory problem, lead with a fix code or CI can check.
   An explicit signal can be worth a manual step. Prompt or skill edits
   and delays to let things settle never qualify as the primary fix.
2. If a patch would hide a design problem, name the refactor and prefer
   it or explain why you chose the patch.

## Triggers

Check the change against the contract and authorised scope. Use the
project glossary's terms for Value owner, Ownership check and Deferred
seam where present.

1. Modifying or forking vendored or third-party code.
2. Adding a configuration kind or a new place a value lives.
3. Adding a second or third variant.
4. Crossing repositories, products or hosts, or tying their releases together.
5. Placing a file where the standard layout wouldn't lead an agent.

With none, record just `No trigger`. Otherwise name the triggers. For each
value, record its **Value owner**, current and likely consumers, how hard
the choice is to reverse and two costs, each **S/M/L**. What does it cost
now? What does it cost to carry?

The **Value owner** is the one party that chooses the value. Keep it
only in that party's file. The standard chooses what applies to every
repository, the repository its policy, the host its capabilities and
defaults, and the issue its choice through a label. The code that reads
a file can own the schema and check while another party owns the values.

## Choose a route

- For a reversible choice with one consumer, take the cheapest path and
  defer the seam.
- For a hard-to-reverse choice or a second consumer, wrap.
- At a third consumer or across repositories, propose extraction in its
  own ticket for the owner to decide. This covers code and configuration.
  Copied decision text is exempt.

An author can take the better design immediately when they show **S**
cost now and lower carrying cost and the reviewer accepts that case
during the existing brief or code review.

## Deferred seams and touched code

Record a **Deferred seam** in one line beside the code where it would
go. Update the count when adding a consumer. Keep evidence in a friction
log if needed and the count in the code alone. Use an ADR only if the
deferral itself is hard to reverse.

```text
Seam (deferred): <what varies>; consumers: <n>; extract at 3.
```

For an existing problem in touched code, take the first applicable route.

1. Fix it at **S** cost in files already being edited if behaviour stays
   the same. Give the cleanup its own line in the PR body.
2. Note a seam the change can defer or update its count. At three, propose
   extraction.
3. Follow Findings in `CONTRIBUTING.md`.

This allowance leaves factory authority and ticket scope unchanged. In
review, check the route taken and judge the work against its contract.

## Disagreeing with a recorded contract

For a **one-way door** you judge wrong, stop and ask with the triggers and
costs through `comment` (`state:grill`). For a **two-way door**, implement
the contract and record a deferred seam or finding.

## Worked examples

**A repository wants a different model.** Adding its preference to the
standard's configuration would give it to every adopter. Triggers 2 and
4 apply. The host chooses available models and defaults. The repository
chooses preferences and fallback policy. The issue selects a model by
label. The factory checks the policy file.

Triage, implementation and review consume the choice. Other repositories
may follow. Moving values after adoption is costly to reverse. Estimate
**M** now, **L** to carry the misplaced value and **S** to carry the
split. Wrap the lookup. Within host capabilities, try the issue choice,
then repository policy, then the host default. Propose extraction across
repositories separately.

**One screen needs a different vendored button.** Trigger 1 applies.
Upstream supplies the button and the repository chooses the styling.
One screen uses it and another is likely. Both a source edit and a local
wrapper are reversible and cost **S** now. Reapplying edits on updates
costs **M** to carry. The wrapper costs **S**. That gives the reviewer a
reason to accept a wrapper now. Defer a shared package and record one
consumer beside the wrapper.
