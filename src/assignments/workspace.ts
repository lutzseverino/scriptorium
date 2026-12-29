// The private copy a worker edits. Its Git directory sits outside the copy,
// where the worker's sandbox cannot write, and every host Git call names both,
// so nothing a worker leaves behind redirects or configures them.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { hostGitEnvironment, localGitEnvironment } from "../git.ts";
import { settled } from "./schedule.ts";
import { implementsChange, type Assignment, type Store } from "./store.ts";
import { runProcesses } from "./worker.ts";

export type Workspace = { tree: string; git: string };

export function git(cwd: string, args: string[]): string {
  return invokeGit(cwd, args).trim();
}

function invokeGit(cwd: string, args: string[]): string {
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
  return stdout;
}

const inside = (workspace: Workspace, args: string[]) =>
  invokeGit(workspace.tree, [
    `--git-dir=${workspace.git}`,
    `--work-tree=${workspace.tree}`,
    ...args,
  ]).trim();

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
  if (!path) return directory(root);
  for (const component of path.split("/")) {
    if (!component || component === "." || component === "..") return false;
    root = join(root, component);
    if (!directory(root)) return false;
  }
  return true;
}

const installed = (workspace: Workspace) =>
  join(workspace.git, "provided-dependencies");
const evicted = (workspace: Workspace) =>
  join(workspace.git, "dependencies-evicted");

function dependencyPaths(repository: string): string[] {
  return invokeGit(repository, [
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
  ])
    .split("\0")
    .map((path) => path.replace(/\/$/, ""))
    .filter(
      (path) => basename(path) === "node_modules" && !path.includes("\uFFFD"),
    );
}

function untrackedDependencies(
  workspace: Workspace,
  paths: string[],
): string[] {
  if (!paths.length) return [];
  const tracked = invokeGit(workspace.tree, [
    `--git-dir=${workspace.git}`,
    `--work-tree=${workspace.tree}`,
    "ls-files",
    "-z",
  ]).split("\0");
  return paths.filter(
    (path) =>
      basename(path) === "node_modules" &&
      directoryPath(
        workspace.tree,
        dirname(path) === "." ? "" : dirname(path),
      ) &&
      !tracked.some(
        (file) =>
          file === path ||
          file.startsWith(path + "/") ||
          path.startsWith(file + "/"),
      ),
  );
}

function ready(workspace: Workspace): boolean {
  const parent = dirname(workspace.tree);
  return [
    dirname(parent),
    parent,
    workspace.tree,
    workspace.git,
    join(workspace.git, "ready"),
  ].every(directory);
}

// The one-time backfill is claimed on disk so later dispatches can skip it.
export function reclaimClosed(store: Store, rootId?: number): void {
  if (rootId === undefined) {
    const backfill = join(store.home, "dependency-backfill");
    if (existsSync(backfill)) return;
    try {
      mkdirSync(backfill);
    } catch {
      return;
    }
  }
  const closed = (entry: Assignment) =>
    entry.root === null &&
    entry.closed &&
    settled(entry) &&
    (rootId === undefined || entry.id === rootId);
  const snapshot = store.read();
  const roots = new Set(
    snapshot.assignments.filter(closed).map(({ id }) => id),
  );
  const candidates = snapshot.assignments.flatMap((entry) => {
    if (
      !roots.has(entry.root ?? entry.id) ||
      !implementsChange(entry.operation) ||
      !settled(entry)
    )
      return [];
    try {
      const workspace = store.workspace(entry.id);
      if (
        !ready(workspace) ||
        entry.runs.some(({ token }) => runProcesses(token).length)
      )
        return [];
      // Older copies have no inventory. Consider only paths still discoverable
      // in the source installation and still ignored in the private copy.
      const paths = existsSync(installed(workspace))
        ? readFileSync(installed(workspace), "utf8").split("\0")
        : dependencyPaths(entry.target).filter((path) =>
            directoryPath(entry.target, path),
          );
      const removable = untrackedDependencies(workspace, paths).filter(
        (path) => {
          if (!directoryPath(workspace.tree, path)) return false;
          try {
            inside(workspace, ["check-ignore", "--", path]);
            return true;
          } catch {
            return false;
          }
        },
      );
      return removable.length ? [{ entry, workspace, removable }] : [];
    } catch {
      return [];
    }
  });
  if (!candidates.length) return;

  // Serialize only the renames with reopening a standalone assignment. Git
  // inspection and recursive removal both run outside the write transaction.
  const detached: string[] = [];
  try {
    store.change(({ assignments }) => {
      const current = new Map(assignments.map((entry) => [entry.id, entry]));
      for (const { entry, workspace, removable } of candidates) {
        const assignment = current.get(entry.id);
        const root = current.get(entry.root ?? entry.id);
        if (
          !root ||
          !closed(root) ||
          !assignment ||
          !settled(assignment) ||
          assignment.runs.at(-1)?.token !== entry.runs.at(-1)?.token
        )
          continue;
        try {
          if (!ready(workspace)) continue;
          for (const path of removable) {
            if (!directoryPath(workspace.tree, path)) continue;
            writeFileSync(evicted(workspace), "");
            const staging = mkdtempSync(
              join(workspace.git, "discard-dependencies-"),
            );
            detached.push(staging);
            renameSync(
              join(workspace.tree, path),
              join(staging, "node_modules"),
            );
          }
        } catch {
          // A missing, inaccessible or changed directory is safe to leave.
        }
      }
    });
  } catch {
    // Cleanup must not prevent dispatch when the state lock is busy.
  } finally {
    for (const path of detached)
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        // Best effort, even if an interrupted removal leaves a detached copy.
      }
  }
}

export function prepare(
  workspace: Workspace,
  repository: string,
  branch: string | null,
  base: string,
  dependencies = repository,
): void {
  if (existsSync(`${workspace.git}/ready`)) {
    if (existsSync(evicted(workspace))) {
      provide(workspace, dependencies);
      rmSync(evicted(workspace));
    }
    return;
  }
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
  const paths = untrackedDependencies(workspace, dependencyPaths(repository));
  // Even where an ignore rule changes, installed packages are never committed.
  if (!existsSync(`${workspace.git}/ready`)) {
    mkdirSync(`${workspace.git}/info`, { recursive: true });
    appendFileSync(`${workspace.git}/info/exclude`, "node_modules\n");
  }
  const copied = existsSync(installed(workspace))
    ? readFileSync(installed(workspace), "utf8").split("\0")
    : [];
  for (const path of paths) {
    const destination = join(workspace.tree, path);
    if (
      !directoryPath(repository, path) ||
      lstatSync(destination, { throwIfNoEntry: false })
    )
      continue;
    // Shares storage where the file system can.
    execFileSync("cp", [
      "--archive",
      "--reflink=auto",
      join(repository, path),
      destination,
    ]);
    copied.push(path);
  }
  writeFileSync(installed(workspace), [...new Set(copied)].join("\0"));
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
