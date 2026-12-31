#!/usr/bin/env node

// Usage: node merge.mjs <number> <head SHA> [--hand], from the repository root.
// Exit codes: 0 merged, 1 usage or platform error, 2 head changed or validation not successful; wait again,
// 3 not merged; owner gate or other owner need, 4 stale base; update and validate,
// 5 missing holding review; settle findings and post the holding record,
// 6 unresolved configured-reviewer threads; resolve and rerun,
// 9 repository or release hold; leave open and resume after the hold ends,
// 10 merge belongs to hand delivery; leave the PR open.
import {
  connectionFor,
  executedAsScript,
  pages,
  requestData,
  pinnedFiles,
  currentHeadCheckEvidence,
  unresolvedReviewerThreads,
} from "./platform.mjs";
import {
  InvalidTrustedReviewConfiguration,
  trustedReviewConfiguration,
} from "./trusted-review-config.mjs";
import { skipsExternalReview } from "./review-policy.mjs";
import { completeReview, holdingReview } from "./review-outcome.mjs";

import { ownerGates } from "./owner-gates.mjs";
import { declaredDeletions } from "./declared-deletions.mjs";
import { currentHeadValidation } from "./required-checks.mjs";

const result = (code, kind, detail, evidence = undefined) => ({
  code,
  kind,
  detail,
  evidence,
});
const needsOwner = (message) => result(3, "owner", message);

function unreadableFreshness(error) {
  if (["forbidden", "unauthenticated"].includes(error.reason)) throw error;
  if (["unavailable", "rateLimited"].includes(error.reason))
    return result(
      1,
      "error",
      `Could not confirm required-check freshness (${error.message}); no merge was attempted.`,
    );
  return needsOwner(
    `Could not confirm required-check freshness (${error.message}); unattended merging stops until the owner fixes GitHub enforcement.`,
  );
}

const retry = () =>
  result(2, "changed", "PR head changed; wait again before merging.");
const staleBase = () =>
  result(
    4,
    "stale",
    "The base branch advanced; update the PR branch, validate the integrated change, and wait again before merging.",
  );

function planLimited(error) {
  return (
    error.status === 403 &&
    /Upgrade to GitHub .+ or make this repository public/i.test(
      error.platformMessage ?? "",
    )
  );
}

// Active branch rules include inherited rulesets. Whether this account can bypass
// them doesn't matter: the merge verifies the checks and the base itself.
async function requiresFreshness(connection, branch, privateRepository) {
  const path = `/repos/${connection.repository.path}`;
  let rulePages;
  try {
    rulePages = await pages(
      connection,
      `${path}/rules/branches/${encodeURIComponent(branch)}?per_page=100`,
    );
  } catch (error) {
    if (!privateRepository || !planLimited(error)) throw error;
    // A branch-rule refusal alone does not establish both capabilities.
    const protectionPath = `${path}/branches/${encodeURIComponent(branch)}/protection`;
    // Seam (deferred): accepted private-plan refusal evidence; consumers: 1; extract at 3.
    for (const endpoint of [protectionPath, `${path}/rulesets?per_page=100`]) {
      try {
        await requestData(connection, { path: endpoint });
        return false;
      } catch (capabilityError) {
        if (
          !planLimited(capabilityError) &&
          !(
            endpoint === protectionPath &&
            capabilityError.status === 403 &&
            capabilityError.platformMessage ===
              "Resource not accessible by integration"
          )
        )
          throw capabilityError;
      }
    }
    return "plan-limited";
  }
  if (!rulePages.every(Array.isArray))
    throw new Error("Could not read required-check freshness rules.");
  if (
    rulePages
      .flat()
      .some(
        (rule) =>
          rule?.type === "required_status_checks" &&
          rule.parameters?.strict_required_status_checks_policy === true &&
          rule.parameters.required_status_checks?.length > 0,
      )
  )
    return true;
  let protection;
  try {
    protection = await requestData(connection, {
      path: `${path}/branches/${encodeURIComponent(branch)}/protection`,
    });
  } catch (error) {
    if (
      error.status === 404 &&
      /Branch not protected/i.test(error.platformMessage ?? "")
    )
      return false;
    throw error;
  }
  const checks = protection?.required_status_checks;
  return (
    checks?.strict === true &&
    ((Array.isArray(checks.contexts) && checks.contexts.length > 0) ||
      (Array.isArray(checks.checks) && checks.checks.length > 0))
  );
}

async function baseIsStale(connection, branch, head) {
  const comparison = await requestData(connection, {
    path: `/repos/${connection.repository.path}/compare/${encodeURIComponent(branch)}...${head}`,
  });
  if (
    !Number.isSafeInteger(comparison?.behind_by) ||
    comparison.behind_by < 0 ||
    !["ahead", "behind", "diverged", "identical"].includes(comparison.status)
  )
    throw new Error(
      "Could not confirm PR branch freshness against the current base.",
    );
  return comparison.behind_by > 0;
}

// Seam (deferred): Scriptorium configuration reads; consumers: 6; extraction proposed in https://github.com/lutzseverino/repo-canon/issues/967.
// The label roles come from the same trusted revision as review policy.
async function mergeHolds(connection, revision, number, checkSkip) {
  const { files } = await pinnedFiles(
    connection,
    {
      factory: ".scriptorium/config.json",
    },
    { revision, evidence: `${connection.repository.path}@${revision}` },
  );
  if (files.factory === null) return { holds: [], skip: undefined };
  const config = JSON.parse(files.factory);
  if (
    !config ||
    Array.isArray(config) ||
    ![1, 2, 3].includes(config.version) ||
    (config.labels !== undefined &&
      (!config.labels ||
        typeof config.labels !== "object" ||
        Array.isArray(config.labels)))
  )
    throw new Error(
      "Invalid .scriptorium/config.json: expected version 1, 2 or 3 and a labels object when present.",
    );
  const configuredLabel = (key) => {
    const label = config.labels?.[key];
    if (
      label !== undefined &&
      (typeof label !== "string" || !label.trim() || label !== label.trim())
    )
      throw new Error(
        `Invalid .scriptorium/config.json labels.${key}: expected a nonempty, trimmed label.`,
      );
    return label;
  };
  const holds = new Map();
  const problems = [];
  for (const key of ["hold", "releaseHold"]) {
    const label = configuredLabel(key);
    if (label === undefined) continue;
    const issuePages = await pages(
      connection,
      `/repos/${connection.repository.path}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`,
    );
    if (!issuePages.every(Array.isArray))
      throw new Error("Could not read merge-hold issues and pull requests.");
    const issues = issuePages.flat();
    if (
      issues.some(
        (issue) =>
          !Number.isSafeInteger(issue?.number) ||
          issue.number <= 0 ||
          !["open", "closed"].includes(issue.state),
      )
    )
      throw new Error("Could not read a merge-hold issue or pull request.");
    for (const issue of issues) {
      if (
        (key === "releaseHold" && !issue.pull_request) ||
        issue.state !== "open" ||
        issue.number === number
      )
        continue;
      const evidence = `#${issue.number}, .scriptorium/config.json labels.${key} (${JSON.stringify(label)})`;
      const names = Array.isArray(issue.labels)
        ? issue.labels.map((entry) =>
            typeof entry === "string" ? entry : entry?.name,
          )
        : null;
      if (!names?.every((name) => typeof name === "string")) {
        problems.push(`Could not read own labels for ${evidence}.`);
        continue;
      }
      if (!names.includes(label)) {
        problems.push(
          `Inconsistent hold read for ${evidence}: label-filter result disagrees with the item's own labels; no hold was confirmed for this item and none was bypassed.`,
        );
        continue;
      }
      holds.set(issue.number, issue);
    }
  }
  if (problems.length) throw new Error(problems.join(" "));
  return {
    holds: [...holds.values()],
    skip: checkSkip ? configuredLabel("skip") : undefined,
  };
}

async function held(connection, revision, number, checkSkip = false) {
  try {
    const { holds, skip } = await mergeHolds(
      connection,
      revision,
      number,
      checkSkip,
    );
    if (holds.length)
      return {
        blocked: result(
          9,
          "held",
          `Repository or release merge hold: ${holds.map((pull) => `#${pull.number}`).join(", ")}. Leave this PR open and resume after the hold ends.`,
          holds[0].html_url,
        ),
        skip,
      };
    return { blocked: undefined, skip };
  } catch (error) {
    if (["forbidden", "unauthenticated"].includes(error.reason)) throw error;
    return {
      blocked: needsOwner(
        `Could not confirm merge holds at ${revision}: ${error.message}`,
      ),
      skip: undefined,
    };
  }
}

async function gated(connection, number, skip = undefined) {
  try {
    const { gates, labels } = await ownerGates(connection, number);
    if (gates.length)
      return result(
        3,
        "held",
        `Owner gate: ${gates.join(", ")}. Leave the PR open; resume after all applicable gates are removed.`,
      );
    if (labels.includes(skip))
      return result(
        10,
        "hand-delivery",
        `PR #${number} carries its configured skip label ${JSON.stringify(skip)}. Leave it open for authorized hand delivery.`,
      );
  } catch (error) {
    if (["forbidden", "unauthenticated"].includes(error.reason)) throw error;
    return needsOwner(
      `Could not confirm owner gates for PR #${number}: ${error.message}`,
    );
  }
}

// Reports the footprint and unresolved surfaces on every run.
async function deletionsRefused(connection, number, branch, head, report) {
  let evidence;
  try {
    evidence = await declaredDeletions(connection, number, branch, head);
  } catch (error) {
    if (["forbidden", "unauthenticated"].includes(error.reason)) throw error;
    return needsOwner(
      `Could not check declared deletions for ${head}: ${error.message}`,
    );
  }
  for (const line of evidence.report) report(line);
  if (evidence.failures.length)
    return needsOwner(
      `Declared deletions refuse the merge: ${evidence.failures.join(" ")} Leave the PR open for the owner.`,
    );
}

export async function main(argv = process.argv.slice(2), connection) {
  const [number, head, mode, ...extra] = argv;
  if (
    !/^[1-9]\d*$/.test(number ?? "") ||
    !/^[a-f0-9]{40}$/i.test(head ?? "") ||
    (mode !== undefined && mode !== "--hand") ||
    extra.length
  ) {
    throw new Error("Usage: node merge.mjs <number> <head SHA> [--hand]");
  }
  connection ??= connectionFor();
  const outcome = await mergePull(Number(number), head, connection, {
    factory: mode !== "--hand",
    report: (line) => console.error(line),
  });
  if (outcome.code === 0) process.stdout.write(`${outcome.detail}\n`);
  else {
    console.error(outcome.detail);
    process.exitCode = outcome.code;
  }
}

// The landing command consumes typed outcomes. The CLI above keeps the
// standalone exit codes, diagnostics and explicit squash message.
export async function mergePull(
  number,
  head,
  connection,
  {
    report = (_line) => {},
    factory = true,
    preflight = false,
    expectedBody = undefined,
    expectedTitle = undefined,
    expectedRevision = undefined,
    verify = async (_pull, _configuration) => {},
    verifyFinal = async (_pull, _validation) => true,
    write = async (operation) => operation(),
    classifyRefusal = false,
  } = {},
) {
  const pullRequest = await connection.pullRequests.pullRequest(Number(number));
  if (pullRequest.headCommit !== head) return retry();
  const initialGate = await gated(connection, number);
  if (initialGate) return initialGate;
  let configuration;
  try {
    configuration = await trustedReviewConfiguration(connection, {
      requiredChecks: true,
      hostedOnly: preflight || classifyRefusal,
    });
  } catch (error) {
    if (error instanceof InvalidTrustedReviewConfiguration)
      return needsOwner(error.message);
    throw error;
  }
  if ((preflight || classifyRefusal) && configuration.location !== "github")
    return result(
      1,
      "error",
      `Unsupported required-check location ${configuration.location}. Land supports github checks.`,
    );
  if (
    !factory &&
    skipsExternalReview(configuration.policy, pullRequest.author?.login)
  ) {
    const reviews = await connection.pullRequests.reviews(Number(number));
    if (
      !reviews.some(
        (review) =>
          review.state !== "PENDING" && completeReview(review.body, head),
      )
    ) {
      return result(
        5,
        "review-needed",
        `Post a complete review of ${head} with round.mjs --post, then rerun merge.mjs; ${configuration.evidence}.`,
      );
    }
  }
  if (await connection.pullRequests.mergesThroughQueue(Number(number))) {
    return needsOwner(
      "The base branch requires a merge queue, which cannot apply the explicit squash message CONTRIBUTING.md requires; needs the owner.",
    );
  }
  let branch;
  let freshness;
  let stale;
  try {
    const repository = await requestData(connection, {
      path: `/repos/${connection.repository.path}`,
    });
    branch = repository?.default_branch;
    if (
      typeof branch !== "string" ||
      !branch ||
      pullRequest.baseBranch !== branch
    )
      return needsOwner(
        "Could not confirm the PR targets the current default branch; needs the owner.",
      );
    freshness = await requiresFreshness(
      connection,
      branch,
      repository.private === true,
    );
    if (!freshness)
      return needsOwner(
        "No GitHub rule requires an up-to-date branch with passing checks; unattended merging stops until the owner adds it.",
      );
    stale = await baseIsStale(connection, branch, head);
    if (stale && !preflight) return staleBase();
    if (
      expectedRevision !== undefined &&
      configuration.revision !== expectedRevision
    )
      return needsOwner(
        "The trusted required-check declaration changed. Re-establish current validation.",
      );
  } catch (error) {
    return unreadableFreshness(error);
  }
  const { blocked: hold } = await held(
    connection,
    configuration.revision,
    number,
  );
  if (hold) return hold;
  const deletion = await deletionsRefused(
    connection,
    number,
    branch,
    head,
    report,
  );
  if (deletion) return deletion;
  if (preflight)
    return stale ? staleBase() : result(0, "ready", "Merge preflight passed.");
  const readValidation = async () =>
    currentHeadValidation(
      await currentHeadCheckEvidence(connection, head),
      configuration.requiredChecks,
      configuration.resultAccount,
    );
  const invalidChecks = (validation, detail) =>
    result(
      2,
      validation.failing.length ? "failed" : "pending",
      detail,
      validation.failing[0]?.link,
    );
  let validation;
  try {
    // Off Actions, no workflow reports a result; the declaration is the gate.
    if (freshness === "plan-limited" && configuration.location === "github") {
      const workflowPath = ".github/workflows/pr-metadata.yml";
      const workflow = await requestData(connection, {
        path: `/repos/${connection.repository.path}/contents/${workflowPath}?ref=${encodeURIComponent(branch)}`,
      });
      if (workflow?.type !== "file" || workflow.path !== workflowPath)
        return needsOwner(
          "Could not confirm the default-branch PR metadata workflow; needs the owner.",
        );
    }
    validation = await readValidation();
    const required = validation.checks.filter((check) =>
      configuration.requiredChecks.includes(check.name),
    );
    if (validation.checksPending || validation.failing.length) {
      return invalidChecks(
        validation,
        `Current-head validation has not succeeded for ${head}; required checks: ${
          required
            .filter((check) => check.state !== "pass")
            .map((check) => `${check.name} (${check.state})`)
            .join(", ") || "observed checks/workflow attempts"
        }; ${configuration.evidence}.`,
      );
    }
    const threads = await unresolvedReviewerThreads(
      connection,
      Number(number),
      configuration.reviewer,
    );
    if (threads.length) {
      return result(
        6,
        "review-needed",
        `Unresolved configured-reviewer threads: ${threads.join(", ")}; ${configuration.evidence}. Resolve the threads and rerun merge.mjs.`,
      );
    }
  } catch (error) {
    if (["forbidden", "unauthenticated"].includes(error.reason)) throw error;
    return needsOwner(
      `Could not establish required-check or reviewer-thread evidence for ${head}; required names: ${configuration.requiredChecks.join(", ")}; ${configuration.evidence}: ${error.message}`,
    );
  }
  await verify(pullRequest, configuration);
  if (factory) {
    const reviews = await connection.pullRequests.reviews(number);
    // GitHub lists reviews in submission order, including across pages.
    const latest = reviews.findLast((review) => {
      if (
        review.commit !== head ||
        !review.submittedAt ||
        !review.author?.login ||
        ["PENDING", "DISMISSED"].includes(review.state)
      )
        return false;
      return (
        review.state === "CHANGES_REQUESTED" ||
        completeReview(review.body, head)
      );
    });
    if (
      !latest ||
      latest.state === "CHANGES_REQUESTED" ||
      !holdingReview(latest.body, head)
    )
      return result(
        5,
        "review-needed",
        `Factory delivery requires a submitted holding review of ${head}; round.mjs prints its template. Settle open findings before merging; ${configuration.evidence}.`,
      );
  }
  const { blocked: finalHold, skip } = await held(
    connection,
    configuration.revision,
    number,
    factory,
  );
  if (finalHold) return finalHold;
  const finalGate = await gated(connection, number, skip);
  if (finalGate) return finalGate;
  // All additional evidence reads precede the final destination and ancestry checks.
  let finalPull;
  try {
    finalPull = await connection.pullRequests.pullRequest(number);
  } catch (error) {
    return unreadableFreshness(error);
  }
  if (finalPull.headCommit !== head) return retry();
  if (
    expectedBody !== undefined &&
    (finalPull.state !== "open" ||
      finalPull.body !== expectedBody ||
      finalPull.title !== expectedTitle)
  )
    return needsOwner(
      "The PR title, body or state changed. Re-establish its delivery evidence.",
    );
  if ((await verifyFinal(finalPull, validation)) === false)
    return result(2, "pending", "Final delivery evidence is pending.");
  try {
    const finalRepository = await requestData(connection, {
      path: `/repos/${connection.repository.path}`,
    });
    if (
      finalRepository?.default_branch !== branch ||
      finalPull.baseBranch !== branch ||
      (freshness === "plan-limited" && finalRepository.private !== true)
    )
      return needsOwner("The PR destination changed; needs the owner.");
    if (await baseIsStale(connection, branch, head)) return staleBase();
  } catch (error) {
    return unreadableFreshness(error);
  }
  let mergedCommit;
  try {
    mergedCommit = await write(() =>
      connection.pullRequests.squashMerge(number, {
        expectedHead: head,
        title: `${expectedTitle ?? pullRequest.title} (#${number})`,
        body: expectedBody ?? pullRequest.body ?? "",
      }),
    );
  } catch (error) {
    // A permission refusal stands; no further requests or alternate identity.
    if (["forbidden", "unauthenticated"].includes(error.reason)) throw error;
    if (
      (await connection.pullRequests.pullRequest(Number(number))).headCommit !==
      head
    )
      return retry();
    try {
      if (await baseIsStale(connection, branch, head)) return staleBase();
    } catch (readError) {
      return unreadableFreshness(readError);
    }
    if (classifyRefusal && error.status === 405) {
      const validation = await readValidation();
      if (validation.checksPending || validation.failing.length)
        return invalidChecks(
          validation,
          "GitHub refused the merge while current-head validation was unsettled.",
        );
    }
    if (
      error.reason === "invalidResponse" &&
      error.message === "GitHub answered the merge without merging."
    )
      return needsOwner("The pull request did not merge; needs the owner.");
    throw error;
  }
  if (
    (await connection.pullRequests.pullRequest(Number(number))).state !==
    "merged"
  ) {
    return needsOwner("The pull request did not merge; needs the owner.");
  }
  return result(0, "merged", mergedCommit);
}

if (import.meta.main ?? executedAsScript(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
