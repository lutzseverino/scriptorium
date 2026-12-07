import type { Review } from "@lutzseverino/postern";
// @ts-expect-error The installed Repo Canon review reader has no TypeScript declarations.
import { readReview } from "../.agents/skills/babysit/review-outcome.mjs";

export const handBackLimit = 1;
export const implementationAttemptLimit = handBackLimit + 1;

export type ImplementationReviews = {
  nonHoldingHeads: string[];
  holdingHeads: string[];
};

// Postern returns the PR's reviews in platform order, oldest first. A later
// complete review replaces that head's verdict, regardless of its author.
export function implementationReviews(
  reviews: readonly Review[],
): ImplementationReviews {
  const assessments = new Map<string, boolean>();
  for (const review of reviews) {
    if (review.state === "PENDING") continue;
    const assessment = readReview(review.body);
    if (
      assessment?.complete &&
      /^[0-9a-f]{40}$/.test(assessment.head) &&
      assessment.head === review.commit
    )
      assessments.set(assessment.head, assessment.holds);
  }
  const nonHoldingHeads: string[] = [];
  const holdingHeads: string[] = [];
  for (const [head, holds] of assessments)
    (holds ? holdingHeads : nonHoldingHeads).push(head);
  return { nonHoldingHeads, holdingHeads };
}

export function implementationLimitFailure(
  pullRequest: number,
  reviews: ImplementationReviews,
): string | undefined {
  const { nonHoldingHeads } = reviews;
  if (nonHoldingHeads.length < implementationAttemptLimit) return undefined;
  const heads = nonHoldingHeads.slice(0, implementationAttemptLimit).join(", ");
  const additional = nonHoldingHeads.length - implementationAttemptLimit;
  return `PR #${pullRequest} review rounds did not converge after two implementation attempts (one hand-back allowed). Factory implementation is at its limit. Non-holding reviewed heads: ${heads}${additional ? ` and ${additional} more` : ""}`;
}
