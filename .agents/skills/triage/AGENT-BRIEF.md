# Agent Brief

Describe the change to build or, for a PR, what remains to finish or fix.
Follow [Publication mode](SKILL.md#publication-mode).

## Inputs and decisions

Verify every required input is available in the repository, issue, discussion
or public URLs. Check host material for secrets before posting its non-secret
content on the issue. Copy decisions with dates and quoted words. Cite the
repository record, never a private workbench, host path or instruction.

State settled behavior, including inferred answers. Leave implementation
choices open. Name durable interfaces, types, signatures and config shapes
instead of paths or line numbers. Keep the summary and each list item to one
sentence and current and desired behavior to three sentences each.

## Writing a brief

Name adjacent work under **Out of scope**. In **Seams**, record the
[Ownership check](../codebase-design/OWNERSHIP.md) result, either
`No trigger` or the triggered analysis and chosen default or accepted
override. If the check is missing, stop before writing or accepting.
For live evidence follow Implementation contracts in
the contribution guide. If split, block the live-acceptance ticket on the
source and link it from the source PR without closing it. State any reserved owner review before merge in the contract and
keep the dated source in notes.

## Design acceptance criteria

For UI, visual and icon work include these outcomes for PR review.

- Before building, a token plan records a small color set, type roles,
  layout sketch and design principles.
- A self-review names generic design tells of its own choosing and gives
  a verdict on each.
- Built screens have screenshots and a critique before review.
- Icon work has a vector master judged against a named reference icon of
  the same family.

## Brief and notes

Choose `bug` or `enhancement`. Follow this shape, replacing the example.
Show questions and **Inferred intent** above the collapsed notes, each
inference with its dated quote and citation for veto. Update the counts.
A brief for acceptance has no open questions. Where
[factory labels](ACCEPT.md#factory-labels) apply, include the suggested label and guidance-based reason in notes. A factory
run records its choice. Hand posts end with the triage footer from
`comment`, which goes before `## Original request` in body mode. Keep progress in PRs,
sub-issue states and comments after readiness.

```markdown
✅ **Ready for implementation** · code-bound · priority low

## Agent Brief

**Category:** bug
**Summary:** Preserve signer names in CSV exports.

**Current behavior:** Export replaces accented letters with question marks.

**Desired behavior:** Export signer names unchanged in UTF-8.

**Key interfaces:**

- The CSV export's signer column carries the original name.

**Acceptance criteria:**

- [ ] Reading the exported CSV as UTF-8 returns “Zoë” for signer “Zoë”.
- [ ] ASCII names still round-trip unchanged.

**Out of scope:**

- Changing column order or names.

**Seams:** No trigger

<details>
<summary><b>Triage notes</b> · owner questions: none · inferred intent: none · model <model></summary>

Path and reason, reproduction, code paths, tests and redundancy search locations.
Dated owner decisions and quotes, dependencies and model reason.

</details>
```
