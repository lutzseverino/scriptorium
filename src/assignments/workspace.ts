// The private copy a worker edits. Its Git directory sits outside the copy,
// where the worker's sandbox cannot write, and every host Git call names both,
// so nothing a worker leaves behind redirects or configures them.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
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
  git(repository, ["rev-parse", "--verify", `${revision}^{commit}`]);

export function branchExists(repository: string, branch: string): boolean {
  return (
    git(repository, ["for-each-ref", "--format=x", `refs/heads/${branch}`]) !==
    ""
  );
}

export function prepare(
  workspace: Workspace,
  repository: string,
  branch: string,
  base: string,
): void {
  if (existsSync(`${workspace.git}/ready`)) return;
  // A copy interrupted while it was made holds no work yet.
  for (const path of [workspace.tree, workspace.git])
    rmSync(path, { recursive: true, force: true });
  mkdirSync(dirname(workspace.tree), { recursive: true });
  git(repository, [
    "clone",
    "--quiet",
    "--no-checkout",
    `--separate-git-dir=${workspace.git}`,
    repository,
    workspace.tree,
  ]);
  inside(workspace, ["checkout", "--quiet", "-B", branch, base]);
  mkdirSync(`${workspace.git}/ready`);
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
