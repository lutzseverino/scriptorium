import { credentialRefused, LandingStop } from "./land-deadline.mjs";
import { requestData } from "./platform.mjs";

const ownerStates = new Set(["state:owner", "state:grill", "state:reporter"]);
const reviewLink =
  /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)#pullrequestreview-([1-9]\d*)$/i;

export function verifyOwnerStates(issues) {
  for (const { number, repository, labels } of issues) {
    if (labels.some((label) => ownerStates.has(label)))
      throw new LandingStop(
        "owner",
        `Issue #${number} needs a decision. Resolve it before landing.`,
        `https://github.com/${repository}/issues/${number}`,
      );
  }
}

export function reviewIsLater(review, source) {
  const submitted = Date.parse(review.submittedAt);
  const original = Date.parse(source.submittedAt);
  return (
    submitted > original || (submitted === original && review.id > source.id)
  );
}

export async function verifyOwnerApproval(connection, pull, reviews, evidence) {
  if (evidence === "none") return;

  const fallback = " Use the existing babysit merge procedure.";
  const stop = (message) => {
    throw new LandingStop("owner", message + fallback, pull.url);
  };
  const link = reviewLink.exec(evidence);
  if (
    !link ||
    link[1].toLowerCase() !== pull.repository.toLowerCase() ||
    link[2] !== String(pull.number)
  )
    stop("Supply a native GitHub review on this PR for owner approval.");

  const repository = await requestData(connection, {
    path: `/repos/${connection.repository.path}`,
  }).catch((error) => {
    if (credentialRefused(error)) throw error;
    stop(`Could not establish the owning account: ${error.message}`);
  });
  const owner = repository?.owner;
  if (owner?.type !== "User" || typeof owner.login !== "string" || !owner.login)
    stop("Owner approval through land requires a user-owned repository.");

  const ownerLogin = owner.login.toLowerCase();
  const byOwner = (review) =>
    review.author &&
    !review.author.bot &&
    review.author.login.toLowerCase() === ownerLogin;
  const approval = reviews.find(({ id }) => String(id) === link[3]);
  if (
    !approval ||
    approval.state !== "APPROVED" ||
    approval.commit !== pull.headCommit ||
    !approval.submittedAt ||
    !byOwner(approval)
  )
    stop(
      "The owning user's native approval must still approve the full current head.",
    );

  const viewer = await connection.access.viewer().catch((error) => {
    if (credentialRefused(error)) throw error;
    stop(`Could not establish the merging account: ${error.message}`);
  });
  if (!viewer?.login || viewer.login.toLowerCase() === ownerLogin)
    stop(
      "The owning approver must differ from the merging account identified by GitHub.",
    );

  if (
    reviews.some(
      (review) =>
        review.state === "CHANGES_REQUESTED" &&
        byOwner(review) &&
        reviewIsLater(review, approval),
    )
  )
    stop("The owning user requested changes after the supplied approval.");
}
