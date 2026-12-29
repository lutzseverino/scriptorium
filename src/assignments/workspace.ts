// The private copy a worker edits. Its Git directory sits outside the copy,
// where the worker's sandbox cannot write, and every host Git call names both,
// so nothing a worker leaves behind redirects or configures them.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hostGitEnvironment, localGitEnvironment } from "../git.ts";

export type Workspace = { tree: string; git: string };

export function git(cwd: string, args: string[]): string {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const { status, stdout, stderr, error } = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: localGitEnvironment(hostGitEnvironment(environment)),
  });
  if (error) throw error;
  if (status !== 0)
    throw new Error(`git ${args[0]} failed: ${stderr.trim() || status}`);
  return stdout.trim();
}

const inside = (workspace: Workspace, args: string[]) =>
  git(workspace.tree, [
    `--git-dir=${workspace.git}`,
    `--work-tree=${workspace.tree}`,
    ...args,
  ]);

export const resolveRevision = (repository: string, revision: string) =>
  git(repository, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${revision}^{commit}`,
  ]);

export function branchExists(repository: string, branch: string): boolean {
  return (
    git(repository, ["for-each-ref", "--format=x", `refs/heads/${branch}`]) !==
    ""
  );
}

export function discard(workspace: Workspace): void {
  for (const path of [workspace.tree, workspace.git])
    rmSync(path, { recursive: true, force: true });
}

export function prepare(
  workspace: Workspace,
  repository: string,
  branch: string | null,
  base: string,
  dependencies = repository,
): void {
  if (existsSync(`${workspace.git}/ready`)) return;
  // A copy interrupted while it was made holds no work yet.
  discard(workspace);
  mkdirSync(dirname(workspace.tree), { recursive: true });
  git(repository, [
    "clone",
    "--quiet",
    "--no-checkout",
    `--separate-git-dir=${workspace.git}`,
    repository,
    workspace.tree,
  ]);
  inside(workspace, [
    "checkout",
    "--quiet",
    ...(branch ? ["-B", branch] : ["--detach"]),
    base,
  ]);
  provide(workspace, dependencies);
  mkdirSync(`${workspace.git}/ready`);
}

// Copies the repository's installed, ignored `node_modules`, since a worker has
// no network to install them.
function provide(workspace: Workspace, repository: string): void {
  const ignored = git(repository, [
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
  ]).split("\0");
  // Even where an ignore rule changes, installed packages are never committed.
  mkdirSync(`${workspace.git}/info`, { recursive: true });
  appendFileSync(`${workspace.git}/info/exclude`, "node_modules\n");
  for (const path of ignored) {
    if (basename(path) !== "node_modules") continue;
    const destination = join(workspace.tree, path);
    if (!existsSync(dirname(destination))) continue;
    // Shares storage where the file system can.
    execFileSync("cp", [
      "--archive",
      "--reflink=auto",
      join(repository, path),
      destination,
    ]);
  }
}

// Commits whatever the worker left and returns the head.
export function commit(workspace: Workspace, message: string): string {
  inside(workspace, ["add", "--all"]);
  if (inside(workspace, ["status", "--porcelain"]) !== "")
    inside(workspace, ["commit", "--quiet", "-m", message]);
  return inside(workspace, ["rev-parse", "HEAD"]);
}

// Creates or fast-forwards the branch in the repository.
export function publish(
  workspace: Workspace,
  repository: string,
  branch: string,
  head: string,
): void {
  git(repository, [
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-write-fetch-head",
    workspace.git,
    `${head}:refs/heads/${branch}`,
  ]);
}

export function reviewDiff(
  workspace: Workspace,
  base: string,
  head: string,
  path: string,
): void {
  if (
    inside(workspace, ["rev-parse", "HEAD"]) !== head ||
    inside(workspace, ["status", "--porcelain"]) !== ""
  )
    throw new Error("review snapshot is not clean at the requested head");
  inside(workspace, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--binary",
    `--output=${path}`,
    base,
    head,
    "--",
  ]);
}
