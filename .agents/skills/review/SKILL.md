---
name: review
description: Give independent advice on the design and correctness of a proposal, unfinished work or a completed change.
---

Review only work you did not write. If you wrote it, ask the caller for
another reviewer. Return one assessment to the caller. Change nothing,
post nothing and stop there.

Read the goal, applicable rules, selected contract and recorded decisions.
For a proposal or unfinished work, judge what exists and distinguish planned
work from omissions. When there are commits, pin the base and head SHAs, find their
merge-base and read the diff from there. For that diff run from the repository root

```sh
node <this skill's directory>/ownership-facts.mjs <merge-base-sha> <head-sha>
```

Use Git with `check-attr --source` support. Exit 0 gives JSON evidence.
On exit 1 report the error and have the caller resolve it before retrying.

**Design first.** What would you build from scratch to meet this goal?
Consider an entirely different approach. Explain what it would remove and
why that matters. If the design holds, say why. Apply the
[Ownership check](../codebase-design/OWNERSHIP.md) with the available facts.

**Correctness second.** Identify unmet written requirements and faults
someone will realistically encounter. Give the governing text, exact place,
reproduction and expected result for each. Check the contract against its
issue and decisions when supplied. Separate suggestions from defects.

Give both conclusions yourself. **Standards** covers repository rules and
ownership. **Spec** covers the contract, acceptance criteria and required
tests. Identify the criterion for each finding or say `Criterion: none`.
Respect a narrower scope supplied for a follow-up check.
