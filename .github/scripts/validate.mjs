#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import {
  metadataEditAnnotation,
  metadataEditDigest,
} from "./validate-pr-metadata.mjs";
import { connect } from "../../vendor/postern/postern.mjs";
import {
  actionsValidatorLogin,
  sourceReadCredentialName,
  specificationSourceConnections,
} from "../../vendor/repo-canon/validate-issue-contract.mjs";
import {
  validate,
  executedAsScript,
} from "../../vendor/repo-canon/validate.mjs";

// Only this trusted trigger reads GitHub's event. PR metadata remains the
// pull_request_target snapshot: no later read or proposed-head code is used.
/** @param {string} kind @param {NodeJS.ProcessEnv} [environment] @param {{ fetch?: typeof globalThis.fetch, timeoutMs?: number, resolveBoundary?: any }} [options] */
export async function githubValidation(
  kind,
  environment = process.env,
  options = {},
) {
  const payload = JSON.parse(
    await readFile(environment.GITHUB_EVENT_PATH, "utf8"),
  );
  if (kind === "pr-metadata") {
    const pull = payload.pull_request;
    const result = await validate({
      kind,
      pullRequest: {
        title: pull?.title,
        body: pull?.body,
      },
    });
    if (
      result === 0 &&
      environment.GITHUB_EVENT_NAME === "pull_request_target" &&
      payload.action === "edited" &&
      payload.changes?.body &&
      Number.isSafeInteger(pull.number) &&
      /^[0-9a-f]{40}$/.test(pull.head?.sha ?? "")
    ) {
      const digest = metadataEditDigest({
        number: pull.number,
        head: pull.head.sha,
        title: pull.title,
        body: pull.body,
      });
      console.log(`::notice title=${metadataEditAnnotation}::${digest}`);
    }
    return result;
  }
  const connectionOptions = {
    credential: environment.GITHUB_TOKEN,
    relationshipSections: { parent: "Parent", blockedBy: "Blocked by" },
    ...options,
  };
  const connection = connect(
    `https://github.com/${environment.GITHUB_REPOSITORY}`,
    connectionOptions,
  );
  let event;
  if (environment.GITHUB_EVENT_NAME === "repository_dispatch") {
    const number = payload.client_payload?.issue;
    if (
      payload.action !== "repo-canon-issue-contract" ||
      !Number.isSafeInteger(number) ||
      number < 1
    )
      throw new Error(
        "Contract evaluation dispatch needs a positive issue number.",
      );
    event = {
      platform: "github",
      repository: environment.GITHUB_REPOSITORY,
      issue: number,
      kind: "edited",
      actor: {
        login: payload.sender?.login ?? null,
        bot: payload.sender?.type === "Bot",
      },
      label: null,
      openingLabels: null,
      bodyChanged: null,
      comment: null,
    };
  } else {
    event = await connection.issueTracker.issueEvent({
      name: environment.GITHUB_EVENT_NAME,
      payload,
    });
  }
  const actingConnectionFor = (path) =>
    connect(`https://github.com/${path}`, connectionOptions);
  return validate(
    { kind, event },
    connection,
    (reference) =>
      actingConnectionFor(reference.repository).issueTracker.issue(
        reference.number,
      ),
    options.resolveBoundary,
    specificationSourceConnections(connection, actingConnectionFor, {
      credential: environment[sourceReadCredentialName],
      fetch: connectionOptions.fetch,
      timeoutMs: connectionOptions.timeoutMs,
    }),
    { validatorLogin: actionsValidatorLogin },
  );
}

if (import.meta.main ?? executedAsScript(import.meta.url)) {
  try {
    process.exitCode = await githubValidation(process.argv[2]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
