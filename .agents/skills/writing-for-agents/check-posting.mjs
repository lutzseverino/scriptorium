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
const read = (snapshot) => {
  const { feedback } = reader.decideIssueContract(snapshot);
  assert.ok(
    feedback?.body && feedback.commentId !== undefined,
    "Reader must return feedback and its destination",
  );
  const { state } = result([
    { user: { login: validator }, body: feedback.body },
  ]);
  assert.ok(state, "Reader must return a contract state");
  return { state, destination: feedback.commentId };
};
const { state: baseline, destination: baselineDestination } = read(before);
const { state: proposed, destination: proposedDestination } = read(after);
assert.equal(proposed.format, baseline.format, "Result format");
// Seam (deferred): verdict comparison; consumers: 1.
const v5 = baseline.format === "repo-canon/issue-contract-state/v5";
const selected = v5 ? baseline.contract : baseline;
assert.ok(
  selected?.revision && selected.source,
  "Need a selected baseline revision and source",
);
if (!v5) {
  assert.ok(
    typeof baseline.status === "string" &&
      (baseline.label === null || typeof baseline.label === "string"),
    "Need the baseline status and readiness label",
  );
}
const contractFields = v5
  ? ["contract", "grant", "selection", "seamsExemption"]
  : ["source", "revision", "status", "label"];
for (const field of [...contractFields, "factoryTriage", "factoryReview"])
  assert.deepEqual(proposed[field], baseline[field], field);
const changed = after.comments.filter(
  (comment) =>
    !before.comments.some(
      (old) => old.id === comment.id && old.body === comment.body,
    ),
);
assert.equal(changed.length, 1, "Check one ordinary draft per comparison");
assert.equal(
  result(changed).comment,
  null,
  "An ordinary draft cannot be validator evidence",
);
assert.deepEqual(
  result(after.comments).comment,
  result(before.comments).comment,
  "The selected validator notice must stay intact",
);
assert.equal(
  proposedDestination,
  baselineDestination,
  "The validator must keep its feedback destination",
);
console.log(
  "PASS: selection and authority preserved; ordinary draft is not evidence",
);
