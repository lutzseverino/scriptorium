import {
  readReviewer,
  reviewerTarget,
} from "../.agents/skills/babysit/pull-request-reviewer.mjs";
import { runLocalCheck } from "./lib/local-check.mjs";

runLocalCheck(
  "Reviewer",
  (projectRoot) =>
    readReviewer(projectRoot)
      ? `${reviewerTarget} is valid.`
      : "No pull request reviewer is configured.",
  (reason) =>
    `Correct ${reviewerTarget} to match the github-repository-configuration rules: ${reason}`,
);
