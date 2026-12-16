# Reader verification

Use this only for an essential embedded example; otherwise link evidence.
It needs Node.js 24 or 26 and the target's supported older and current
`vendor/repo-canon/validate-issue-contract.mjs` modules, with their imports.
Use retained release checkouts; obtain the supported revisions from the target's
compatibility record. Missing modules, unknown support or incomplete inputs mean
replace the example with a link, rather than publish an unverified example.

Supply two complete JSON snapshots for `decideIssueContract` with the same issue,
event, timeline, roles, publication mode/cutoff, configured validator and triage
identities, and authenticated source, edit and publication facts.
`before.json` holds the existing records. In `after.json`, append the proposed
ordinary comment, or replace its existing body and edit facts for an update.
Keep genuine standalone evidence unchanged. Include the draft's real intended
author and comment identity; fabricated authority is not a live check.

Run the command from the repository root once for each reader module, passing
absolute module and snapshot paths. For a standalone skill installation, use
the installed script path. The command calls the reader's pure exports.

```sh
node .agents/skills/writing-for-agents/check-posting.mjs /absolute/reader/vendor/repo-canon/validate-issue-contract.mjs /absolute/before.json /absolute/after.json
```

Exit zero and the PASS line from every supported reader complete this check.
Any exception, failed assertion or missing result blocks the embedded version:
repair containment and rerun, or use links. This comparison checks the target's
contract/evidence interfaces; host-owned result, hold and action handling stays
with the host's publisher tests and live acceptance.
