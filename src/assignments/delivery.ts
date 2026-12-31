// Puts a finished commit on a branch of `origin` with plain Git, in the
// requester's own repository. A worker can't write there, so its remote and
// sign-in are the requester's. Each step is safe to repeat after a crash.
import { spawnSync } from "node:child_process";
import { git, tryGit } from "./workspace.ts";

// The remote didn't answer, so the same push can succeed later.
export class Unreachable extends Error {}

const refusal =
  /couldn't find remote ref|does not appear to be a git repo|not found|authentication failed|could not read (username|password)|permission|denied|error: 40[13]/i;

// Fetch and push alone use the requester's own Git settings, for its sign-in.
function remote(repository: string, args: string[]) {
  const environment = Object.entries(process.env).filter(
    ([name]) => !name.startsWith("GIT_"),
  );
  const { status, stdout, stderr, error } = spawnSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "maintenance.auto=false", ...args],
    {
      cwd: repository,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
      env: {
        ...Object.fromEntries(environment),
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
      },
    },
  );
  return { status, stdout, detail: (stderr || error?.message || "").trim() };
}

function failed(detail: string): never {
  throw refusal.test(detail) ? new Error(detail) : new Unreachable(detail);
}

// The branch's newest commit on the remote.
export function fetchTip(repository: string, branch: string): string {
  const ref = `refs/remotes/origin/${branch}`;
  const { status, detail } = remote(repository, [
    "fetch",
    "--quiet",
    "--no-tags",
    "origin",
    `+refs/heads/${branch}:${ref}`,
  ]);
  if (status !== 0) failed(detail);
  return git(repository, ["rev-parse", ref]);
}

export const contains = (repository: string, tip: string, commit: string) =>
  tryGit(repository, ["merge-base", "--is-ancestor", commit, tip]).status === 0;

export const parent = (repository: string, commit: string) =>
  git(repository, ["rev-parse", `${commit}^1`]);

export const messageOf = (repository: string, commit: string) =>
  git(repository, ["log", "-1", "--format=%B", commit]);

export const sameFiles = (repository: string, a: string, b: string) =>
  tryGit(repository, ["diff", "--quiet", a, b, "--"]).status === 0;

// Everything between `base` and `head` as one commit on `tip`. Conflicts stay
// in its files as markers, with Git's description of them.
export function rebase(
  repository: string,
  { base, head, tip }: { base: string; head: string; tip: string },
  message: string,
): { commit: string; conflicts: string | null } {
  const merged = tryGit(repository, [
    "merge-tree",
    "--write-tree",
    `--merge-base=${base}`,
    tip,
    head,
  ]);
  if (merged.status !== 0 && merged.status !== 1)
    throw new Error(`git merge-tree failed: ${merged.detail}`);
  const [tree, ...conflicts] = merged.stdout.trim().split("\n");
  const sign =
    tryGit(repository, [
      "config",
      "--type=bool",
      "--get",
      "commit.gpgSign",
    ]).stdout.trim() === "true";
  const commit = git(repository, [
    "commit-tree",
    ...(sign ? ["-S"] : []),
    tree,
    "-p",
    tip,
    "-m",
    message,
  ]);
  return {
    commit,
    conflicts: merged.status === 1 ? conflicts.join("\n").trim() : null,
  };
}

export const leftoverMarkers = (repository: string, a: string, b: string) =>
  tryGit(repository, ["diff", "--check", a, b, "--"])
    .stdout.split("\n")
    .filter((line) => line.includes("leftover conflict marker"));

// Whether the remote took the commit. It didn't when the branch moved.
export function push(
  repository: string,
  branch: string,
  commit: string,
  force = false,
): boolean {
  const { status, stdout, detail } = remote(repository, [
    "push",
    "--porcelain",
    "--no-follow-tags",
    ...(force ? ["--force"] : []),
    "origin",
    `${commit}:refs/heads/${branch}`,
  ]);
  if (status === 0) return true;
  if (/^!\t.*\[rejected\]|cannot lock ref/m.test(`${stdout}${detail}`))
    return false;
  // The host answered and said no, unless it is the host that is broken.
  const refused = /^!\t.*\[remote rejected\](?!.*internal)/im.test(stdout);
  if (refused) throw new Error(`${stdout}${detail}`);
  return failed(detail);
}
