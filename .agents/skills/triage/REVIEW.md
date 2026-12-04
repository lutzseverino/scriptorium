# Review a contract

Assess the selected revision against the issue and the code. Review independently,
except when factory triage checks its own Agent Brief under the installed factory
workflow rules. Use the specification or ticket shape for a direct contract.
Run each read-only check of live facts the contract names.

- **Evidence**: each claim the brief rests on traces to a code path, a reproduction, or the issue. Spot-check the one the change depends on. Verify every required input under [Available inputs](AGENT-BRIEF.md#available-inputs); reject a private-workbench reference in place of copied decision content.
- **Scope**: desired behavior is what the request asks for; nothing the request needs is dropped, nothing beyond it is added, and out of scope names the adjacent work an agent might reach for. Work that must be shown on a live system carries or splits its live evidence as [AGENT-BRIEF.md](AGENT-BRIEF.md#live-evidence-and-split-tickets) says.
- **Fix proposals**: assess the proposed fix under [Fix proposals](#fix-proposals), including its alternatives and reasons.
- **Acceptance criteria**: each is concrete, testable, and independently verifiable, and together they cover the edge cases the request and the code expose.
- **Dependencies**: work that must land first is named, so it can be recorded as a blocker.
- **Seams**: assess the writer's result under `codebase-design`'s [Ownership check](../codebase-design/OWNERSHIP.md), including its honesty, Value owner, consumers, reversibility and cost read.
- **Open questions**: name any missing required input or unresolved intent in the
  assessment so the caller can route it before readiness.

For a direct contract, read the exact revision's footprint in the validator notice.
Include a refusal and its named corrections in the assessment and withhold
readiness. An unknown footprint alone needs no correction.

Passing the issue-contract check establishes the shape. Return the assessment
and its evidence to the caller. [Accept mode](ACCEPT.md#accept-mode) publishes
the hand verdict before readiness, correction or switching paths.
[Factory triage](FACTORY.md) owns its read-only correction and result route.

## Fix proposals

For proposed fixes in briefs, triage notes and question options, apply the first
two steps of the [Ownership check](../codebase-design/OWNERSHIP.md#ownership-check).
