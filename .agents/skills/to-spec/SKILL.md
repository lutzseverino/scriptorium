---
name: to-spec
description: Use when asked or assigned to publish a specification, or called by another skill to publish one.
disable-model-invocation: false
---

Turn the agreed conversation into one specification. Reuse decisions without
interviewing the owner again.

1. Resolve the tracker and labels from `docs/agents/issue-tracker.md` and
   `docs/agents/triage-labels.md`. Default to canonical roles. Ask where to
   publish if still unclear.
2. Check unfamiliar code and the reasons in relevant ADRs against the goal.
   Use the glossary. Reuse dated test decisions and plan approval. Gather
   missing facts and show where to test external behavior. Prefer the fewest,
   highest existing seams, ideally one. Propose new seams as high as possible.
   Decide open choices and mark them as yours. Return any only the owner can answer.
3. Publish the specification in its own issue body where most work lives. For
   an amendment revise that body from the new decisions. Follow the tracker
   form and end the body as `comment` says. It needs neither a brief nor
   category labels.
4. On each open issue it supersedes, comment with a link to it and a line
   reading `Fate: closed as superseded`, `Fate: rescoped` or
   `Fate: kept, <reason>`. Close the first kind.
5. Return the link, exact revision and evidence for the facts and test seams
   to the caller for splitting and independent acceptance. Pass amendments
   on for delta tickets only.

## Specification

Use these sections. Copy each relied-on decision with date and quoted words.
Include the three footprint lines, naming replaced ADRs and issues and
separating durable surfaces with semicolons. Omit paths and code except
a precise decision from a prototype. Credit the prototype and trim the
snippet to that decision.

```markdown
## Problem Statement

Who faces what problem, from their perspective.

## Solution

What changes for them.

## User Stories

1. As an <actor>, I want <capability>, so that <benefit>.
2. Continue through every feature and outcome.

## Implementation Decisions

Agreed modules, interfaces, schemas, API contracts and interactions.

Supersedes: none
Adds: none
Deletes: none

## Testing Decisions

Observable behavior, modules under test, test seams and similar existing tests.

## Out of Scope

Explicit exclusions or None.

## Further Notes

Supporting references.
```
