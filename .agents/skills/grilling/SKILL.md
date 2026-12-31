---
name: grilling
description: Interview the owner when they ask for a grill. Records decisions and terms, and publishes the plan on request.
---

Start only when the owner asks. Only they answer. Never play their part.

Map the choice as a **design tree**. Each decision can open new branches.
Check the reasons in relevant ADRs and dated answers against the goal,
constraints and current code. Reuse answers and approvals that still hold.
Look up missing facts yourself. While you investigate, continue on branches
that don't depend on them. Apply the `codebase-design` Ownership check.

## Rounds

The **frontier** contains only questions whose prerequisites are settled.
Ask a short numbered round with a recommendation for each question. Start
with the choices that unblock the most. Save dependent questions for later.

```
❓ **Q1** - **<question title>**: <question body, might be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>

---

❓ **Q2** - **<question title>**: <question body, might be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>
```

Record each round's answers with dates, quotes and links to decisions they
replace. Use `domain-modeling` as terms and decisions settle. For questions,
decisions and stops on issues, use `comment`.
Recompute the frontier after each round.

## Final round

When the branches are settled, show the owner one real example through the
whole design, failure included. Say how you'd prove it works and what could be
removed. Then call `review` once on the proposed design.
Bring its findings to the last round. Record what changed and which advice
was declined and why.

If the owner wants publication, include the specification repository, ticket
split, repositories, blockers, test seams and publication go-ahead in that
round. Cite any applicable recorded approval.

Keep the grill open and publish nothing while any required answer or approval
is missing. If a decision reopens, revisit its dependants and finish the
final round with the revised plan.

## Publication

When requested and approved, pass the dated decisions and quotes to
`to-spec`, then `to-tickets`. For an amendment, revise the specification
and pass only the delta to `to-tickets`. Stop on a failed native link and
report the missing relationship and error. Return links, revisions and outstanding
factual checks for independent acceptance.
