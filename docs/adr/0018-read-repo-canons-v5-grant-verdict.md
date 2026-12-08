# Read Repo Canon’s v5 grant verdict

Repo Canon judges grant authority for v5. Scriptorium authenticates the
verdict with the repository’s configured `contractResult.author` and compares
its latest ready application, selected source and exact observation to the
live issue. The host applies configured live stops and keeps its parent link,
blocker, execution and delivery gates. A changed source ends the grant, and
removing readiness withdraws it. A new application requires its own grant.
Answering a stop can reuse the current grant after reevaluation.
Execution requires `contract.status: valid` as well as a matching current
grant. Structural invalidity without a source change holds execution while
the grant stays current. A fresh valid evaluation can restore eligibility
on the same application.

This supersedes [ADR 0007](0007-read-the-contract-decision-from-the-validators-posted-result.md)’s
host-role-narrowing consequence for v5 readiness. A current v5 grant needs
no host grantor role, bot, factory proof or parent body-edit-time check.
`authorizedRoles` and Never-authorize accounts still govern pre-v5 readiness,
trigger authorization, the later parent-link actor check and trusted findings.

Repo Canon owns published wire formats and grant policy. Scriptorium owns
execution and the configured verdict author. Keeping a second grant policy
already produced conflicting readiness decisions. The posted verdict is the
existing interface, so the two products can ship independently. The bridge
uses Scriptorium’s reader for v5 and keeps the pre-v5 readers until all served
repositories have migrated. See the [v5 rollout](../usage/body-contracts.md#v5-grant-verdict-rollout).

The v5 [protocol clarification](https://github.com/lutzseverino/repo-canon/blob/0105eb3c1da7d75067c3ee0f930dd9dc08bad2d3/docs/development/issue-contract-v5.md)
pins the reader artifacts to Repo Canon commit `0105eb3c1da7d75067c3ee0f930dd9dc08bad2d3`.
Scriptorium copies the published artifacts byte for byte:

- `src/protocol/issue-contract-v5.schema.json` from the [Canon schema](https://github.com/lutzseverino/repo-canon/blob/0105eb3c1da7d75067c3ee0f930dd9dc08bad2d3/test/fixtures/issue-contract-v5.schema.json)
- `test/fixtures/issue-contract-v5.json` from the [Canon literal examples](https://github.com/lutzseverino/repo-canon/blob/0105eb3c1da7d75067c3ee0f930dd9dc08bad2d3/test/fixtures/issue-contract-v5.json)
