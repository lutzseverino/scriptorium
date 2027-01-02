#!/usr/bin/env node
// The commands a repository runs itself when the small Repo Standards installed
// Repo Canon. They give the scripts beside them the request the older Repo
// Standards CLI sends.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const usage = `node operations/repo-canon.mjs check
  Finds broken links and missing indexes in the documentation.
node operations/repo-canon.mjs setup [--overwrite]
  Sets this GitHub repository's labels, merge settings and required check.`;

const projectRoot = fileURLToPath(new URL("..", import.meta.url)).replace(
  /[\\/]$/,
  "",
);

function run(script, request) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [fileURLToPath(new URL(script, import.meta.url))],
    {
      encoding: "utf8",
      input: JSON.stringify({
        format: "repo-standards/operation/v2",
        projectRoot,
        ...request,
      }),
    },
  );
  if (status !== 0) {
    process.stderr.write(stderr);
    process.exitCode = 1;
    return;
  }
  const result = JSON.parse(stdout);
  // The older CLI ran the setup during an adoption or update. Here it's run alone.
  console.log(
    result.message
      .replace("run the next adoption or update", "run this setup again")
      .replace("the next adoption or update", "running this setup again"),
  );
  if (!["passed", "unchanged", "changed"].includes(result.status))
    process.exitCode = 1;
  if (result.status === "confirmation-required")
    console.log("To replace those values, add --overwrite.");
}

const [command, ...options] = process.argv.slice(2);
if (command === "check" && options.length === 0) {
  // Installed files link to optional ones, and aren't this repository's to fix.
  // Repo Canon itself has a source manifest and owns all its documents.
  const record = `${projectRoot}/.repo-standards.json`;
  const installed =
    !existsSync(record) && existsSync(`${projectRoot}/standards.json`)
      ? {}
      : JSON.parse(readFileSync(record, "utf8")).files;
  const documents = execFileSync(
    "git",
    [
      "ls-files",
      "-zco",
      "--exclude-standard",
      "--",
      ":(glob)*.md",
      ":(glob)**/docs/**/*.md",
    ],
    { cwd: projectRoot, encoding: "utf8" },
  )
    .split("\0")
    .filter((path) => path && !(path in installed));
  // An app's own docs folder counts once it has one of these indexes.
  const paths = documents.filter((path) => {
    const [, folder] = path.match(/^(.+?\/docs\/)/) ?? [];
    return (
      !folder ||
      path.startsWith("docs/") ||
      ["usage", "development", "adr", "agents"].some((category) =>
        documents.includes(`${folder}${category}/README.md`),
      )
    );
  });
  run("check-documentation.mjs", {
    invocation: "check",
    operation: { phase: "checks" },
    allowedTargets: { paths, directories: [] },
  });
} else if (
  command === "setup" &&
  options.every((option) => option === "--overwrite")
) {
  for (const script of [
    "setup-github-labels.mjs",
    "setup-github-pr-integration.mjs",
  ])
    run(script, {
      operation: { phase: "fixes" },
      allowedTargets: { paths: [], directories: [] },
      overwriteAllowed: options.length > 0,
    });
  if (!existsSync(`${projectRoot}/.github/required-checks.json`))
    console.log(
      'Add .github/required-checks.json, which babysit needs to merge. List every check a pull request must pass: {"version":1,"checks":["PR metadata"]}',
    );
} else {
  console.error(usage);
  process.exitCode = 1;
}
