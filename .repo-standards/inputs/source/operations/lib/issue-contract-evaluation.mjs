import { readFileSync } from "node:fs";
import { PlatformError } from "../../vendor/postern/postern.mjs";
import { pinnedFiles } from "../../.agents/skills/babysit/platform.mjs";
import {
  checkLocation,
  parseRequiredChecks,
  requiredChecksTarget,
} from "../../.agents/skills/babysit/required-checks.mjs";
import {
  canonWriterRun,
  isFactoryTriageAuthor,
} from "../../scripts/issue-contract-sources.mjs";
import {
  issueContractConfigurationPath,
  readContractSourceConfiguration,
  requestContractEvaluation,
} from "../../scripts/issue-contract-store.mjs";
import {
  inspectIssueContractGrant,
  issueContractAccountSelection,
  readIssueContractAccounts,
} from "../../vendor/repo-canon/validate-issue-contract.mjs";
import {
  labelManagementRole,
  prepareGithubRepository,
  readOperationRequest,
  writeOperationResult,
} from "./github-operation.mjs";

const operation = "Open issue contract evaluation";
const recovery =
  "After the installed validator merges to default, run local adopt.";
const runnerRecovery =
  "Have the repository runner evaluate each affected issue via node vendor/repo-canon/validate.mjs <neutral-input.json> with its configured credential.";
// The receiver and every module its verdict imports; any can change alone.
const validatorFiles = {
  receiver: ".github/workflows/issue-contracts.yml",
  trigger: ".github/scripts/validate.mjs",
  command: "vendor/repo-canon/validate.mjs",
  validator: "vendor/repo-canon/validate-issue-contract.mjs",
  sources: "scripts/issue-contract-sources.mjs",
  store: "scripts/issue-contract-store.mjs",
  labels: "operations/lib/canonical-labels.mjs",
  markdown: "operations/lib/rendered-markdown.mjs",
  resultAccount: ".agents/skills/babysit/trusted-result-account.mjs",
  postern: "vendor/postern/postern.mjs",
  marked: "vendor/marked/marked.esm.js",
  parse5: "vendor/parse5/parse5.esm.js",
};
const policyFiles = {
  requiredChecks: requiredChecksTarget,
  mode: issueContractConfigurationPath,
};

async function openIssues(connection) {
  const issues = await connection.issueTracker.issues({ state: "open" });
  const open = issues.filter(({ state }) => state === "open");
  const unique = new Map(open.map((issue) => [issue.number, issue]));
  return [...unique.values()].sort((left, right) => left.number - right.number);
}

function issueList(numbers) {
  return numbers.map((number) => `#${number}`).join(", ") || "none";
}

async function setup(request, phase) {
  const location = request.checks ?? "github";
  const probing = phase === "probes";
  if (location === "self-reported") {
    writeOperationResult(
      probing ? "ready" : "unchanged",
      `${operation} is not applicable at self-reported.`,
    );
    return;
  }
  const incomplete = (message) =>
    writeOperationResult(
      probing ? "not-ready" : "unchanged",
      `${operation} is incomplete. ${message}`,
    );
  // Leave time to return the report before the CLI's 90s/900s limits.
  const deadline = AbortSignal.timeout(probing ? 75_000 : 880_000);
  const prepared = await prepareGithubRepository(request, operation, deadline);
  if (prepared.blocked) {
    incomplete(
      `Affected issues: all open issues. ${prepared.blocked} Run local adopt after resolving access.`,
    );
    return;
  }
  const { connection, connectionFor, identity, repository } = prepared;
  if (
    location === "github" &&
    !labelManagementRole.granted(repository.permissions ?? {})
  ) {
    incomplete(
      `Affected issues: all open issues in ${identity}. Use an account with ${labelManagementRole.access} for repository dispatch, then rerun local adopt.`,
    );
    return;
  }
  const paths =
    location === "github" ? { ...policyFiles, ...validatorFiles } : policyFiles;
  try {
    const snapshot = await pinnedFiles(connection, paths);
    const differs =
      location === "github" &&
      Object.entries(validatorFiles).some(
        ([key, path]) =>
          snapshot.files[key] !==
          readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"),
      );
    if (
      differs ||
      checkLocation(parseRequiredChecks(snapshot.files.requiredChecks)) !==
        location
    ) {
      const affected = await openIssues(connection);
      incomplete(
        `${snapshot.evidence} does not carry the installed validator at ${location}. Affected issues: ${issueList(affected.map(({ number }) => number))}. ${recovery}`,
      );
      return;
    }
    const sourceConfiguration = await readContractSourceConfiguration(
      connection,
      snapshot,
    );
    if (probing) {
      writeOperationResult(
        "ready",
        `${operation} can inspect ${identity} at ${location}.`,
      );
      return;
    }
    const candidates = await openIssues(connection);
    const accounts = await pinnedFiles(
      connection,
      { selection: issueContractAccountSelection },
      snapshot,
    ).then(
      ({ files }) => readIssueContractAccounts(files.selection, location),
      (error) => readIssueContractAccounts(null, location, error.message),
    );
    // Seam (deferred): writer-inventory applicability; consumers: 1 (adoption evaluation report); extract at 3.
    // Without a declared factory, a legacy configuration's presence makes the
    // inventory incomplete during migration. It supplies no account authority.
    if (!accounts.factoryAuthor && !accounts.factoryError) {
      try {
        const { files } = await pinnedFiles(
          connection,
          { legacyFactory: ".scriptorium/config.json" },
          snapshot,
        );
        if (files.legacyFactory !== null)
          accounts.factoryError =
            "The destination does not declare accounts.factory.";
      } catch (error) {
        accounts.factoryError = error.message;
      }
    }
    await evaluateOpenIssues(candidates, connection, snapshot, {
      sourceConfiguration,
      ...accounts,
      sourceConnectionFor: connectionFor,
      location,
      deadline,
    });
  } catch (error) {
    incomplete(
      `Affected issues: all open issues in ${identity} (inventory unavailable). ${error.message} Restore the required facts and run local adopt again.`,
    );
  }
}

async function evaluateOpenIssues(issues, connection, snapshot, options) {
  const regrants = [];
  const incompleteGrants = [];
  const requested = new Set();
  const failed = [];
  const unconfirmed = [];
  const {
    deadline,
    location,
    factoryAuthor,
    factoryError,
    grantInspectionError,
  } = options;
  const missingWriter = issues
    .filter(
      (issue) =>
        isFactoryTriageAuthor(issue.author?.login, { author: factoryAuthor }) &&
        !canonWriterRun(issue.body),
    )
    .map(({ number }) => number);
  for (const issue of issues) {
    const { number } = issue;
    if (deadline.aborted) {
      if (issue.labels.includes("state:ready"))
        incompleteGrants.push(`#${number} (deadline reached)`);
      continue;
    }
    if (issue.labels.includes("state:ready")) {
      try {
        if (grantInspectionError) throw new Error(grantInspectionError);
        const grant = await inspectIssueContractGrant(
          connection,
          issue,
          options,
        );
        if (grant.status !== "current") regrants.push(number);
      } catch (error) {
        incompleteGrants.push(`#${number} (${error.message})`);
      }
    }
    if (location === "github" && !deadline.aborted) {
      try {
        await requestContractEvaluation(connection, number, snapshot);
        requested.add(number);
      } catch (error) {
        // A missing response or a timeout/server error can follow acceptance.
        if (
          error instanceof PlatformError &&
          !(error.status >= 400 && error.status < 500 && error.status !== 408)
        )
          unconfirmed.push(number);
        else failed.push(`#${number} (${error.message})`);
      }
    }
  }

  const issueNumbers = issues.map(({ number }) => number);
  const affected = issueList(issueNumbers);
  const outstanding = issueNumbers.filter((number) => !requested.has(number));
  const timedOut =
    location === "github" && deadline.aborted && outstanding.length;
  const message = [
    location === "runner" && issues.length
      ? `Evaluation incomplete at runner. Affected issues: ${affected}. ${runnerRecovery}`
      : `Requested evaluations for ${issueList([...requested])}.`,
    failed.length &&
      `Evaluation incomplete. Failed requests: ${failed.join(", ")}. Resolve the dispatch failures and request those issue evaluations directly.`,
    unconfirmed.length &&
      `Evaluation incomplete. Unconfirmed requests: ${issueList(unconfirmed)}. Check for a fresh notice on each unconfirmed issue before repeating its request.`,
    timedOut &&
      `Evaluation deadline reached. Outstanding issues: ${issueList(outstanding)}. Request evaluations for the outstanding issues that still need them.`,
    `Readiness that does not carry over: ${issueList(regrants)}.`,
    incompleteGrants.length &&
      `Grant inventory incomplete for ${incompleteGrants.join(", ")}. Restore the missing facts and repeat the inventory before hand re-grants.`,
    factoryError
      ? `Factory writer inventory unavailable${issues.length ? ` for ${affected}` : ""}. ${factoryError} Restore the account facts and run local adopt again.`
      : factoryAuthor
        ? `Factory-opened issues without a Canon writer line: ${issueList(missingWriter)}.`
        : "Factory writer inventory is not applicable.",
  ]
    .filter(Boolean)
    .join(" ");
  writeOperationResult(requested.size ? "changed" : "unchanged", message);
}

export async function runIssueContractEvaluationSetup(phase) {
  try {
    await setup(readOperationRequest(operation, phase), phase);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
