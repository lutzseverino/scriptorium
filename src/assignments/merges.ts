// Local assignments have no factory connection. Use the caller's authenticated
// gh for the merged PR, Git tree and Actions facts Postern doesn't expose.
import { execFileSync } from "node:child_process";
import type { Assignment } from "./store.ts";
import { git } from "./workspace.ts";

// GitHub owns mergedAt. Keep the observation with the root so a later
// outage cannot start a second window or erase an earlier failure.
export type Merge = {
  repository: string;
  number: number | null;
  sha: string | null;
  tree: string | null;
  head: string;
  source?: { repository: string; branch: string };
  base: string;
  mergedAt: string;
  issues: string[];
};

const windowMs = 15 * 60_000;
export const deadline = (merge: Merge) => Date.parse(merge.mergedAt) + windowMs;

function local(target: string, ...args: string[]) {
  if (!target) return null;
  try {
    return git(target, args);
  } catch {
    return null;
  }
}

function origin(target: string) {
  const url = local(target, "remote", "get-url", "origin");
  return /^(?:https:\/\/(?:[^/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
    url ?? "",
  )?.[1];
}

type Pull = {
  number: number;
  headRefName: string;
  headRefOid: string;
  headRepository: { nameWithOwner: string } | null;
  baseRefName: string;
  mergedAt: string;
  updatedAt: string;
  mergeCommit: { oid: string; tree: { oid: string } } | null;
};

const pulls = (
  cursor: string | null,
) => `pullRequests(first:100,after:${JSON.stringify(cursor)},states:[MERGED],orderBy:{field:UPDATED_AT,direction:DESC}){
  pageInfo {hasNextPage endCursor}
  nodes { number updatedAt mergedAt headRefName headRefOid headRepository{nameWithOwner}
          baseRefName mergeCommit{oid tree{oid}} }
}`;

// Read at least one page, then cover the entire still-blocking window
// even in a busy repository. Every page shares the command's time budget.
function* recentPulls(
  repository: string,
  until: () => number,
): Generator<Pull> {
  let cursor: string | null = null;
  do {
    const {
      nodes,
      pageInfo,
    }: {
      nodes: Pull[];
      pageInfo: { hasNextPage: boolean; endCursor: string };
    } = github(repository, until()).query(pulls(cursor)).pullRequests;
    yield* nodes;
    if (
      !pageInfo?.hasNextPage ||
      Date.parse(nodes.at(-1)!.updatedAt) < Date.now() - windowMs
    )
      return;
    cursor = pageInfo.endCursor;
  } while (cursor);
}

function github(repository: string, until: number) {
  const [owner, name] = repository.split("/");
  function read(...args: string[]) {
    const timeout = Math.min(5000, until - Date.now());
    if (timeout <= 0) throw new Error("GitHub read deadline reached");
    return JSON.parse(
      execFileSync("gh", ["api", ...args, "--hostname", "github.com"], {
        encoding: "utf8",
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, GH_PROMPT_DISABLED: "1" },
      }),
    );
  }
  return {
    query(fields: string) {
      return read(
        "graphql",
        "-f",
        `query={repository(owner:"${owner}",name:"${name}"){${fields}}}`,
      ).data.repository;
    },
    runs(event: string, sha: string): Run[] {
      const result = read(
        `repos/${repository}/actions/runs?event=${event}&head_sha=${sha}&per_page=100`,
      );
      const runs: Run[] = result.workflow_runs;
      if (!Array.isArray(runs) || result.total_count !== runs.length)
        throw new Error("incomplete run list");
      return runs.filter((run) => run.head_sha === sha && run.event === event);
    },
  };
}

type Run = {
  event: string;
  head_sha: string;
  head_repository?: { full_name: string } | null;
  head_branch: string;
  name: string;
  path: string;
  workflow_id: number;
  status: string;
  conclusion: string | null;
  pull_requests?: { number: number }[];
};

function matchesPull(run: Run, merge: Merge) {
  // GitHub can clear the PR list after merge. Never override an explicit ID.
  if (!run.pull_requests) return false;
  if (run.pull_requests.length)
    return run.pull_requests.some((pr) => pr.number === merge.number);
  return (
    !!merge.source &&
    run.head_branch === merge.source.branch &&
    run.head_repository?.full_name?.toLowerCase() ===
      merge.source.repository.toLowerCase()
  );
}

type Workflow = {
  name: string;
  object: { text: string | null; isTruncated?: boolean };
};

// Keep only the key and its indented children, so filters on sibling
// events and workflow-level settings don't change the decision.
function block(source: string, key: "on" | "push" | "jobs") {
  return new RegExp(
    String.raw`^([ \t]*)["']?${key}["']?[ \t]*:.*(?:\r?\n(?:\1[ \t]+.*)?)*`,
    "m",
  ).exec(source)?.[0];
}

// Read the committed files, never the checkout. The Actions runs endpoint
// alone cannot tell us whether another workflow has yet to appear.
function workflows(
  target: string,
  merge: Merge,
  api: ReturnType<typeof github>,
) {
  const tree = merge.tree ?? merge.sha;
  const paths = local(
    target,
    "ls-tree",
    "--name-only",
    tree + ":.github/workflows",
  );
  const files: Workflow[] =
    paths === null
      ? api.query(`object(expression:"${merge.sha}:.github/workflows"){
      ... on Tree { entries { name object { ... on Blob { text isTruncated } } } }
    }`).object.entries
      : paths.split("\n").map((name) => ({
          name,
          object: {
            text: local(target, "show", tree + ":.github/workflows/" + name),
          },
        }));
  const push = new Map<string, boolean>();
  let hasTagOnly = false;
  for (const { name, object } of files) {
    if (!/\.ya?ml$/i.test(name)) continue;
    if (!object?.text || object.isTruncated)
      throw new Error("unreadable workflow");
    // Conservative inventory, not a YAML interpreter. Filters can make us
    // wait for a run that won't fire. Don't reuse event-dependent jobs.
    const source = object.text.replace(/^\s*#.*$/gm, "");
    const triggers = block(source, "on");
    const filters = block(triggers ?? "", "push") ?? "";
    if (
      /^[ \t]+["']?tags["']?[ \t]*:/m.test(filters) &&
      !/^[ \t]+["']?branches(?:-ignore)?["']?[ \t]*:/m.test(filters)
    ) {
      hasTagOnly = true;
      continue;
    }
    if (/\bpush\b/.test(triggers ?? source))
      push.set(
        ".github/workflows/" + name,
        /\bpull_request\b/.test(triggers ?? "") &&
          !/github\.(event|ref)|GITHUB_(EVENT|REF)/i.test(
            block(source, "jobs") ?? source,
          ),
      );
  }
  return { push, hasTagOnly };
}

const passed = (run: Run) =>
  run.status === "completed" && run.conclusion === "success";

function inspect(merge: Merge, target: string, until: number): string[] {
  if (!merge.sha) return ["merge commit and push workflows unverifiable"];
  const api = github(merge.repository, until);
  let runs;
  try {
    runs = api
      .runs("push", merge.sha)
      .filter((run) => run.head_branch === merge.base);
  } catch {
    return [...new Set([...merge.issues, "push workflows unverifiable"])];
  }
  const issues: string[] = [];
  let inventory;
  try {
    inventory = workflows(target, merge, api);
  } catch {
    issues.push("push workflow inventory unverifiable");
  }
  const expected = inventory?.push ?? new Map<string, boolean>();
  let checks: Run[] = [];
  if (
    merge.tree &&
    local(target, "rev-parse", "--verify", merge.head + "^{tree}") ===
      merge.tree &&
    [...expected].some(
      ([path, reusable]) =>
        reusable && !runs.some((run) => run.path === path && passed(run)),
    )
  ) {
    try {
      checks = api
        .runs("pull_request", merge.head)
        .filter((run) => matchesPull(run, merge));
    } catch {
      // Without affirmative evidence the push must pass on its own.
    }
  }
  const matching = (path: string) =>
    checks.find((check) => check.path === path);
  for (const run of runs) {
    if (passed(run)) continue;
    const check = matching(run.path);
    if (
      ["queued", "in_progress", "waiting", "pending", "requested"].includes(
        run.status,
      ) &&
      run.conclusion === null &&
      expected.get(run.path) &&
      check &&
      passed(check) &&
      run.workflow_id &&
      check.workflow_id === run.workflow_id
    )
      continue;
    issues.push(`${run.name || run.path} ${run.conclusion ?? run.status}`);
  }
  for (const [path, reusable] of expected) {
    if (runs.some((run) => run.path === path)) continue;
    const check = matching(path);
    if (reusable && check?.workflow_id && passed(check)) continue;
    issues.push(`${path} not yet listed`);
  }
  if (!runs.length && !expected.size && !inventory?.hasTagOnly)
    issues.push("push workflows not yet listed");
  return issues;
}

// A fetched first-parent merge or GitHub-style squash can give us a
// clock even when we have never reached the API. Never fetch to find one.
function localMerges(
  repository: string,
  target: string,
  heads: Set<string>,
): Merge[] {
  const base =
    local(target, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")?.slice(
      "origin/".length,
    ) ?? "main";
  const log = (ref: string) =>
    local(
      target,
      "log",
      "--first-parent",
      "-100",
      "--format=%H %T %cI %P%x09%s",
      ref,
      "--",
    );
  const history =
    log("refs/remotes/origin/" + base) ?? log("refs/heads/" + base);
  if (!history) return [];
  const trees = new Map(
    [...heads].map((head) => [
      local(target, "rev-parse", "--verify", head + "^{tree}"),
      head,
    ]),
  );
  return history.split("\n").flatMap((line) => {
    const [facts, title] = line.split("\t");
    const [sha, tree, mergedAt, , parent] = facts.split(" ");
    const number = /(?:Merge pull request #|\(#)(\d+)/.exec(title)?.[1];
    const head = heads.has(parent) ? parent : number && trees.get(tree);
    return !head || head === sha
      ? []
      : [
          {
            repository,
            base,
            sha,
            tree,
            head,
            mergedAt,
            number: number ? Number(number) : null,
            issues: ["push workflows unverifiable"],
          },
        ];
  });
}

function recordedHeads(entry: Assignment) {
  return [
    entry.head,
    ...entry.runs
      .filter((run) => run.outcome === "completed")
      .map((run) => run.revision),
  ].filter((head): head is string => !!head);
}

export function checkMerges(work: Assignment[], previous: Merge[]) {
  const merges = previous.map((merge) => ({ ...merge }));
  const warnings: string[] = [];
  let until = Date.now() + 15_000;
  function bound(merge: Merge) {
    const end = deadline(merge);
    if (end > Date.now()) until = Math.min(until, end);
  }
  previous.forEach(bound);
  const repositories = new Map<string, Assignment[]>();
  for (const entry of work) {
    if (!entry.head || !entry.target) continue;
    const repository = origin(entry.target);
    if (!repository) continue;
    const entries = repositories.get(repository) ?? [];
    entries.push(entry);
    repositories.set(repository, entries);
  }
  for (const [repository, entries] of repositories) {
    const heads = new Set(entries.flatMap(recordedHeads));
    const known = previous.filter((m) => m.repository === repository);
    const fallback = localMerges(repository, entries[0].target, heads);
    fallback.forEach(bound);
    const add = (merge: Merge) => {
      const prior = merges.find(
        (m) =>
          m.repository === repository &&
          ((merge.sha && m.sha === merge.sha) ||
            (merge.number && m.number === merge.number)),
      );
      if (prior) {
        prior.sha ??= merge.sha;
        prior.tree ??= merge.tree;
        if (prior.head === merge.head) {
          prior.number ??= merge.number;
          prior.source ??= merge.source;
        }
        return;
      }
      merges.push(merge);
      bound(merge);
    };
    // A cached or locally visible merge that already timed out must not
    // cost another network timeout. Other heads may still have fresh work.
    const observed = [...known, ...fallback];
    if (
      [...heads].every((head) => observed.some((m) => m.head === head)) &&
      observed.every((m) => deadline(m) <= Date.now())
    ) {
      fallback.forEach(add);
      continue;
    }
    const fresh = fallback.filter((merge) => deadline(merge) > Date.now());
    try {
      for (const pr of recentPulls(repository, () => until)) {
        const commit = pr.mergeCommit;
        if (
          !Number.isFinite(Date.parse(pr.mergedAt)) ||
          !entries.some(
            (entry) =>
              recordedHeads(entry).includes(pr.headRefOid) &&
              (!entry.branch ||
                (entry.branch === pr.headRefName &&
                  pr.headRepository?.nameWithOwner.toLowerCase() ===
                    repository.toLowerCase())),
          )
        )
          continue;
        add({
          repository,
          number: pr.number,
          sha: commit?.oid ?? null,
          tree: commit?.tree?.oid ?? null,
          head: pr.headRefOid,
          source:
            pr.headRepository && pr.headRefName
              ? {
                  repository: pr.headRepository.nameWithOwner,
                  branch: pr.headRefName,
                }
              : undefined,
          base: pr.baseRefName,
          mergedAt: pr.mergedAt,
          issues: ["push workflows unverifiable"],
        });
      }
      // The merged PR list can lag a fetched commit even on a successful read.
      fresh.forEach(add);
    } catch {
      fallback.forEach(add);
      if (
        [...heads].some(
          (head) =>
            !merges.some((m) => m.repository === repository && m.head === head),
        )
      )
        warnings.push(`${repository} GitHub merges unverifiable`);
    }
  }
  for (const merge of merges) {
    if (Date.now() >= deadline(merge)) continue;
    const target = repositories
      .get(merge.repository)
      ?.find((entry) => recordedHeads(entry).includes(merge.head))?.target;
    merge.issues = inspect(
      merge,
      target ?? "",
      Math.min(until, deadline(merge)),
    );
  }
  return { merges, warnings };
}
