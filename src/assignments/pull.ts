// Shows a change as a pull request and asks its host for the checks the branch
// requires, with GitHub's own command. Nothing here waits: each call asks once.
import { spawnSync } from "node:child_process";
import { Unreachable } from "./delivery.ts";
import { git } from "./workspace.ts";

export type Verdict =
  | { state: "passed" | "closed" }
  | { state: "failed"; check: string; log: string }
  // Not decided yet, or not to be learned. `running` means it will be.
  | { state: "waiting"; detail: string; running: boolean };

export function gh(repository: string, args: string[]) {
  const { status, stdout, stderr, error } = spawnSync("gh", args, {
    cwd: repository,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
  });
  const detail = (stderr || error?.message || "").trim();
  return { ok: status === 0, stdout: stdout ?? "", detail };
}

const waiting = (detail: string, running = false): Verdict => ({
  state: "waiting",
  detail: detail.split("\n")[0],
  running,
});

// An outage or a rate limit passes. Anything else needs somebody.
const failure = (detail: string) =>
  /HTTP 5\d\d|rate limit|connect|timeout|ETIMEDOUT/i.test(detail)
    ? new Unreachable(detail)
    : new Error(detail);

export const hosted = (repository: string) =>
  /[/@.]github\.com[:/]/.test(
    git(repository, ["config", "--get", "remote.origin.url"]),
  );

// Opens the pull request, or brings an open one up to date, and returns its
// URL.
export function open(
  repository: string,
  branch: string,
  topic: string,
  message: string,
): string {
  const [title, ...lines] = message.split("\n");
  const text = ["--title", title, "--body", lines.join("\n").trim()];
  const created = gh(repository, [
    "pr",
    "create",
    "--head",
    topic,
    "--base",
    branch,
    ...text,
  ]);
  const url = /https:\/\/\S+\/pull\/\d+/.exec(
    created.stdout + created.detail,
  )?.[0];
  if (url && !created.ok) {
    const edited = gh(repository, ["pr", "edit", url, ...text]);
    if (!edited.ok) throw failure(edited.detail);
  }
  if (!url) throw failure(created.detail);
  return url;
}

type Check = {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  startedAt?: string;
  detailsUrl?: string;
};

export function judge(
  repository: string,
  branch: string,
  url: string,
  head: string,
): Verdict {
  const rules = gh(repository, [
    "api",
    `repos/{owner}/{repo}/rules/branches/${branch}`,
  ]);
  // A free private repository can't require anything.
  if (/upgrade to github/i.test(rules.detail)) return { state: "passed" };
  if (!rules.ok) return waiting(rules.detail);
  const required = new Set<string>(
    JSON.parse(rules.stdout).flatMap(
      (rule: {
        parameters?: { required_status_checks?: { context: string }[] };
      }) =>
        rule.parameters?.required_status_checks?.map(
          ({ context }) => context,
        ) ?? [],
    ),
  );
  if (required.size === 0) return { state: "passed" };
  const view = gh(repository, [
    "pr",
    "view",
    url,
    "--json",
    "state,headRefOid,statusCheckRollup",
  ]);
  if (!view.ok) return waiting(view.detail);
  const pull = JSON.parse(view.stdout);
  if (pull.state === "CLOSED") return { state: "closed" };
  // Right after a push it can still show the results of the commit before.
  if (pull.headRefOid !== head)
    return waiting("the pull request doesn't show this commit yet", true);
  const checks: Check[] = pull.statusCheckRollup;
  const missing: string[] = [];
  for (const name of required) {
    const check = checks
      .filter((entry) => (entry.name ?? entry.context) === name)
      .sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""))
      .at(-1);
    const result = check?.conclusion || check?.state || "";
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(result)) continue;
    if (["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED"].includes(result)) {
      const job = /\/job\/(\d+)/.exec(check!.detailsUrl ?? "")?.[1];
      // Without minutes or a runner a job fails before its first step.
      if (!job)
        return { state: "failed", check: name, log: check!.detailsUrl ?? "" };
      const steps = gh(repository, [
        "api",
        `repos/{owner}/{repo}/actions/jobs/${job}`,
        "--jq",
        ".steps | length",
      ]);
      if (!steps.ok) return waiting(steps.detail, true);
      if (steps.stdout.trim() !== "0") {
        const log = gh(repository, [
          "run",
          "view",
          "--job",
          job,
          "--log-failed",
        ]);
        return {
          state: "failed",
          check: name,
          log: log.stdout.trim() || check!.detailsUrl!,
        };
      }
    }
    missing.push(name);
  }
  return missing.length
    ? waiting(
        `no result yet from ${missing.join(", ")}`,
        checks.some(({ status }) => status === "IN_PROGRESS"),
      )
    : { state: "passed" };
}
