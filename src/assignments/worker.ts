// Runs one Codex or Claude Code worker and a repository's checks in separate sandboxes without
// internet access. Writing workers have private loopback for local servers.
// A worker's environment carries no caller identity or credential variable,
// and its sandbox can write only its own copy.
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { claudeRoom, openRelay, room, roomEnvironment } from "./room.ts";
import {
  implementsChange,
  type Assignment,
  type ChangeRecord,
  type Review,
  type Settings,
} from "./store.ts";
import type { Workspace } from "./workspace.ts";

export type WorkerOutput = {
  outcome: "completed" | "needs_input";
  summary: string;
  commit: string | null;
  record?: ChangeRecord | null;
  question: {
    text: string;
    options: string[];
    recommendation: string | null;
  } | null;
};

const nullable = (schema: object) => ({ anyOf: [schema, { type: "null" }] });
const object = (properties: Record<string, object>) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const outputSchema = object({
  outcome: { type: "string", enum: ["completed", "needs_input"] },
  summary: { type: "string" },
  commit: nullable({ type: "string" }),
  record: nullable(
    object({
      summary: { type: "string" },
      evidence: { type: "string" },
      risk: { type: "string" },
      review: nullable({ type: "string" }),
      issue: nullable({ type: "string" }),
    }),
  ),
  question: nullable(
    object({
      text: { type: "string" },
      options: { type: "array", items: { type: "string" } },
      recommendation: nullable({ type: "string" }),
    }),
  ),
});

export function prompt(assignment: Assignment): string {
  const writes = implementsChange(assignment.operation);
  return [
    `# ${assignment.title}`,
    assignment.brief,
    ...(assignment.intent
      ? [`## Requester intent\n\n${assignment.intent}`]
      : []),
    ...(assignment.references.length
      ? [
          `## References\n\n${assignment.references.map((line) => `- ${line}`).join("\n")}`,
        ]
      : []),
    `## How to work

- ${
      writes
        ? "Make the change in the current directory, a private copy of the repository. Follow its conventions and add or update tests for changed behavior."
        : "Answer from the current directory and the references. You cannot change files."
    }
- Stay inside this assignment. Mention anything else you notice in the summary.
- ${
      writes
        ? `You have no internet access but can use local servers on 127.0.0.1. Run the affected tests as you work. Do not commit. Afterwards, the runner commits your change and runs \`${assignment.check}\` once on the finished commit.
- If the sandbox prevents a test from running, name it and explain why in your summary, then finish with \`completed\`. Do not ask for access or work around the sandbox. The check runs outside it.`
        : "You have no network access."
    }
- If the assignment leaves open a choice that changes what its requester gets, and neither it nor the repository settles it, stop with \`needs_input\` and ask one plain question with your recommendation. Decide routine technical choices yourself and name them in the summary.

## Result

Return \`completed\` with a short \`summary\` of ${
      writes
        ? "what changed, how you tested it and what remains uncertain, and `commit`, a one-line Conventional Commit message"
        : "your answer with its sources and what remains uncertain, and a null `commit`"
    }. ${
      assignment.deliver
        ? "`record` becomes the commit message and the pull request. Write it short and in plain words, for somebody who wonders about this change in a year: `summary` says what changed and why, `evidence` what you tested and what that showed, `risk` what could go wrong and how to undo it. `review` is null until you are told about one. `issue` is a line such as `Closes #12` when the assignment names an issue, else null. Anyone may read it, so leave out host paths, private names and conversations."
        : "`record` is null."
    } \`question\` is null unless you return \`needs_input\`.`,
  ].join("\n\n");
}

const string = { type: "string" };
const findingFields = {
  requirement: string,
  reproduce: string,
  expected: string,
};
const reviewSchema = object({
  base: string,
  head: string,
  design: string,
  summary: string,
  findings: { type: "array", items: object(findingFields) },
});

type ReviewRequest = Pick<Review, "base" | "head"> & {
  diff: string;
  checkLog: string;
  checkEvidence: string;
};

function reviewPrompt(assignment: Assignment, review: ReviewRequest): string {
  return [
    `# Review: ${assignment.title}`,
    `Brief:\n\n${assignment.brief}`,
    ...(assignment.intent
      ? [
          `Requester intent and clarifications (later corrections take precedence):\n\n${assignment.intent}`,
        ]
      : []),
    `References:\n${assignment.references.join("\n") || "None supplied."}`,
    `Base: ${review.base}\nHead: ${review.head}`,
    `Read the exact base-to-head diff at ${review.diff}. Inspect the clean checkout of head. Use read-only inspection and checks, with no network or subagents.`,
    review.checkEvidence,
    "You advise once. The requester decides what to act on, and the change doesn't come back to you. Judge design and correctness separately, so a pass on one never hides a fault in the other.",
    "Design, before reading the code closely: decide what you would build for this request from scratch, questioning the approach the brief takes too. Look for a cause left in place behind a patch, a second way to do something that exists, logic or a value away from the module that owns it, and handling of ever more cases that a simpler rule would end. In `design`, name the simplest approach you would choose, even a radically different one that makes the problem disappear. Say whether this change takes it, what the difference costs and what yours removes. If the change already takes it, say so and stop there.",
    "Correctness: does it do what was asked? The brief is the requester's reading of the task. Where it contradicts a requirement written in the repository, such as a specification, the repository's text governs unless the brief says the owner chose to depart from it. In `findings`, list only a missed requirement or a fault someone will realistically meet, each with the requirement it fails, steps to reproduce it and the expected behavior. Leave out rare or harmless cases, preferences, and anything whose fix would do more harm than the fault. An empty list is a good result.",
    "Return JSON for the exact base and head. In `summary`, say what you verified and what evidence is missing.",
  ].join("\n\n");
}

export function readReview(
  directory: string,
  pair: Pick<Review, "base" | "head">,
): Review | null {
  const nonempty = (value: unknown) =>
    typeof value === "string" && value.trim() !== "";
  try {
    const review = JSON.parse(
      readFileSync(join(directory, "output.json"), "utf8"),
    );
    if (
      review.base !== pair.base ||
      review.head !== pair.head ||
      !nonempty(review.design) ||
      !nonempty(review.summary) ||
      !Array.isArray(review.findings) ||
      !review.findings.every((finding: Review["findings"][number]) =>
        Object.keys(findingFields).every((field) =>
          nonempty(finding?.[field as keyof typeof findingFields]),
        ),
      )
    )
      return null;
    return {
      base: pair.base,
      head: pair.head,
      summary: `${review.design}\n\n${review.summary}`,
      findings: review.findings.map(
        ({ requirement, reproduce, expected }: Review["findings"][number]) => ({
          requirement,
          reproduce,
          expected,
        }),
      ),
    };
  } catch {
    return null;
  }
}

// What keeps a record from going out, or null.
export function recordProblem(
  assignment: Assignment,
  title: string,
  record: WorkerOutput["record"],
  home: string,
): string | null {
  if (!record) return "has only a title";
  for (const part of ["summary", "evidence", "risk"] as const)
    if (!record[part]?.trim()) return `has no ${part}`;
  if (
    assignment.review?.findings.length &&
    !assignment.corrected &&
    !record.review?.trim()
  )
    return "doesn't say what the review advised and what you declined";
  const text = [title, ...Object.values(record)].join("\n");
  const path = [homedir(), assignment.target, home].find((path) =>
    text.includes(path),
  );
  return path ? `names the host path ${path}, and anyone may read it` : null;
}

export function changeMessage(assignment: Assignment) {
  const { record, review, corrected, issue } = assignment;
  const advice = corrected
    ? "This corrects the change after its review and wasn't reviewed again."
    : review?.findings.length
      ? `Review: ${record!.review}`
      : "Review: one fresh review found nothing to fix.";
  return `${record!.title}

## Summary

${record!.summary.trim()}

## Evidence

${record!.evidence.trim()}

The repository's own check passed on this commit before it was pushed.

${advice.trim()}

## Merge Danger

${record!.risk.trim()}

## Related issue

${issue ? `Closes #${/\d+$/.exec(issue)}` : /#\d+/.test(record!.issue ?? "") ? record!.issue!.trim() : "Direct change: requested by the maintainer without an issue."}`;
}

export type WorkerRequest = {
  assignment: Assignment;
  settings: Settings;
  directory: string;
  cwd: string;
  instruction: string | null;
  token: string;
  review?: ReviewRequest;
};

// The session a run started, readable even while it is running.
export function startedSession(directory: string): string | null {
  for (const event of events(directory)) {
    if (event.type === "thread.started") return event.thread_id;
    if (event.type === "system" && event.subtype === "init")
      return event.session_id;
  }
  return null;
}

function events(directory: string, from = 0): any[] {
  let text;
  try {
    text = readFileSync(join(directory, "events.jsonl"))
      .subarray(from)
      .toString();
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

export function readOutput(directory: string): WorkerOutput | null {
  try {
    const output = JSON.parse(
      readFileSync(join(directory, "output.json"), "utf8"),
    );
    if (output.outcome === "completed" && typeof output.summary === "string")
      return output;
    if (output.outcome === "needs_input" && output.question?.text)
      return output;
    return null;
  } catch {
    return null;
  }
}

const workerVariables = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "XDG_RUNTIME_DIR",
];

// Without a network, pnpm must use the packages the copy was given instead of
// reinstalling them.
const offline = { pnpm_config_verify_deps_before_run: "false" };

function environment(token: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      workerVariables.flatMap((name) =>
        process.env[name] === undefined ? [] : [[name, process.env[name]]],
      ),
    ),
    ...offline,
    SCRIPTORIUM_RUN: token,
  };
}

const workerLimitMs = 60 * 60_000;

export type Failure = {
  message: string;
  // When a usage limit ends, if that is what stopped the worker.
  until: string | null;
};

const unknownLimitMs = 30 * 60_000;

// When to try again after a usage limit: at the stated reset, or in half an
// hour when none can be read.
export function limitReset(stated: string | number, now = Date.now()): string {
  const text = String(stated).replace(/(\d)(st|nd|rd|th)\b/, "$1");
  let time = typeof stated === "number" ? stated * 1000 : Date.parse(text);
  if (Number.isNaN(time) && text !== "") {
    time = Date.parse(`${new Date(now).toDateString()} ${text}`);
    if (time < now) time += 24 * 60 * 60_000;
  }
  return new Date(time > now ? time : now + unknownLimitMs).toISOString();
}

function failure(events: any[], fallback: string): Failure {
  const failed = events.findLast(
    (event) =>
      event.type === "error" ||
      event.type === "turn.failed" ||
      (event.type === "result" && event.is_error),
  );
  const message =
    failed?.message ??
    failed?.error?.message ??
    failed?.errors?.join("\n") ??
    failed?.result ??
    fallback;
  const claude = events.findLast(
    (event) => event.type === "rate_limit_event",
  )?.rate_limit_info;
  if (claude?.status === "rejected")
    return { message, until: limitReset(claude.resetsAt ?? "") };
  // Codex: "… or try again at Dec 27th, 2026 12:40 AM."
  if (/\b(hit|reached) your .*\blimit\b|\blimit reached\b/i.test(message))
    return {
      message,
      until: limitReset(/try again at (.+?)\.?$/i.exec(message)?.[1] ?? ""),
    };
  return { message, until: null };
}

const isClaude = (model: string) => model.startsWith("claude");

const quoted = (args: string[]) =>
  args.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`).join(" ");

// Work from an issue runs whole in a sealed room. Otherwise Claude Code runs on
// the host, where it can't separate its commands from inside a sandbox. It gets
// tools that only read, and a shell whose every command runs in its own
// sandbox, so nothing else can write.
function claude(
  { assignment, settings, directory, cwd, token, review }: WorkerRequest,
  schema: string,
  session: string | null,
  relay: { socket: string } | null,
) {
  const writes = !review && implementsChange(assignment.operation);
  const args = (tools: string) => [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    // A worker could otherwise change its own settings.
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--dangerously-skip-permissions",
    "--tools",
    tools,
    "--model",
    assignment.model ?? settings.model,
    "--effort",
    settings.effort,
    "--json-schema",
    schema,
    ...(session ? ["--resume", session] : []),
  ];
  const limits = {
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    BASH_DEFAULT_TIMEOUT_MS: "600000",
    BASH_MAX_TIMEOUT_MS: "1800000",
  };
  if (relay) {
    const copy = dirname(cwd);
    const sessions = writes ? join(copy, "home") : null;
    if (sessions) mkdirSync(sessions, { recursive: true });
    const evidence = review ? [review.diff, review.checkLog] : [];
    return {
      command: "bwrap",
      args: claudeRoom(
        {
          read: [join(copy, "git"), ...evidence, ...(writes ? [] : [cwd])],
          write: writes ? [cwd] : [],
        },
        sessions,
        relay.socket,
        { ...limits, ...offline },
        args("Bash,Read,Edit,Write,Glob,Grep"),
      ),
      env: roomEnvironment(token),
    };
  }
  const temporary = join(directory, "tmp");
  mkdirSync(temporary, { recursive: true });
  const shell = join(directory, "shell");
  const binds = [temporary, ...(writes ? [cwd] : [])];
  const sandbox = quoted([
    ...isolated,
    ...binds.flatMap((path) => ["--bind", path, path]),
  ]);
  writeFileSync(shell, `#!/bin/sh\nexec bwrap ${sandbox} -- bash -c "$1"\n`, {
    mode: 0o755,
  });
  return {
    command: "claude",
    args: args("Bash,Read,Glob,Grep"),
    env: {
      ...environment(token),
      CLAUDE_CODE_SHELL_PREFIX: shell,
      CLAUDE_CODE_TMPDIR: temporary,
      ...limits,
    },
  };
}

const claudeGuide = `## Tools

Change files with shell commands, which can write only in the current directory and their own temporary directory. Read and follow the repository's AGENTS.md or CLAUDE.md. When the assignment names a skill, read its SKILL.md under \`.agents/skills\`, \`.claude/skills\` or \`~/.claude/skills\`.`;

// Resolves once the worker exits, with its own error when it failed.
export async function launch(request: WorkerRequest): Promise<Failure | null> {
  const relay = request.assignment.issue ? await openRelay() : null;
  try {
    return await start(request, relay);
  } finally {
    relay?.close();
  }
}

async function start(
  request: WorkerRequest,
  relay: { socket: string } | null,
): Promise<Failure | null> {
  const { assignment, settings, directory, cwd, review } = request;
  mkdirSync(directory, { recursive: true });
  const model = assignment.model ?? settings.model;
  const schema = join(directory, "schema.json");
  const schemaText = JSON.stringify(review ? reviewSchema : outputSchema);
  writeFileSync(schema, schemaText);
  const session = review ? null : assignment.workerSession;
  const text = review
    ? reviewPrompt(assignment, review)
    : session
      ? (request.instruction ??
          "You were interrupted. Check the current state of your work and finish the assignment.") +
        (assignment.deliver
          ? "\n\nReturn `commit` and the whole `record` again, brought up to date."
          : "")
      : [prompt(assignment), request.instruction]
          .filter((part) => part !== null)
          .join("\n\n");
  writeFileSync(
    join(directory, "prompt.md"),
    isClaude(model) && !session ? `${text}\n\n${claudeGuide}` : text,
  );
  const sandbox =
    !review && implementsChange(assignment.operation)
      ? [
          "-c",
          "features.network_proxy=true",
          "-c",
          'default_permissions="worker"',
          // Codex keeps .agents read-only, but skills are ordinary work here.
          "-c",
          'permissions.worker={extends=":workspace",filesystem={":workspace_roots"={".agents"="write"}},network={enabled=true,allow_local_binding=true}}',
        ]
      : ["-c", 'sandbox_mode="read-only"'];
  const options = [
    "--json",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "-m",
    model,
    "-c",
    `model_reasoning_effort="${settings.effort}"`,
    ...sandbox,
    "--output-schema",
    schema,
    "-o",
    join(directory, "output.json"),
  ];
  if (relay && !isClaude(model))
    throw new Error("work from an issue runs only in Claude Code");
  const { command, args, env } = isClaude(model)
    ? claude(request, schemaText, session, relay)
    : {
        command: "codex",
        args: session
          ? ["exec", "resume", ...options, session, "-"]
          : // A resumed thread keeps this choice, and Codex refuses it there.
            ["exec", "--no-subagents", ...options, "-"],
        env: environment(request.token),
      };
  const log = join(directory, "events.jsonl");
  const input = openSync(join(directory, "prompt.md"), "r");
  const output = openSync(log, "a");
  const { size } = statSync(log);
  const errors = openSync(join(directory, "stderr.log"), "a");
  try {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: [input, output, errors],
      timeout: workerLimitMs,
    });
    const code = await new Promise<number | string | null>(
      (resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) => resolve(code ?? signal));
      },
    );
    const added = events(directory, size);
    const answer = added.findLast((event) => event.type === "result");
    if (answer?.structured_output && !answer.is_error)
      writeFileSync(
        join(directory, "output.json"),
        JSON.stringify(answer.structured_output),
      );
    if (code === 0 && !answer?.is_error) return null;
    return failure(
      added,
      `${command} ended with ${code}: ${readFileSync(join(directory, "stderr.log"), "utf8").trim().slice(-1000)}`,
    );
  } finally {
    for (const file of [input, output, errors]) closeSync(file);
  }
}

// A command here sees the host read-only, without a network or the sockets of
// host services, which live in /run and /tmp.
const isolated = [
  "--ro-bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
  "--tmpfs",
  "/tmp",
  "--tmpfs",
  "/run",
  "--unshare-net",
  "--unshare-pid",
  "--die-with-parent",
];

// Runs the check command over the committed copy. It may write there and to a
// private /tmp, and sees no other `scriptorium` state. Sealed, it sees nothing
// else of the host either: it runs code that nobody has read.
export function check(
  assignment: Assignment,
  workspace: Workspace,
  home: string,
  base = assignment.baseRevision!,
): { passed: boolean; output: string } {
  const { tree } = workspace;
  const corepack =
    process.env.COREPACK_HOME ??
    join(
      process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
      "node",
      "corepack",
    );
  const { status, stdout, stderr, error, signal } = spawnSync(
    "bwrap",
    [
      ...(assignment.issue
        ? room({ read: [workspace.git], write: [tree] })
        : [
            ...isolated,
            "--tmpfs",
            home,
            "--bind",
            tree,
            tree,
            "--ro-bind",
            workspace.git,
            workspace.git,
            "--clearenv",
            "--setenv",
            "PATH",
            process.env.PATH ?? "/usr/bin:/bin",
            // The host's installed package managers, which it can't download.
            "--setenv",
            "COREPACK_HOME",
            corepack,
          ]),
      "--setenv",
      "HOME",
      "/tmp",
      "--setenv",
      "CI",
      "1",
      "--setenv",
      "SCRIPTORIUM_BASE",
      base,
      ...Object.entries(offline).flatMap((entry) => ["--setenv", ...entry]),
      "--chdir",
      tree,
      "--",
      "sh",
      "-c",
      assignment.check!,
    ],
    {
      encoding: "utf8",
      env: roomEnvironment(),
      timeout: 10 * 60_000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const output = `${stdout ?? ""}${stderr ?? ""}`;
  if (error && signal === null) throw error;
  return {
    passed: status === 0,
    output: signal ? `${output}\nended with ${signal}` : output,
  };
}

// The live processes of one run, by the token in their environment. A runner
// that died can leave its worker behind, so its own process proves nothing.
export function runProcesses(token: string): number[] {
  return readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) return [];
    try {
      return readFileSync(`/proc/${name}/environ`, "utf8")
        .split("\0")
        .includes(`SCRIPTORIUM_RUN=${token}`)
        ? [Number(name)]
        : [];
    } catch {
      return [];
    }
  });
}

// Ends every process of a run and confirms that none is left.
export async function endRun(token: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const live = runProcesses(token);
    if (live.length === 0) return;
    for (const process_ of live)
      try {
        process.kill(process_, attempt < 20 ? "SIGTERM" : "SIGKILL");
      } catch {
        // It ended between the listing and the signal.
      }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("the previous worker did not stop");
}
