import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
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

// Git emits scope/NUL/key-and-value/NUL records. Replay the resolved
// system and global entries at their original precedence, with includes
// already expanded in the run clone's context.
async function hostConfig(git: RepositoryCommand, scratch: string) {
  // Git 2.31 predates the environment selectors for replacing the system
  // and global files. Use its home config with the same entry order.
  const legacy = /^git version 2\.31(?:\.|\s|$)/.test(await git(["version"]));
  const entries = (
    await git(["config", "--list", "--includes", "--show-scope", "--null"])
  ).split("\0");
  const system: string[] = [];
  const global: string[] = [];
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const scope = entries[i];
    if (scope !== "system" && scope !== "global") continue;
    const entry = entries[i + 1];
    const newline = entry.indexOf("\n");
    const key = newline < 0 ? entry : entry.slice(0, newline);
    const sectionEnd = key.indexOf(".");
    const nameStart = key.lastIndexOf(".");
    const section = key.slice(0, sectionEnd);
    if (section === "include" || section === "includeif") continue;
    const subsection = key.slice(sectionEnd + 1, nameStart);
    const header =
      sectionEnd !== nameStart
        ? `[${section} "${subsection.replace(/[\\"]/g, "\\$&")}"]`
        : `[${section}]`;
    const name = key.slice(nameStart + 1);
    let value = entry.slice(newline + 1);
    // Keep Git's home-relative HTTP paths tied to the host on Git 2.31.
    if (
      legacy &&
      value.startsWith("~/") &&
      section === "http" &&
      /^(sslcert|sslkey|sslcainfo|sslcapath|proxysslcert|proxysslkey|proxysslcainfo|pinnedpubkey|cookiefile)$/.test(
        name,
      )
    )
      value = `${homedir()}/${value.slice(2)}`;
    // Keep an implicit boolean distinct from an explicitly empty string.
    const assignment =
      newline < 0
        ? ""
        : ` = "${value
            .replaceAll("\\", "\\\\")
            .replaceAll('"', '\\"')
            .replaceAll("\n", "\\n")
            .replaceAll("\t", "\\t")
            .replaceAll("\b", "\\b")}"`;
    (scope === "system" ? system : global).push(
      `${header}\n\t${name}${assignment}\n`,
    );
  }

  const globalPath = join(scratch, ".gitconfig");
  if (legacy) {
    await writeFile(globalPath, system.join("") + global.join(""));
    return {
      GIT_CONFIG_NOSYSTEM: "1",
      XDG_CONFIG_HOME: join(scratch, "unused"),
      HOME: scratch,
    };
  }
  const systemPath = join(scratch, "system.gitconfig");
  await writeFile(systemPath, system.join(""));
  await writeFile(globalPath, global.join(""));

  return {
    GIT_CONFIG_NOSYSTEM: undefined,
    GIT_CONFIG_SYSTEM: systemPath,
    GIT_CONFIG_GLOBAL: globalPath,
  };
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
      ...(await hostConfig(local, scratch)),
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
