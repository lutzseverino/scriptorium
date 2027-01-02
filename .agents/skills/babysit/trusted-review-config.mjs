// One destination default-branch snapshot governs an invocation's trusted files.
import {
  checkLocation,
  parseRequiredChecks,
  requiredChecksTarget,
} from "./required-checks.mjs";
import { pinnedFiles } from "./platform.mjs";
import { parseReviewPolicy, policyTarget } from "./review-policy.mjs";
import { parseReviewer, reviewerTarget } from "./pull-request-reviewer.mjs";
import { runtimeModule } from "./runtime-module.mjs";
const { issueContractAccountSelection, readIssueContractAccounts } =
  /** @type {typeof import("../../../vendor/repo-canon/validate-issue-contract.mjs")} */ (
    await import(runtimeModule("vendor/repo-canon/validate-issue-contract.mjs"))
  );

export class InvalidTrustedReviewConfiguration extends Error {
  constructor(
    evidence,
    target,
    cause,
    correction = `Correct ${target} on the destination default branch through the applicable owner-handoff/merge procedure`,
  ) {
    super(
      `Owner handoff required: invalid trusted ${target}; ${evidence}: ${cause.message.replace(/\.$/, "")}. ` +
        `${correction}; ` +
        "keep the PR open and stop babysitting. After the correction lands and continuation is authorized, invoke again to select the current default-branch revision.",
      { cause },
    );
  }
}

export async function trustedReviewConfiguration(
  connection,
  { requiredChecks: readChecks = false, hostedOnly = false } = {},
) {
  let snapshot;
  try {
    snapshot = await pinnedFiles(connection, {
      policy: policyTarget,
      reviewer: reviewerTarget,
      ...(readChecks ? { requiredChecks: requiredChecksTarget } : {}),
    });
  } catch (error) {
    throw new Error(
      `Could not read trusted review configuration: ${error.message}`,
      { cause: error },
    );
  }
  const evidence = `review configuration: ${snapshot.evidence}`;
  const parseFile = (text, target, parse) => {
    if (text === null) return null;
    try {
      return parse(text);
    } catch (error) {
      throw new InvalidTrustedReviewConfiguration(evidence, target, error);
    }
  };
  let requiredChecks;
  if (readChecks) {
    if (snapshot.files.requiredChecks === null)
      throw new InvalidTrustedReviewConfiguration(
        evidence,
        requiredChecksTarget,
        new Error("required declaration is missing"),
      );
    requiredChecks = parseFile(
      snapshot.files.requiredChecks,
      requiredChecksTarget,
      parseRequiredChecks,
    );
  }
  const location = requiredChecks ? checkLocation(requiredChecks) : undefined;
  return {
    requiredChecks,
    location,
    resultAccount:
      location === "runner" && !hostedOnly
        ? await runnerAccount(connection, snapshot, evidence)
        : null,
    policy: parseFile(snapshot.files.policy, policyTarget, parseReviewPolicy),
    reviewer: parseFile(snapshot.files.reviewer, reviewerTarget, parseReviewer),
    evidence,
    revision: snapshot.revision,
  };
}

// At runner, only statuses created by the declared account count.
async function runnerAccount(connection, snapshot, evidence) {
  let selection;
  try {
    ({ files: { selection } } = await pinnedFiles(
      connection,
      { selection: issueContractAccountSelection },
      snapshot,
    ));
  } catch (error) {
    if (error.reason === "unavailable") throw error;
    throw new InvalidTrustedReviewConfiguration(
      evidence,
      issueContractAccountSelection,
      error,
    );
  }
  const { resultAccount } = readIssueContractAccounts(selection, "runner");
  if (resultAccount.configured) return resultAccount.login;
  throw new InvalidTrustedReviewConfiguration(
    evidence,
    issueContractAccountSelection,
    new Error(resultAccount.error),
    `Declare the dedicated runner's REST login as accounts.runner in ${issueContractAccountSelection} on the destination default branch`,
  );
}
