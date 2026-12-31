# Factory triage

Handle one issue unattended. Write only the supplied result file. Keep reproductions in the sandbox. Never post, change labels, push,
fix code, run `ready.mjs`, delegate or start a grill.

1. Read the host's run identity, selected contract, publication facts, model
   guidance and result interface. [Gather context](SKILL.md#gather-context)
   yourself, including both checks. Check [publication mode](SKILL.md#publication-mode).
2. Resolve code-bound questions from evidence. For intent, apply the
   [inference test](SKILL.md#inference-test) only to the repository's ADRs,
   glossary, linked issues and their decisions. List each inference under **Inferred intent**
   with a dated citation for veto.
3. Choose the direct branch by body content regardless of category.
   Otherwise take the intake branch. For either ready outcome request
   `state:ready`, a `priority:` label as in [hand triage](SKILL.md#hand-triage)
   and the [factory labels](ACCEPT.md#factory-labels), with the reason for the
   model. Never request a gate.
4. Write the result at the supplied path in the host's format. Include the
   requested state, labels and body with its lead line, without footer or
   disclaimer. Include the reviewed revision only for direct acceptance.
   For a stop name the exact action or next state that continues the work.
   If unable to finish, write a failed result with the reason.

## Intake

Report classification through `type:` metadata. For confirmed, settled work
write the [Agent Brief and notes](AGENT-BRIEF.md),
[review it](SKILL.md#review-a-contract) yourself and correct it until it
holds. Request acceptance of your brief. If this run
wrote the issue, return the same refusal as for a direct contract.

Otherwise return the applicable stop.

- `state:reporter` with the [reporter template](SKILL.md#reporter-template)
  for a fact only the outside reporter holds.
- `state:grill` for unsettled or uncertain intent, with current behavior,
  constraints, records, options, costs and numbered questions.
- `state:owner` for owner-only facts or work, or a new argument against
  a rejection. Give the question, findings and recommendation.
- `state:carried` when a qualifying record settles the request. Link the
  carrier and explain how it settles it.

## Direct specification or ticket

Write no brief and request no `type:` label in any outcome. If the validator's
current revision notice is missing or this run wrote the issue, refuse in
`state:owner` and say why. Check the writing run's identity, since two runs
can share an account. Name `state:triage` for when the notice arrives or an
independent run can review it.

[Review the exact revision](SKILL.md#review-a-contract). For open intent
return `state:grill` as above. For defects return `state:owner` naming each
correction for a separate writer before returning to `state:triage`. If it
holds, request acceptance at the exact `sha256:` from the reviewed notice,
with one bullet per finding and its evidence.
