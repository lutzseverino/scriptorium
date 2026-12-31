---
name: improve-codebase-architecture
description: Use when the owner asks for architecture improvements or a brief assigns an architecture review. Find and rank opportunities to deepen modules.
disable-model-invocation: false
---

Find where a smaller interface would make the next change easier to make
and test. Use `codebase-design` for the vocabulary, deletion test and
dependency categories.

## Assigned review

When a brief assigns this review, explore and rank as below, return the
candidates in Markdown and stop. Skip the HTML report and grill.

## Process

### Explore

Take the direction the owner gave. For **Ownership**, look for misplaced
values, new kinds of configuration and surprising file locations. Give the
exploring agent the [Ownership check](../codebase-design/OWNERSHIP.md)
and use its decision routes.

With no direction, walk back through `git log --oneline` and start in
areas that change repeatedly. Widen the search if changes are scattered.
Read the relevant glossary and ADRs before exploring those areas.

Send an agent to follow real changes and calls through the code. Where
does one concept take several files to understand? Which modules pass
work through or force callers to know their internals? Look for tests
that exercise extracted functions while missing bugs in the way callers
combine them. Try the deletion test on each suspected shallow module.

### Rank the candidates

Name each change in the project's domain language. Identify the files,
the friction you observed and what a deeper module would hide. Classify
its dependencies. Show what callers gain in leverage, where changes
would concentrate and what tests could now exercise through one interface.
Save interface proposals for the selected candidate.

Revisit an ADR only when the evidence warrants it. Cite the decision,
say which reasons hold and explain how the friction changes the trade-off.

Give each candidate a strength of `Strong`, `Worth exploring` or
`Speculative`. End with the change you'd make first and why.

### Show the report

Build the [HTML report](HTML-REPORT.md). Open the file for the owner with
`xdg-open <path>` on Linux, `open <path>` on macOS or `start <path>` on
Windows. Give the absolute path and say which candidate you're taking first.

### Explore the choice

For the selected candidate, settle constraints, dependencies, what belongs
behind the seam and which tests survive. For alternative
interfaces, use Design it twice in `codebase-design`.

Use `domain-modeling` as terms settle. If the owner rejects a candidate
for a lasting reason a future review would miss, offer to record that
decision in an ADR. Skip temporary objections.
