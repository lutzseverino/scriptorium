# Read Repo Canon’s v5 grant verdict

Repo Canon judges grant authority for v5. Scriptorium authenticates the
verdict with the repository’s configured `contractResult.author` and compares
its latest ready application, selected source and exact observation to the
live issue. The host applies configured live stops and keeps its parent link,
blocker, execution and delivery gates. A changed source ends the grant, and
removing readiness withdraws it. A new application requires its own grant.
Answering a stop can reuse the current grant after reevaluation.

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

The v5 [protocol](https://github.com/lutzseverino/repo-canon/blob/4e71d468302827f74788cf5f35aa23380a5730c8/docs/development/issue-contract-v5.md)
was published in Repo Canon commit `4e71d468302827f74788cf5f35aa23380a5730c8`.
Scriptorium copies Repo Canon’s `test/fixtures/issue-contract-v5.schema.json`
to `src/protocol/issue-contract-v5.schema.json` for the runtime reader and
`test/fixtures/issue-contract-v5.json` to the same test path for its literal
examples. Both files retain the pinned bytes. See
[the schema](https://github.com/lutzseverino/repo-canon/blob/4e71d468302827f74788cf5f35aa23380a5730c8/test/fixtures/issue-contract-v5.schema.json)
and [examples](https://github.com/lutzseverino/repo-canon/blob/4e71d468302827f74788cf5f35aa23380a5730c8/test/fixtures/issue-contract-v5.json).
