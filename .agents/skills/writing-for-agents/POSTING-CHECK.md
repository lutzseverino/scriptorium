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

Run the following once for each reader module, passing absolute module and
snapshot paths. It calls pure exported interfaces and publishes nothing:

```sh
node --input-type=module - /absolute/reader/vendor/repo-canon/validate-issue-contract.mjs /absolute/before.json /absolute/after.json <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [modulePath, beforePath, afterPath] = process.argv.slice(2);
const reader = await import(pathToFileURL(modulePath).href);
const before = JSON.parse(readFileSync(beforePath, "utf8"));
const after = JSON.parse(readFileSync(afterPath, "utf8"));
const defaultValidator = "github-actions[bot]";
const validator = before.validatorLogin ?? defaultValidator;
assert.equal(after.validatorLogin ?? defaultValidator, validator);
const result = (comments) => reader.issueContractResult(comments, validator);
const baselineDecision = reader.decideIssueContract(before);
const proposedDecision = reader.decideIssueContract(after);
const state = (decision) => result([{
  user: { login: validator },
  body: decision.feedback?.body,
}]).state;
const baseline = state(baselineDecision);
const proposed = state(proposedDecision);
assert.ok(baseline?.revision, "Need a selected baseline revision");
assert.ok(proposed, "Reader must return the proposed state");
for (const field of ["source", "revision", "status", "label", "factoryTriage", "factoryReview"])
  assert.deepEqual(proposed[field], baseline[field], field);
const changed = after.comments.filter((comment) =>
  !before.comments.some((old) => old.id === comment.id && old.body === comment.body));
assert.equal(changed.length, 1, "Check one ordinary draft per comparison");
assert.equal(result(changed).comment, null,
  "An ordinary draft cannot be validator evidence");
assert.deepEqual(result(after.comments).comment, result(before.comments).comment,
  "The selected validator notice must stay intact");
assert.equal(proposedDecision.feedback?.commentId, baselineDecision.feedback?.commentId,
  "The validator must keep its feedback destination");
console.log("PASS: selection and authority preserved; ordinary draft is not evidence");
JS
```

Exit zero and the PASS line from every supported reader complete this check.
Any exception, failed assertion or missing result blocks the embedded version:
repair containment and rerun, or use links. This comparison checks the target's
contract/evidence interfaces; host-owned result, hold and action handling stays
with the host's publisher tests and live acceptance.
