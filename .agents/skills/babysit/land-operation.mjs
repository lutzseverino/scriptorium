import { gitDelivery } from "./land-git.mjs";
import {
  carryReview,
  currentDeliveryEdit,
  deliveryBody,
  metadataEvidence,
  precedingRevision,
  prRevision,
  reviewEvidence,
  validateDeliveryBody,
} from "./land-evidence.mjs";
import { LandingStop } from "./land-deadline.mjs";
import { mergePull } from "./merge.mjs";
import {
  pullDestination,
  readPullDestination,
  requestData,
} from "./platform.mjs";
import { requestReview } from "./request.mjs";
import { decide, observeWait, settledReviewer } from "./wait.mjs";
import { runtimeModule } from "./runtime-module.mjs";
import { HeadBranchLinks } from "./body-links.mjs";
import {
  InvalidTrustedReviewConfiguration,
  trustedReviewConfiguration,
} from "./trusted-review-config.mjs";

const { connect } =
  /** @type {typeof import("../../../vendor/postern/postern.mjs")} */ (
    await import(runtimeModule("vendor/postern/postern.mjs"))
  );

const stop = (outcome, detail, evidence = undefined) => {
  throw new LandingStop(outcome, detail, evidence);
};

class DestinationAdvanced extends Error {}

function mergeStop(outcome) {
  stop(
    outcome.kind === "changed" ? "review-needed" : outcome.kind,
    outcome.detail,
    outcome.evidence,
  );
}

function remoteRepository(remote) {
  const match =
    /^(?:(?:https:\/\/|ssh:\/\/(?:git@)?)github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)\/?$/i.exec(
      remote,
    );
  return match?.[1].replace(/\.git$/i, "").toLowerCase();
}

async function configurationFor(connection) {
  try {
    const configuration = await trustedReviewConfiguration(connection, {
      requiredChecks: true,
      hostedOnly: true,
    });
    if (configuration.location !== "github")
      stop(
        "error",
        `Unsupported required-check location ${configuration.location}. Land supports github checks.`,
      );
    return configuration;
  } catch (error) {
    if (error instanceof InvalidTrustedReviewConfiguration)
      stop("owner", error.message);
    throw error;
  }
}

export async function executeLanding(input, progress, attempt, fetch) {
  const { number, repository, validate, ownerApproval } = input;
  const root = (
    await attempt.run("git", ["rev-parse", "--show-toplevel"])
  ).trim();
  const git = gitDelivery(attempt, root);
  const verifyOrigin = async () => {
    for (const flags of [[], ["--push"]]) {
      const remote = await git.value(
        "remote",
        "get-url",
        ...flags,
        "--all",
        "origin",
      );
      if (remoteRepository(remote) !== repository.toLowerCase())
        stop(
          "owner",
          "The origin fetch or push URL does not identify this PR's repository.",
        );
    }
  };
  await verifyOrigin();
  const connectionOptions = {
    credential: () => attempt.credential(root),
    fetch: attempt.fetch(fetch),
  };
  const connection = connect(
    `https://github.com/${repository}`,
    connectionOptions,
  );

  // Refreshes never check out the PR branch in the caller's worktree.
  let destination = await git.refresh();
  const original = {
    head: input.head,
    base: undefined,
    id: input.id,
    url: input.url,
    source: undefined,
  };
  let integrated = { head: original.head, base: undefined };
  let carried;
  const updates = [];
  let written = 0;
  let metadata;
  let expectedBody;
  let expectedTitle;
  let branch;
  let nodeId;
  const pushTimes = new Map();
  const checkReview = (pull, carriedReview = carried) =>
    reviewEvidence(
      connection,
      pull,
      original,
      carriedReview,
      ownerApproval,
      updates,
    );
  const ensureMergePreflight = async () => {
    const policy = await mergePull(number, integrated.head, connection, {
      factory: false,
      preflight: true,
    });
    if (!["ready", "stale"].includes(policy.kind)) mergeStop(policy);
    return policy;
  };

  const headContext = () =>
    `PR #${number} on origin ${branch ?? "(head branch unverified)"} → ${destination.branch}@${destination.base}`;
  const headChanged = (observed, source = "GitHub") =>
    stop(
      "review-needed",
      `PR head changed for ${headContext()}. Expected ${integrated.head}; ${source} returned ${observed}.`,
    );
  const readPull = async () => {
    const pull = await connection.pullRequests.pullRequest(number);
    if (
      pull.state !== "open" ||
      pull.crossRepository ||
      pull.repository.toLowerCase() !== repository.toLowerCase() ||
      pull.number !== number ||
      (nodeId && pull.nodeId !== nodeId) ||
      pull.baseBranch !== destination.branch ||
      (branch && pull.headBranch !== branch)
    )
      stop(
        "owner",
        `PR identity or destination changed for ${headContext()}. Expected head ${integrated.head}${nodeId ? ` on PR node ${nodeId}` : ""}; GitHub returned ${pull.repository}#${pull.number} (${pull.nodeId}, ${pull.state}) ${pull.headBranch}@${pull.headCommit} → ${pull.baseBranch}.`,
      );
    if (
      expectedBody !== undefined &&
      (pull.body !== expectedBody || pull.title !== expectedTitle)
    )
      stop(
        "owner",
        "The PR title or body changed. Re-establish its delivery evidence.",
      );
    return pull;
  };
  const live = async () => {
    const pull = await readPull();
    if (pull.headCommit !== integrated.head) headChanged(pull.headCommit);
    return pull;
  };

  // Only this transition follows a successful validated lease. A stale
  // platform observation is actionable while Git still confirms that push.
  // A later destination tip is an advance, which the delivery loop updates.
  const confirmReplacement = async (previous) => {
    for (;;) {
      const pull = await readPull();
      if (![previous.head, integrated.head].includes(pull.headCommit))
        headChanged(pull.headCommit);
      progress.confirmation = `Replacement confirmation for ${headContext()}. Expected ${integrated.head}; PR read returned ${pull.headCommit}.`;
      const current = await readPullDestination(connection, number);
      if (current.id !== nodeId || current.branch !== destination.branch)
        stop(
          "owner",
          `PR identity or destination changed for ${headContext()}. Expected head ${integrated.head} on PR node ${nodeId}; destination read returned ${current.branch}@${current.base} with head ${current.head} on PR node ${current.id}.`,
        );
      if (![previous.head, integrated.head].includes(current.head))
        headChanged(current.head, "GitHub's destination read");
      progress.confirmation += ` Destination read returned head ${current.head}.`;
      const confirmed =
        pull.headCommit === integrated.head && current.head === integrated.head;
      if (confirmed) {
        await checkReview(pull, null);
        await verifyEdit(pull);
      }
      await verifyOrigin();
      await git.verifyRemoteHead(branch, integrated.head, destination);
      if (confirmed) {
        delete progress.confirmation;
        return pull;
      }
      await attempt.pause();
    }
  };

  const requireDestination = async (pull) => {
    const current = await pullDestination(connection, pull);
    if (current.base !== destination.base)
      stop(
        "owner",
        "Git and GitHub disagree on the destination tip. Re-establish the live destination.",
      );
  };

  let pull = await live();
  await requireDestination(pull);
  const firstConfiguration = await configurationFor(connection);
  if (firstConfiguration.revision !== destination.base)
    stop(
      "owner",
      "Git and the trusted default-branch declaration disagree on the destination tip.",
    );
  branch = pull.headBranch;
  nodeId = pull.nodeId;
  expectedBody = pull.body;
  expectedTitle = pull.title;
  await ensureMergePreflight();
  let bodyRevision = await prRevision(connection, pull);
  const verifyEdit = async (livePull) => {
    const revision = await prRevision(connection, livePull);
    if (revision.id !== bodyRevision.id || revision.count !== bodyRevision.count)
      stop(
        "owner",
        "The verified Delivery body was edited again. Refresh its metadata evidence.",
      );
    return revision;
  };
  await git.verifyRemoteHead(branch, original.head);
  await git.requireCommit(original.head);
  original.base = await git.value(
    "merge-base",
    original.head,
    destination.base,
  );
  integrated.base = original.base;

  const review = await checkReview(pull);
  original.source = review.source;
  attempt.completed("holding review verified");

  const verifyUpdate = async (proof, current) => {
    if (current.head !== integrated.head) headChanged(current.head);
    if (current.base !== destination.base) throw new DestinationAdvanced();
    return git.verifyUpdate(proof, current);
  };

  const observed = async (
    configuration,
    updatedFrom,
    carriedFrom = undefined,
  ) => {
    const state = await observeWait(
      number,
      pushTimes,
      configuration.reviewer,
      configuration.policy,
      configuration.requiredChecks,
      connection,
      updatedFrom,
      configuration.resultAccount,
      { verifyUpdate, serial: true, carriedFrom },
    );
    if (state.head !== integrated.head) headChanged(state.head);
    return {
      ...state,
      outcome: decide({ ...state, now: Date.now(), startedAt: 0, limitMs: 0 }),
    };
  };

  const enforceReviewer = ({ outcome, requestedAt }, previous) => {
    const state = outcome.reviewer;
    if (
      state &&
      (!settledReviewer(state) ||
        (state === "not requested" && requestedAt === null) ||
        (previous === "reviewed" && state !== "reviewed"))
    )
      stop(
        "review-needed",
        `Required external review is incomplete (${state}). Settle the review before delivery.`,
      );
  };
  const enforceWait = (evidence, previous = undefined) => {
    const { validation } = evidence;
    if (validation.failing.length)
      stop(
        "failed",
        `Validation failed: ${validation.failing.map(({ name }) => name).join(", ")}. Fix the failing checks before delivery.`,
        validation.failing[0].link,
      );
    enforceReviewer(evidence, previous);
  };

  // Each loop has either a confirmed stale base or pending validation.
  // Request and Delivery writes are done once per observed head.
  let configuration = firstConfiguration;
  const refreshAdvanced = async () => {
    const refreshed = await git.refresh();
    if (
      refreshed.branch !== destination.branch ||
      refreshed.base === destination.base
    )
      stop(
        "owner",
        "Could not confirm an advanced destination; re-establish the live base.",
      );
    destination = refreshed;
    configuration = await configurationFor(connection);
    metadata = undefined;
  };
  delivery: for (;;) {
    pull = await live();
    await requireDestination(pull);
    if (configuration.revision !== destination.base)
      stop(
        "owner",
        "The trusted check declaration changed while preparing delivery.",
      );
    const preflight = await ensureMergePreflight();
    if (integrated.base !== destination.base) {
      // Recheck review eligibility on the head that would be replaced.
      if (updates.length >= 3) stop("owner", "base did not settle");
      const prior = await observed(
        configuration,
        undefined,
        updates.length ? original.head : undefined,
      );
      enforceWait(prior);
      await checkReview(pull);
      const previous = integrated;
      integrated = await git.update({
        original,
        integrated,
        destination,
        branch,
        validate,
        beforePush: async () => {
          await ensureMergePreflight();
          if (configuration.reviewer) {
            enforceWait(
              await observed(configuration, undefined, prior.reviewHead),
              prior.outcome.reviewer,
            );
          }
          await checkReview(await live());
          await requireDestination(await live());
          await verifyOrigin();
          await verifyEdit(await live());
        },
      });
      progress.head = integrated.head;
      updates.push(integrated.head);
      metadata = undefined;
      if (ownerApproval !== "none")
        stop(
          "owner",
          `Replacement head ${integrated.head} was validated and pushed. Obtain renewed owner approval before delivery.`,
          pull.url,
        );
      pull = await confirmReplacement(previous);
      carried = await attempt.write("carried review", () =>
        carryReview(connection, pull, original, integrated, previous),
      );
      attempt.completed("carried review posted");
      await checkReview(pull);
    } else if (preflight.kind === "stale") {
      // The API observed a newer base after the local destination read.
      await refreshAdvanced();
      continue;
    }

    const updatedFrom = updates.length
      ? [original.base, original.head, integrated.base].join(":")
      : undefined;
    if (!metadata) {
      try {
        await requestReview(number, connection, {
          updatedFrom,
          configuration,
          verifyUpdate,
          readPull: live,
          allowRequest: false,
        });
      } catch (error) {
        if (error instanceof DestinationAdvanced) {
          await refreshAdvanced();
          continue delivery;
        }
        if (error instanceof HeadBranchLinks) stop("owner", error.message);
        throw error;
      }
    }

    for (;;) {
      pull = await live();
      const current = await pullDestination(connection, pull);
      if (current.base !== destination.base) break;
      let evidence;
      try {
        evidence = await observed(configuration, updatedFrom);
      } catch (error) {
        if (error instanceof DestinationAdvanced) break;
        throw error;
      }
      enforceWait(evidence);
      if (evidence.validation.checksPending) {
        await attempt.pause();
        continue;
      }

      if (!metadata) {
        const remainingUpdates = updates.slice(written);
        const managedEdit = currentDeliveryEdit(
          pull,
          configuration.revision,
          await verifyEdit(pull),
        );
        // A resumed edit still needs proof for the existing body. Rewriting
        // its metadata job link would itself create another edit to validate.
        if (!managedEdit || remainingUpdates.length) {
          await ensureMergePreflight();
          await checkReview(pull);
          const beforeEdit = await live();
          if (
            (await pullDestination(connection, beforeEdit)).base !==
            destination.base
          )
            break;
          const verifiedBeforeEdit = await verifyEdit(beforeEdit);

          // GitHub offers no conditional body write. Rebuild from the last
          // verified snapshot, then check whether the write skipped a revision.
          const writeBody = deliveryBody(
            beforeEdit,
            configuration,
            evidence.validation,
            validate,
            remainingUpdates,
            verifiedBeforeEdit,
          );
          if (writeBody !== beforeEdit.body) {
            const path = `/repos/${repository}/pulls/${number}`;
            const edited = await attempt.write("Delivery body edit", () =>
              requestData(connection, {
                method: "PATCH",
                path,
                body: { body: writeBody },
              }),
            );
            if (
              edited?.body !== writeBody ||
              edited?.head?.sha !== integrated.head
            )
              stop(
                "owner",
                "GitHub did not confirm the requested Delivery edit on this head.",
              );
            expectedBody = writeBody;
            pull = await live();
            const edit = await prRevision(connection, pull);
            const previous = precedingRevision(edit);
            if (
              !edit.id ||
              !edit.editor ||
              edit.id === verifiedBeforeEdit.id ||
              previous.count !== verifiedBeforeEdit.count ||
              previous.id !== verifiedBeforeEdit.id
            ) {
              if (
                edit.count > verifiedBeforeEdit.count + 1 &&
                edit.previous?.id &&
                edit.previous.id !== verifiedBeforeEdit.id
              )
                stop(
                  "owner",
                  `The Delivery write overwrote intervening PR body revision ${edit.previous.id}. Inspect the revision history before taking further action.`,
                );
              stop(
                "owner",
                "The Delivery edit's revision history could not be verified. Inspect the PR before taking further action.",
              );
            }
            bodyRevision = edit;
            metadata = {
              previousRuns: new Set(
                evidence.validation.runs.map(({ id }) => id),
              ),
              required: true,
            };
            written = updates.length;
            attempt.completed("Delivery body edit");
            validateDeliveryBody(pull);
            continue;
          }
        }
        metadata = {
          required: Boolean(managedEdit),
        };
        if (managedEdit) validateDeliveryBody(pull);
      }

      await verifyEdit(pull);
      let proof;
      if (metadata.required) {
        proof = await metadataEvidence(
          connection,
          evidence.validation,
          metadata,
          bodyRevision,
          pull,
        );
        if (proof.state === "pending") {
          await attempt.pause();
          continue;
        }
        if (proof.state === "unavailable")
          stop(
            "owner",
            "PR metadata settled without proof of the current Delivery body. Verify the trusted edit validation before retrying.",
            proof.link,
          );
        metadata.attestedRunId = proof.runId;
      }
      attempt.completed("PR metadata validated");

      let absentReview;
      const outcome = await mergePull(number, integrated.head, connection, {
        factory: false,
        expectedBody,
        expectedTitle,
        expectedRevision: configuration.revision,
        classifyRefusal: true,
        verifyFinal: async (currentPull, validation) => {
          if (configuration.reviewer) {
            const latest = await observed(
              configuration,
              undefined,
              updates.length ? original.head : undefined,
            );
            enforceWait(latest, evidence.outcome.reviewer);
            validation = latest.validation;
            const state = latest.outcome.reviewer;
            if (state && !["reviewed", "skipped"].includes(state)) {
              absentReview =
                state === "not requested"
                  ? "No review request was required for this head."
                  : latest.outcome.reviewerPhrase;
            }
          }
          await checkReview(currentPull);
          await verifyEdit(currentPull);
          return (
            !validation.checksPending &&
            (!proof ||
              validation.runs.some(
                (run) =>
                  run.id === proof.runId &&
                  run.run_attempt === proof.attempt &&
                  run.status === "completed" &&
                  run.conclusion === "success",
              ))
          );
        },
        write: (operation) => attempt.write("squash merge", operation),
      });
      if (outcome.kind === "merged") {
        attempt.completed("squash merge confirmed");
        if (absentReview) {
          const body = [
            "✅ **Delivered without configured review**",
            "",
            `Head \`${integrated.head}\` · ${absentReview}`,
            "",
            "<sub>Generated by AI</sub>",
          ].join("\n");
          try {
            const posted = await attempt.write(
              "absent-review delivery record",
              () =>
                requestData(connection, {
                  method: "POST",
                  path: `/repos/${repository}/issues/${number}/comments`,
                  body: { body },
                }),
            );
            if (posted?.body !== body)
              throw new Error(
                "GitHub did not confirm the absent-review delivery record.",
              );
          } catch (error) {
            throw new Error(
              `Squash merge ${outcome.detail} was confirmed. The absent-review record needs verification: ${error.message}`,
              { cause: error },
            );
          }
          attempt.completed("absent-review delivery record confirmed");
        }
        return outcome.detail;
      }
      if (outcome.kind === "pending") {
        await attempt.pause();
        continue;
      }
      if (outcome.kind === "stale") break;
      mergeStop(outcome);
    }

    await refreshAdvanced();
  }
}
