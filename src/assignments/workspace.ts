// The private copy a worker edits. Its Git directory sits outside the copy,
// where the worker's sandbox cannot write, and every host Git call names both,
// so nothing a worker leaves behind redirects or configures them.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { hostGitEnvironment, localGitEnvironment } from "../git.ts";

export type Workspace = { tree: string; git: string };

// A local call whose failure is an answer.
export function tryGit(cwd: string, args: string[]) {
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
  return { status, stdout, detail: stderr.trim() };
}

export function git(cwd: string, args: string[]): string {
  const { status, stdout, detail } = tryGit(cwd, args);
  if (status !== 0)
    throw new Error(`git ${args[0]} failed: ${detail || status}`);
  return args.includes("-z") ? stdout : stdout.trim();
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

export const onOrigin = (repository: string, branch: string) =>
  git(repository, [
    "for-each-ref",
    "--format=x",
    `refs/remotes/origin/${branch}`,
  ]) !== "";

// Build tools can leave directories that even their owner can't empty.
export function remove(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    spawnSync("chmod", ["-R", "u+rwX", path]);
    rmSync(path, { recursive: true, force: true });
  }
}

export function discard(workspace: Workspace): void {
  for (const path of [workspace.tree, workspace.git]) remove(path);
}

export function prepare(
  workspace: Workspace,
  repository: string,
  branch: string | null,
  base: string,
  dependencies = repository,
  alone = false,
): void {
  if (existsSync(`${workspace.git}/ready`))
    return provide(workspace, dependencies);
  // A copy interrupted while it was made holds no work yet.
  discard(workspace);
  mkdirSync(dirname(workspace.tree), { recursive: true });
  if (alone) {
    // A clone also brings other branches and whatever else was ever added.
    git(repository, [
      "init",
      "--quiet",
      `--separate-git-dir=${workspace.git}`,
      workspace.tree,
    ]);
    carry(repository, workspace.git, base);
  } else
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
  // Even where an ignore rule changes, installed packages are never committed.
  mkdirSync(`${workspace.git}/info`, { recursive: true });
  appendFileSync(`${workspace.git}/info/exclude`, "node_modules\n");
  provide(workspace, dependencies);
  mkdirSync(`${workspace.git}/ready`);
}

const ignored = [
  "ls-files",
  "-z",
  "--others",
  "--ignored",
  "--exclude-standard",
  "--directory",
];

function* packagePaths(listing: string) {
  // Git marks directories with a final slash. Skip undecodable names.
  for (const path of listing.split("\0"))
    if (/(^|\/)node_modules\/$/.test(path) && !path.includes("\uFFFD"))
      yield path.slice(0, -1);
}

// Copies the repository's installed, ignored `node_modules`, since a worker has
// no network to install them.
function provide(workspace: Workspace, repository: string): void {
  const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  if (!stat(workspace.tree)?.isDirectory()) return;
  copies: for (const path of packagePaths(git(repository, ignored))) {
    // A worker may have replaced a parent with a symlink.
    let parent = workspace.tree;
    for (const part of dirname(path).split("/")) {
      parent = join(parent, part);
      if (!stat(parent)?.isDirectory()) continue copies;
    }
    const destination = join(workspace.tree, path);
    if (stat(destination)) continue;
    // Shares storage where the file system can.
    execFileSync("cp", [
      "--archive",
      "--reflink=auto",
      join(repository, path),
      destination,
    ]);
  }
}

// Commits whatever the worker left and returns the head. Git looks into a
// repository inside the copy with that one's settings, which can name commands
// to run, so each becomes ordinary files first.
export function commit(workspace: Workspace, message: string): string {
  execFileSync("find", [
    workspace.tree,
    "-mindepth",
    "2",
    "-name",
    ".git",
    "-prune",
    "-exec",
    "rm",
    "-rf",
    "{}",
    "+",
  ]);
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

// Copies a commit and its history between Git directories, without naming it.
export function carry(from: string, to: string, commit: string): void {
  git(to, [
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-write-fetch-head",
    from,
    commit,
  ]);
}

// Moves the private copy to a commit made in the repository.
export function moveTo(
  workspace: Workspace,
  repository: string,
  commit: string,
): void {
  inside(workspace, [
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-write-fetch-head",
    repository,
    commit,
  ]);
  inside(workspace, ["checkout", "--quiet", "--detach", commit]);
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
