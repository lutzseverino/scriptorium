import {
  readRequiredChecks,
  requiredChecksTarget,
} from "../.agents/skills/babysit/required-checks.mjs";
import { runLocalCheck } from "./lib/local-check.mjs";

runLocalCheck(
  "Required-check",
  (projectRoot) => {
    readRequiredChecks(projectRoot);
    return `${requiredChecksTarget} is valid.`;
  },
  (reason) =>
    `Correct ${requiredChecksTarget} to match the github-repository-configuration rules: ${reason}`,
);
