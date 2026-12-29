// The private copy a worker edits. Its Git directory sits outside the copy,
// where the worker's sandbox cannot write, and every host Git call names both,
// so nothing a worker leaves behind redirects or configures them.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { hostGitEnvironment, localGitEnvironment } from "../git.ts";

export type Workspace = { tree: string; git: string };

export function git(cwd: string, args: string[]): string {
  return invokeGit(cwd, args).trim();
}

function invokeGit(cwd: string, args: string[], observe = false): string {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const { status, stdout, stderr, error } = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...(observe ? { timeout: 10_000 } : {}),
    env: {
      ...localGitEnvironment(hostGitEnvironment(environment)),
      ...(observe
        ? {
            GIT_ALLOW_PROTOCOL: "",
            GIT_NO_LAZY_FETCH: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_GRAFT_FILE: "/dev/null",
          }
        : {}),
    },
  });
  if (error) throw error;
  if (status !== 0)
    throw new Error(`git ${args[0]} failed: ${stderr.trim() || status}`);
  return stdout;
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

const directory = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

// Only walk ordinary directory components. In particular, a worker can
// replace an ignored dependency directory or one of its parents with a link.
function directoryPath(root: string, path: string): boolean {
  for (const component of path.split("/")) {
    if (!component || component === "." || component === "..") return false;
    root = join(root, component);
    if (!directory(root)) return false;
  }
  return true;
}

const observation = ["--no-optional-locks", "--no-replace-objects"];

// Called only for a settled assignment under a closed root, while dispatch
// holds the same transaction that allows a correction to reopen the root.
export function reclaim(
  workspace: Workspace,
  repository: string,
  live: () => boolean,
): void {
  const parent = dirname(workspace.tree);
  if (!directory(dirname(parent))) return;
  const retired = `${parent}.retired`;
  if (directory(retired)) rmSync(retired, { recursive: true, force: true });
  if (
    !directory(parent) ||
    !directory(workspace.tree) ||
    !directory(workspace.git) ||
    !directory(join(workspace.git, "ready")) ||
    readdirSync(parent).length !== 2 ||
    !directory(repository) ||
    live()
  )
    return;
  const gitLink = join(workspace.tree, ".git");
  const expectedLink = `gitdir: ${workspace.git}\n`;
  const link = lstatSync(gitLink, { throwIfNoEntry: false });
  if (
    !link?.isFile() ||
    link.size !== Buffer.byteLength(expectedLink) ||
    readFileSync(gitLink, "utf8") !== expectedLink
  )
    return;
  const target = (args: string[]) =>
    invokeGit(repository, [...observation, ...args], true).trimEnd();
  if (target(["rev-parse", "--show-toplevel"]) !== repository) return;

  const inspect = (args: string[]) =>
    invokeGit(
      workspace.tree,
      [
        ...observation,
        `--git-dir=${workspace.git}`,
        `--work-tree=${workspace.tree}`,
        ...args,
      ],
      true,
    );
  // Submodules can contain an independent repository and worktree.
  if (
    inspect(["ls-files", "--stage"])
      .split("\n")
      .some((line) => line.startsWith("160000 "))
  )
    return;
  const changes = inspect([
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=normal",
    "--ignored=matching",
    "--ignore-submodules=all",
  ]).split("\0");
  for (const change of changes) {
    if (!change) continue;
    if (!change.startsWith("!! ")) return;
    const path = change.slice(3).replace(/\/$/, "");
    if (
      path.includes("\uFFFD") ||
      basename(path) !== "node_modules" ||
      !directoryPath(workspace.tree, path) ||
      !directoryPath(repository, path)
    )
      return;
    // No-index diff compares symlinks as links and also notices executable
    // mode changes. Any difference or I/O error keeps the copy.
    inspect([
      "diff",
      "--no-index",
      "--no-ext-diff",
      "--no-textconv",
      "--quiet",
      "--",
      join(repository, path),
      join(workspace.tree, path),
    ]);
  }

  // Include dangling objects and all private refs, not just the recorded
  // result or HEAD. A worker can lose its run before publication is recorded.
  const objects = inspect([
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objectname)",
  ]).trim();
  // Reachability through a borrowed object store would not prove the target
  // has an independent copy of the objects.
  if (target(["count-objects", "-v"]).includes("\nalternate: ")) return;
  const published = new Set(
    target(["rev-list", "--all", "--objects", "--no-object-names"]).split("\n"),
  );
  if (!objects || !objects.split("\n").every((object) => published.has(object)))
    return;

  // Detach the complete copy before deleting it. A later pass can finish an
  // interrupted removal even if one of its two directories is already gone.
  renameSync(parent, retired);
  rmSync(retired, { recursive: true, force: true });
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
