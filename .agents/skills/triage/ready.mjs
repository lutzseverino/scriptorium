#!/usr/bin/env node

import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  connectionFor,
  executedAsScript,
  pinnedFiles,
  requestTimeoutMs,
} from "../babysit/platform.mjs";
import { runtimeModule } from "../babysit/runtime-module.mjs";

const { factorySkipLabel } =
  /** @type {typeof import("../../../operations/lib/factory-labels.mjs")} */ (
    await import(runtimeModule("operations/lib/factory-labels.mjs"))
  );
const {
  issueContractAccountFiles,
  pinnedIssueContractAccounts,
  contractFootprint,
  footprintRefusal,
  issueContractResult,
  isSpecification,
  latestReadinessApplication,
  noticePrecedes,
  observedChangeId,
  readyLabels,
  readIssueContractVerdictObservation,
  readSpecificationFates,
  sourceReadCredentialName,
  specificationSourceConnections,
  stopLabels,
  supersessionRefusal,
  verdictFormat,
} = /** @type {typeof import("../../../vendor/repo-canon/validate-issue-contract.mjs")} */ (
  await import(runtimeModule("vendor/repo-canon/validate-issue-contract.mjs"))
);

// The validator binds one ready label; a companion carries no other state.
const [readyLabel] = readyLabels;
const triageLabel = "state:triage";

// Seam (deferred): Scriptorium configuration reads; consumers: 6; extraction proposed in https://github.com/lutzseverino/repo-canon/issues/967.
// A single destination default-branch pin governs both result trust and the
// factory's model label prefix. The prefix applies only where the repository
// adopted the factory profile and its configuration names this ready label.
async function readinessPolicy(connection) {
  try {
    const pinned = await pinnedFiles(connection, {
      ...issueContractAccountFiles,
      configuration: ".scriptorium/config.json",
    });
    const { files, evidence } = pinned;
    if (!/^profile:\s*["']?factory["']?\s*$/m.test(files.selection ?? ""))
      return { pinned, prefix: null };
    const { labels, modelLabelPrefix } =
      JSON.parse(files.configuration ?? "null") ?? {};
    if (typeof labels?.ready !== "string" || !modelLabelPrefix?.trim?.())
      throw new Error(
        `${evidence}: .scriptorium/config.json names no ready label and model label prefix.`,
      );
    return {
      pinned,
      prefix: labels.ready === readyLabel ? modelLabelPrefix : null,
    };
  } catch (error) {
    throw new Error(
      `Could not establish factory applicability and trusted accounts: ${error.message}`,
      { cause: error },
    );
  }
}

async function snapshot(connection, number, validatorLogin) {
  const tracker = connection.issueTracker;
  const issue = await tracker.issue(number);
  const comments = await tracker.comments(number);
  const events = await tracker.labelChanges(number);
  const result = issueContractResult(comments, validatorLogin);
  const { state } = result;
  const verdict = state?.format === verdictFormat ? state : null;
  const observed = observedChangeId(events, validatorLogin);
  const evaluated = verdict
    ? verdict.evaluation.observedEventId
    : (state?.observedEventId ?? state?.reviewEventId ?? null);
  let processed = observed === evaluated;
  if (
    processed &&
    (verdict ||
      state?.format === "repo-canon/issue-contract-state/v2" ||
      state?.baseFormat === "repo-canon/issue-contract-state/v2")
  ) {
    const live = await readIssueContractVerdictObservation(
      connection,
      issue,
      comments,
      events,
      validatorLogin,
    );
    processed = verdict
      ? isDeepStrictEqual(verdict.observation, live)
      : state.observation === live.digest;
    if (processed && verdict?.contract.status === "valid") {
      const { source } = verdict.contract;
      const edit =
        source.type === "issue-body" && source.id === issue.nodeId
          ? live.bodyEdit
          : source.type === "comment"
            ? live.commentEdits.find(({ id }) => id === source.id)?.edit
            : null;
      if (!edit || !isDeepStrictEqual(source.edit, edit))
        throw new Error(
          "The verdict's selected source differs from the live source edit.",
        );
    }
  }
  return { issue, events, observed, processed, verdict, ...result };
}

// Preflight for a new grant: a malformed footprint or a superseded issue
// without a fate. The validator still judges the grant.
async function grantRefusal(repository, current, sourceConnectionFor) {
  const { issue, state, verdict } = current;
  const footprint = footprintRefusal(
    (verdict?.contract ?? state).kind,
    issue.body,
    repository,
  );
  if (footprint || !isSpecification(issue)) return footprint;
  const supersession = await readSpecificationFates({
    specification: { repository, number: issue.number },
    footprint: contractFootprint(issue.body, repository),
    sourceConnectionFor,
  });
  return supersessionRefusal(supersession, repository);
}

function parentNeedsReapply({ issue, events }, label) {
  if (
    !issue.subIssues.length ||
    !issue.linkTime ||
    !issue.labels.includes(label)
  )
    return false;
  const applied = events.findLast(
    (event) => event.label === label && event.action === "added",
  );
  return !applied || Date.parse(applied.time) <= Date.parse(issue.linkTime);
}

function triageApplication({ issue, events }) {
  if (!issue.labels.includes(triageLabel)) return null;
  const latest = events.findLast(({ label }) => label === triageLabel);
  return latest?.action === "added" ? latest.id : null;
}

// Creates each required companion the repository lacks, keeping existing
// labels' metadata: model labels under the factory prefix and the skip label.
async function provisionLabels(connection, prefix, companions) {
  const requiredLabels = companions
    .filter((name) => prefix !== null && name.startsWith(prefix))
    .map((name) => ({
      name,
      color: "5319e7",
      description: `Factory model: ${name.slice(prefix.length)}`,
    }));
  if (prefix !== null && companions.includes(factorySkipLabel.name))
    requiredLabels.push(factorySkipLabel);
  if (!requiredLabels.length) return;
  const existing = await connection.issueTracker.labels();
  for (const definition of requiredLabels) {
    if (!existing.some((entry) => entry.name === definition.name))
      await connection.issueTracker.createLabel(definition);
  }
}

function checkContract(current, revision) {
  if (!current.state)
    throw new Error(
      current.comment
        ? "The validator's contract result has an unknown format or is malformed."
        : "The validator's contract revision notice is missing.",
    );
  const { status, revision: published } =
    current.verdict?.contract ?? current.state;
  if (status === "invalid" || status === "needs-attention") {
    const retained =
      current.verdict?.grant.status === "current"
        ? " The last validator verdict records a current readiness grant."
        : "";
    throw new Error(`Incomplete contract.${retained}\n${current.comment.body}`);
  }
  if (!["valid", "awaiting-review", "approved"].includes(status))
    throw new Error(
      "The feedback does not report a complete contract awaiting review.",
    );
  if (published !== revision)
    throw new Error(
      "The reviewed revision differs from the current revision; review the current notice again.",
    );
  if (current.issue.state !== "open")
    throw new Error("Readiness requires an open issue.");
}

function currentGrant({ issue, events, verdict, state }) {
  if (!issue.labels.includes(readyLabel)) return null;
  const application = latestReadinessApplication(issue, events);
  if (verdict) {
    const { contract, grant } = verdict;
    if (contract.status !== "valid" || grant.status !== "current") return null;
    if (!isDeepStrictEqual(grant.application, application))
      throw new Error(
        "The verdict's grant does not match the latest readiness application.",
      );
    return grant.grantor;
  }
  if (state.status !== "approved" || state.label !== readyLabel) return null;
  if (
    state.reviewEventId !== application?.id ||
    state.reviewer !== application?.actor
  )
    throw new Error(
      "The validator's approval does not match the latest readiness application.",
    );
  return state.reviewer;
}

function reportGrant({ issue, verdict }, revision, grantor) {
  const report = `Issue #${issue.number}: ${readyLabel} approved at ${revision} by @${grantor}.`;
  const stops = verdict && stopLabels.filter((label) => issue.labels.includes(label));
  if (stops?.length)
    throw new Error(
      `${report} Live stops hold readiness: ${stops.join(", ")}.`,
    );
  console.log(report);
  return 0;
}

function argumentsFor(argv) {
  const args = [...argv];
  let repository;
  const flag = args.indexOf("--repo");
  if (flag !== -1) {
    repository = args[flag + 1];
    args.splice(flag, 2);
  }
  const [issue, revision, ...companions] = args;
  const number = Number(issue);
  if (
    !/^[1-9]\d*$/.test(issue ?? "") ||
    !Number.isSafeInteger(number) ||
    !/^sha256:[a-f0-9]{64}$/.test(revision ?? "") ||
    companions.some(
      (name) =>
        !name.trim() ||
        name.startsWith("--") ||
        name.startsWith("state:") ||
        name === "wontfix",
    ) ||
    (flag !== -1 && (!repository || repository.startsWith("--")))
  )
    throw new Error(
      "Usage: node ready.mjs <issue> <sha256:reviewed-revision> [companion-label ...] [--repo owner/name]",
    );
  return {
    number,
    revision,
    companions: [...new Set(companions)],
    repository,
  };
}

// The caller bounds this foreground wait. Reuse the validator's two-second
// timeline polling cadence; there is no invocation timeout here.
/**
 * @param {string[]} [argv]
 * @param {any} [connection]
 * @param {(milliseconds: number) => Promise<unknown>} [pause]
 * @param {() => number} [now]
 * @param {{ fetch?: typeof globalThis.fetch }} [options]
 */
export async function main(
  argv = process.argv.slice(2),
  connection,
  pause = wait,
  now = Date.now,
  { fetch } = {},
) {
  const args = argumentsFor(argv);
  connection ??= connectionFor(args.repository);
  const sourceConnectionFor = specificationSourceConnections(
    connection,
    connectionFor,
    {
      credential: process.env[sourceReadCredentialName],
      fetch,
      timeoutMs: requestTimeoutMs,
    },
  );
  const { pinned, prefix } = await readinessPolicy(connection);
  const { resultAccount } = pinnedIssueContractAccounts(pinned, {
    allowLegacyGithub: true,
  });
  try {
    return await applyReadiness(
      args,
      connection,
      pause,
      now,
      resultAccount.login,
      sourceConnectionFor,
      prefix,
    );
  } catch (error) {
    if (resultAccount.error)
      throw new Error(`${error.message}\n${resultAccount.error}`, {
        cause: error,
      });
    throw error;
  }
}

async function applyReadiness(
  args,
  connection,
  pause,
  now,
  validatorLogin,
  sourceConnectionFor,
  prefix,
  triageToRemove = undefined,
) {
  const { number, revision, companions } = args;
  const tracker = connection.issueTracker;
  const isModel = (name) => prefix !== null && name.startsWith(prefix);
  let before;
  for (;;) {
    before = await snapshot(connection, number, validatorLogin);
    // Capture once, including absence, across waits and parent renewal.
    if (triageToRemove === undefined)
      triageToRemove = triageApplication(before);
    checkContract(before, revision);
    if (
      !before.processed ||
      (before.issue.subIssues.length && !before.issue.linkTime)
    ) {
      await pause(2000);
      continue;
    }
    const missing = companions.filter(
      (name) => !before.issue.labels.includes(name),
    );
    const grantor = currentGrant(before);
    if (!grantor && before.issue.labels.includes(readyLabel))
      throw new Error(
        `${before.verdict?.grant.reason ?? "Readiness is already present."}\nRemove the existing ${readyLabel} label, then review the current revision notice and retry.`,
      );
    const renewParent = grantor && parentNeedsReapply(before, readyLabel);
    if (grantor && !renewParent && !missing.length)
      return reportGrant(before, revision, grantor);

    if (
      prefix !== null &&
      !before.issue.subIssues.length &&
      !isSpecification(before.issue) &&
      new Set([...before.issue.labels, ...companions].filter(isModel)).size !==
        1
    )
      throw new Error(
        `Factory agent readiness requires exactly one ${prefix} label in the resulting issue state; choose one and remove conflicting labels before retrying.`,
      );

    if (grantor && !renewParent) {
      await provisionLabels(connection, prefix, missing);
      await tracker.addLabels(number, missing);
      await pause(2000);
      continue;
    }
    if (
      !before.verdict &&
      !renewParent &&
      before.state.status !== "awaiting-review"
    )
      throw new Error(
        "The feedback does not report a complete contract awaiting review.",
      );

    // A grant follows the revision notice and the parent's latest link in a
    // strictly later second.
    const second = Math.floor(now() / 1000) * 1000;
    if (
      !noticePrecedes(
        before,
        new Date(second).toISOString().replace(".000Z", "Z"),
      ) ||
      Date.parse(before.issue.linkTime) >= second
    ) {
      await pause(2000);
      continue;
    }
    const refusal = await grantRefusal(
      connection.repository.path,
      before,
      sourceConnectionFor,
    );
    if (refusal) throw new Error(refusal);
    if (renewParent) {
      await tracker.removeLabel(number, readyLabel);
      await pause(2000);
      continue;
    }
    break;
  }
  await provisionLabels(connection, prefix, companions);
  await tracker.addLabels(number, [...companions, readyLabel]);
  for (;;) {
    const current = await snapshot(connection, number, validatorLogin);
    checkContract(current, revision);
    if (!current.processed || current.observed === before.observed) {
      await pause(2000);
      continue;
    }
    const reason =
      current.verdict?.grant.reason ?? current.state.rejectionReason;
    if (reason) throw new Error(reason);
    const grantor = currentGrant(current);
    if (!grantor)
      throw new Error(
        "The validator did not approve the latest readiness application.",
      );
    if (parentNeedsReapply(current, readyLabel))
      return applyReadiness(
        args,
        connection,
        pause,
        now,
        validatorLogin,
        sourceConnectionFor,
        prefix,
        triageToRemove,
      );
    if (
      current.verdict &&
      triageToRemove !== null &&
      triageToRemove === triageApplication(current)
    ) {
      await tracker.removeLabel(number, triageLabel);
      triageToRemove = null;
      await pause(2000);
      continue;
    }
    return reportGrant(current, revision, grantor);
  }
}

if (import.meta.main ?? executedAsScript(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
