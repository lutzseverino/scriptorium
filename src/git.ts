import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Host Git treats every Git directory as untrusted: a sandbox can write its
// run clone's hooks and configuration, which the host later runs Git in.
// Command-line scope overrides the repository's own configuration, and the
// environment carries it to every Git process the host starts and to each
// Git those processes start.
const untrusted: [key: string, value: string][] = [
  // Hooks, in `.git/hooks` or wherever the clone points `core.hooksPath`.
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  // An empty value drops the helpers configured so far; the host adds its
  // own GitHub helper on the command line, after these.
  ["credential.helper", ""],
  ["core.askPass", ""],
  ["core.sshCommand", "ssh"],
  ["core.alternateRefsCommand", ""],
  // A fetch starts automatic maintenance, whose `gc` runs the clone's
  // `gc.recentObjectsHook` commands, a list no value can empty.
  ["maintenance.auto", "false"],
];

// The environment for every Git the host starts: it never prompts, the
// settings above follow any environment-supplied command configuration, and
// it reaches remotes over HTTPS alone. See runCloneGit for HTTP isolation in
// published run clones. A remote's `uploadPack`, `vcs` helper
// or `insteadOf` rewrite cannot be overridden, and a planted
// `protocol.<name>.allow` outranks configured protocol policy, so only the
// environment's allow-list keeps a repointed remote from running a command.
export function hostGitEnvironment(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const present = environment.GIT_CONFIG_COUNT || "0";
  if (!/^\d+$/.test(present))
    throw new Error(`GIT_CONFIG_COUNT is not a count: ${present}`);
  const start = Number(present);
  return {
    ...environment,
    ...Object.fromEntries(
      untrusted.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${start + index}`, key],
        [`GIT_CONFIG_VALUE_${start + index}`, value],
      ]),
    ),
    GIT_CONFIG_COUNT: `${start + untrusted.length}`,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "https",
  };
}

// The environment for a host Git call that reads a local repository the host
// owns, never a run clone: it allows the `file` transport alone.
// Seam (deferred): host Git transport carve-outs; consumers: prepareRunClone, runner checkouts, run-ending isolation (3); retain the Git port.
export function localGitEnvironment(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return { ...environment, GIT_ALLOW_PROTOCOL: "file" };
}

// A raw Git process inherits the host environment and command-line settings.
export type GitCommand = (
  cwd: string,
  args: string[],
  environment?: NodeJS.ProcessEnv,
  input?: string,
) => Promise<string>;

type RepositoryCommand = (args: string[], input?: string) => Promise<string>;

async function originRefs(git: RepositoryCommand) {
  const refs = await git([
    "for-each-ref",
    "--format=%(objectname) %(refname) %(symref)",
    "refs/remotes/origin",
    "refs/tags",
  ]);
  const direct = new Map<string, string>();
  for (const line of refs.trimEnd().split("\n")) {
    const [oid, ref, target] = line.split(" ");
    if (ref && !target) direct.set(ref, oid);
  }
  return direct;
}

// URL-specific HTTP settings can outrank broader command-scope overrides.
// Run the network operation with a fresh Git directory so no repository or
// worktree config (including its includes) reaches Git's HTTP transport.
// Borrow the object store and the refs Git needs for negotiation, tags and
// pruning. Publish changed refs with old-value checks through Git itself.
export async function runCloneGit(
  execute: GitCommand,
  clone: string,
  args: string[],
): Promise<string> {
  const local: RepositoryCommand = (args, input) =>
    execute(
      clone,
      args,
      { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
      input,
    );
  const fetch = args[0] === "fetch";
  const setHead = args[0] === "remote" && args[1] === "set-head";
  if (!fetch && !setHead && args[0] !== "ls-remote") return local(args);

  const url = (
    await local(["config", "--null", "--get", "remote.origin.url"])
  ).replace(/\0$/, "");
  const scratch = await mkdtemp(join(tmpdir(), "factory-git-"));
  const bare = {
    GIT_DIR: scratch,
    GIT_COMMON_DIR: undefined,
    GIT_WORK_TREE: undefined,
  };
  try {
    const format = (await local(["rev-parse", "--show-object-format"])).trim();
    await execute(
      scratch,
      ["init", "--bare", "--template=", `--object-format=${format}`],
      {
        ...bare,
        GIT_OBJECT_DIRECTORY: undefined,
      },
    );
    const path = async (name: string) =>
      (
        await local(["rev-parse", "--path-format=absolute", "--git-path", name])
      ).trimEnd();
    const environment = {
      ...bare,
      GIT_OBJECT_DIRECTORY: await path("objects"),
      GIT_SHALLOW_FILE: await path("shallow"),
      GIT_NO_LAZY_FETCH: "1",
    };
    const isolated: RepositoryCommand = (args, input) =>
      execute(clone, args, environment, input);
    const before =
      fetch || setHead ? await originRefs(local) : new Map<string, string>();
    if (before.size)
      await isolated(
        ["update-ref", "--stdin"],
        [...before].map(([ref, oid]) => `create ${ref} ${oid}\n`).join(""),
      );
    const output = await isolated([
      "-c",
      `remote.origin.url=${url}`,
      "-c",
      "remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*",
      ...args,
    ]);
    if (setHead) {
      const ref = "refs/remotes/origin/HEAD";
      const target = (await isolated(["symbolic-ref", ref])).trimEnd();
      await local(["symbolic-ref", ref, target]);
    }
    if (fetch) {
      const after = await originRefs(isolated);
      const updates = [];
      for (const [ref, old] of before) {
        const oid = after.get(ref);
        if (oid === undefined) updates.push(`delete ${ref} ${old}\n`);
        else if (oid !== old) updates.push(`update ${ref} ${oid} ${old}\n`);
      }
      for (const [ref, oid] of after)
        if (!before.has(ref)) updates.push(`create ${ref} ${oid}\n`);
      if (updates.length)
        await local(["update-ref", "--no-deref", "--stdin"], updates.join(""));
    }
    return output;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
