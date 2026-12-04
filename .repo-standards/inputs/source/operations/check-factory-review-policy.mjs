import { readReviewPolicy } from "../.agents/skills/babysit/review-policy.mjs";
import { runLocalCheck } from "./lib/local-check.mjs";

const target = ".github/factory-review-policy.json";

runLocalCheck(
  "Factory review policy",
  (projectRoot) =>
    readReviewPolicy(projectRoot)
      ? `${target} is valid.`
      : "No factory review policy is configured.",
  (message) => {
    const prefix = `${target}: `;
    const reason = message.startsWith(prefix)
      ? message.slice(prefix.length)
      : message;
    return `Correct ${target} to match the github-repository-configuration rules: ${reason}`;
  },
);
