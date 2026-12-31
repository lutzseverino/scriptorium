#!/usr/bin/env node

import { executeLanding } from "./land-operation.mjs";
import { executedAsScript } from "./platform.mjs";
import { LandingAttempt } from "./land-deadline.mjs";

const usage =
  "Usage: land.mjs <number> <reviewed SHA> <holding-review URL> --validate '<cmd>' --max-duration <seconds> --owner-approval none|<review link>";
const exitCodes = {
  merged: 0,
  error: 1,
  "review-needed": 2,
  owner: 3,
  held: 4,
  failed: 5,
  timeout: 6,
};
const reviewLink =
  /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)#pullrequestreview-([1-9]\d*)$/i;
const fullHead = /^[a-f0-9]{40}$/i;

function options(argv, match) {
  const [number, head, url, ...flags] = argv;
  if (
    !match ||
    match[2] !== number ||
    !Number.isSafeInteger(Number(number)) ||
    !fullHead.test(head ?? "")
  )
    throw new Error(usage);
  const values = new Map();
  for (let index = 0; index < flags.length; index += 2) {
    const [flag, value] = flags.slice(index, index + 2);
    if (
      !["--validate", "--max-duration", "--owner-approval"].includes(flag) ||
      !value?.trim() ||
      values.has(flag)
    )
      throw new Error(usage);
    values.set(flag, value);
  }
  const validate = values.get("--validate");
  const ownerApproval = values.get("--owner-approval");
  const seconds = Number(values.get("--max-duration"));
  if (
    !validate ||
    !ownerApproval ||
    !Number.isFinite(seconds) ||
    seconds <= 0 ||
    seconds * 1000 > 2_147_483_647
  )
    throw new Error(usage);
  return {
    number: Number(number),
    head: head.toLowerCase(),
    url,
    repository: match[1],
    id: match[3],
    validate,
    ownerApproval,
    seconds,
  };
}

export async function main(
  argv = process.argv.slice(2),
  { fetch = globalThis.fetch } = {},
) {
  const match = reviewLink.exec(argv[2] ?? "");
  const target = match ? `${match[1]}#${match[2]}` : "unknown/unknown#0";
  const evidence = match
    ? `https://github.com/${match[1]}/pull/${match[2]}`
    : "https://github.com";
  const progress = {
    head: fullHead.test(argv[1] ?? "") ? argv[1].toLowerCase() : "0".repeat(40),
  };
  let attempt;
  try {
    const input = options(argv, match);
    attempt = new LandingAttempt(input.seconds);
    const commit = await executeLanding(input, progress, attempt, fetch);
    process.stdout.write(
      `merged ${target} ${progress.head.slice(0, 12)} squashed as ${commit.slice(0, 12)} https://github.com/${input.repository}/commit/${commit}\n`,
    );
    return exitCodes.merged;
  } catch (error) {
    const stop = attempt?.outcome(error);
    const outcome = stop?.outcome ?? "error";
    const confirmation =
      ["timeout", "error"].includes(outcome) && progress.confirmation
        ? ` ${progress.confirmation}`
        : "";
    const detail = ((stop?.message ?? error.message) + confirmation)
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim();
    const link = /^https:\/\/[^\s]+$/.test(stop?.evidence ?? "")
      ? stop.evidence
      : evidence;
    process.stdout.write(
      `${outcome} ${target} ${progress.head.slice(0, 12)} ${detail} ${link}\n`,
    );
    return exitCodes[outcome];
  } finally {
    attempt?.close();
  }
}

if (import.meta.main ?? executedAsScript(import.meta.url)) {
  process.exitCode = await main();
}
