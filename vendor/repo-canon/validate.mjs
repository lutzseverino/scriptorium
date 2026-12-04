#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { connect } from "../postern/postern.mjs";
import {
  actingLogin,
  runIssueContractValidation,
  sourceReadCredentialName,
  specificationSourceConnections,
} from "./validate-issue-contract.mjs";
import { validatePullRequestMetadata } from "../../.github/scripts/validate-pr-metadata.mjs";

// All paths consume neutral input; the trusted trigger owns event decoding.
export async function validate(
  input,
  connection,
  resolveIssue,
  resolveBoundary,
  sourceConnectionFor,
  {
    credential,
    validatorLogin,
  } = /** @type {{ credential?: string, validatorLogin?: string }} */ ({}),
) {
  if (input.kind === "issue-contract")
    return runIssueContractValidation(
      input.event,
      connection,
      resolveIssue,
      undefined,
      undefined,
      undefined,
      undefined,
      resolveBoundary,
      sourceConnectionFor,
      validatorLogin ?? (await actingLogin(connection)),
    );
  if (input.kind === "pr-metadata" && typeof input.pullRequest === "number") {
    const pullRequest = await connection.pullRequests.pullRequest(
      input.pullRequest,
    );
    const result = validatePullRequestMetadata(pullRequest);
    await postStatus(
      connection,
      pullRequest.headCommit,
      "PR metadata",
      result === 0 ? "success" : "failure",
    );
    return result;
  }
  if (input.kind === "pr-metadata")
    return validatePullRequestMetadata(input.pullRequest);
  if (input.kind === "check-command")
    return runCheckCommand(input, connection, credential);
  throw new Error(
    "Choose issue-contract or pr-metadata validation, or check-command.",
  );
}

// Seam (deferred): off-Actions status contexts, also read by .agents/skills/babysit/required-checks.mjs; consumers: 2; extract at 3.
const checkContexts = { runner: "Runner checks", review: "Review rerun" };

async function runCheckCommand(input, connection, credential) {
  if (
    typeof input.role !== "string" ||
    !Object.hasOwn(checkContexts, input.role) ||
    !/^[a-f0-9]{40}$/.test(input.head) ||
    typeof input.checkout !== "string" ||
    !input.checkout.trim() ||
    typeof input.command !== "string" ||
    !input.command.trim()
  )
    throw new Error(
      "Provide an exact head SHA, checkout, command and runner or review role.",
    );
  if (typeof credential !== "string" || !credential)
    throw new Error(
      "Provide the posting credential to check-command validation.",
    );
  const context = checkContexts[input.role];
  /** @type {import("node:child_process").ExecFileSyncOptionsWithStringEncoding} */
  const gitOptions = {
    cwd: input.checkout,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    ),
  };
  const head = execFileSync("git", ["rev-parse", "HEAD"], gitOptions).trim();
  if (head !== input.head)
    throw new Error("Checkout HEAD differs from the requested head SHA.");
  if (
    execFileSync(
      "git",
      [
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ],
      gitOptions,
    )
  )
    throw new Error("Checkout has uncommitted changes.");
  await postStatus(connection, head, context, "pending");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name, value]) =>
        name !== "POSTERN_TOKEN" &&
        name !== sourceReadCredentialName &&
        value !== credential,
    ),
  );
  const result = await new Promise((resolve) => {
    const child = spawn(input.command, {
      cwd: input.checkout,
      shell: true,
      stdio: "inherit",
      env,
    });
    child.once("error", () => resolve(1));
    child.once("close", (code) => resolve(code === 0 ? 0 : 1));
  });
  await postStatus(
    connection,
    head,
    context,
    result === 0 ? "success" : "failure",
  );
  return result;
}

async function postStatus(connection, head, context, state) {
  await connection.access.request({
    method: "POST",
    path: `/repos/${connection.repository.path}/statuses/${head}`,
    body: { context, state },
  });
}

export function executedAsScript(url) {
  if (!process.argv[1]) return false;
  return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
}

/** @param {string[]} [argv] @param {{ credential?: string, fetch?: typeof globalThis.fetch, timeoutMs?: number, resolveBoundary?: any }} [connectionOptions] */
export async function main(
  argv = process.argv.slice(2),
  connectionOptions = {},
) {
  if (argv.length !== 1)
    throw new Error(
      "Usage: node vendor/repo-canon/validate.mjs <neutral-input.json>",
    );
  const input = JSON.parse(await readFile(argv[0], "utf8"));
  const options = {
    credential: process.env.POSTERN_TOKEN,
    ...connectionOptions,
    relationshipSections: { parent: "Parent", blockedBy: "Blocked by" },
  };
  const connection =
    input.kind === "issue-contract" ||
    input.kind === "check-command" ||
    (input.kind === "pr-metadata" && typeof input.pullRequest === "number")
      ? connect(input.repository, options)
      : undefined;
  const actingConnectionFor = (path) =>
    connect({ ...connection.repository, path }, options);
  const sourceConnectionFor =
    input.kind === "issue-contract"
      ? specificationSourceConnections(connection, actingConnectionFor, {
          credential: process.env[sourceReadCredentialName],
          fetch: options.fetch,
          timeoutMs: options.timeoutMs,
        })
      : undefined;
  return validate(
    input,
    connection,
    (reference) =>
      actingConnectionFor(reference.repository).issueTracker.issue(
        reference.number,
      ),
    connectionOptions.resolveBoundary,
    sourceConnectionFor,
    { credential: options.credential },
  );
}

if (import.meta.main ?? executedAsScript(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
