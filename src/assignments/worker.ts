// Runs one Codex worker and a repository's checks in separate sandboxes without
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
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  implementsChange,
  type Assignment,
  type Review,
  type Settings,
} from "./store.ts";
import type { Workspace } from "./workspace.ts";

export type WorkerOutput = {
  outcome: "completed" | "needs_input";
  summary: string;
  commit: string | null;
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
    }. \`question\` is null unless you return \`needs_input\`.`,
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
  verdict: { type: "string", enum: ["approved", "rejected"] },
  summary: string,
  findings: { type: "array", items: object(findingFields) },
});

type ReviewRequest = Pick<Review, "base" | "head"> & {
  diff: string;
  checkEvidence: string;
};

function reviewPrompt(assignment: Assignment, review: ReviewRequest): string {
  const previous = assignment.runs.findLast(
    ({ review }) => review != null,
  )?.review;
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
    `Read the exact base-to-head diff at ${review.diff}. Inspect the clean checkout of head. Judge design first and correctness second, separately, so a pass on one never hides a fault in the other. Design: before reading the code closely, decide what you would build for this request from scratch, questioning the approach the brief takes too. Look for a cause left in place behind a patch, a second way to do something that exists, logic or a value away from the module that owns it, and handling of ever more cases that a simpler rule would end. Correctness: does it do what was asked? The brief is the requester's reading of the task. Where it contradicts a requirement written in the repository, such as a specification, the repository's text governs unless the brief says the owner chose to depart from it. Use read-only inspection and checks, with no network or subagents.`,
    review.checkEvidence,
    "Reject only for a material defect in realistic use of the requested change, a clearly missed requirement, or a design that will cost clearly more to undo later than to fix now. For a design finding, name the better approach and what it removes. Keep unlikely or harmless cases in the summary. Preferences never block approval. Weigh the cost of a proposed fix against requester intent, especially when simplification is the goal and extra code for an edge case would do more harm than good.",
    ...(previous?.verdict === "rejected"
      ? [
          `Previous blocking findings for ${previous.base}..${previous.head}:\n\n${previous.findings
            .map(
              ({ requirement, reproduce, expected }) =>
                `Failed requirement: ${requirement}\nReproduce: ${reproduce}\nExpected: ${expected}`,
            )
            .join("\n\n")}`,
          "Treat the previous findings as context subordinate to the current brief and requester clarifications. Focus on verifying the fixes against the current request and checking for regressions they introduced. Only serious new issues can block.",
        ]
      : []),
    "Return a JSON verdict for the exact base and head. In `design`, name the simplest approach you would choose, then say whether this change takes it and what the difference costs. A check that ran and failed blocks approval. Never reject for missing evidence. Name it in the summary and let the requester decide. An approval may include nonblocking remarks in the summary and must have empty findings. Reserve structured findings for blockers. A rejection includes at least one finding with the failed requirement, steps to reproduce the failure, and the expected behavior.",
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
      !(
        (review.verdict === "approved" && review.findings.length === 0) ||
        (review.verdict === "rejected" &&
          review.findings.length > 0 &&
          review.findings.every((finding: Review["findings"][number]) =>
            Object.keys(findingFields).every((field) =>
              nonempty(finding?.[field as keyof typeof findingFields]),
            ),
          ))
      )
    )
      return null;
    return {
      base: pair.base,
      head: pair.head,
      verdict: review.verdict,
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

export type WorkerRequest = {
  assignment: Assignment;
  settings: Settings;
  directory: string;
  cwd: string;
  instruction: string | null;
  token: string;
  review?: ReviewRequest;
};

// The Codex thread a run started, readable even while it is running.
export function startedSession(directory: string): string | null {
  for (const event of events(directory))
    if (event.type === "thread.started" && typeof event.thread_id === "string")
      return event.thread_id;
  return null;
}

function events(directory: string): any[] {
  let text;
  try {
    text = readFileSync(join(directory, "events.jsonl"), "utf8");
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

// Resolves once Codex exits, with its own error when it failed.
export async function launch(request: WorkerRequest): Promise<string | null> {
  const { assignment, settings, directory, cwd, review } = request;
  mkdirSync(directory, { recursive: true });
  const schema = join(directory, "schema.json");
  writeFileSync(schema, JSON.stringify(review ? reviewSchema : outputSchema));
  const session = review ? null : assignment.workerSession;
  const text = review
    ? reviewPrompt(assignment, review)
    : session
      ? (request.instruction ??
        "You were interrupted. Check the current state of your work and finish the assignment.")
      : [prompt(assignment), request.instruction]
          .filter((part) => part !== null)
          .join("\n\n");
  writeFileSync(join(directory, "prompt.md"), text);
  const sandbox =
    !review && implementsChange(assignment.operation)
      ? [
          "-c",
          "features.network_proxy=true",
          "-c",
          'default_permissions="worker"',
          "-c",
          'permissions.worker={extends=":workspace",network={enabled=true,allow_local_binding=true}}',
        ]
      : ["-c", 'sandbox_mode="read-only"'];
  const options = [
    "--json",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "-m",
    settings.model,
    "-c",
    `model_reasoning_effort="${settings.effort}"`,
    ...sandbox,
    "--output-schema",
    schema,
    "-o",
    join(directory, "output.json"),
  ];
  const input = openSync(join(directory, "prompt.md"), "r");
  const output = openSync(join(directory, "events.jsonl"), "a");
  const errors = openSync(join(directory, "stderr.log"), "a");
  try {
    const child = spawn(
      "codex",
      session
        ? ["exec", "resume", ...options, session, "-"]
        : // A resumed thread keeps this choice, and Codex refuses it there.
          ["exec", "--no-subagents", ...options, "-"],
      {
        cwd,
        env: environment(request.token),
        stdio: [input, output, errors],
        timeout: workerLimitMs,
      },
    );
    const code = await new Promise<number | string | null>(
      (resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) => resolve(code ?? signal));
      },
    );
    if (code === 0) return null;
    const failure = events(directory).findLast(
      (event) => event.type === "error" || event.type === "turn.failed",
    );
    return (
      failure?.message ??
      failure?.error?.message ??
      `codex ended with ${code}: ${readFileSync(join(directory, "stderr.log"), "utf8").trim().slice(-1000)}`
    );
  } finally {
    for (const file of [input, output, errors]) closeSync(file);
  }
}

// Runs the check command over the committed copy. It may write there and to a
// private /tmp, and sees no other `scriptorium` state.
export function check(
  command: string,
  workspace: Workspace,
  home: string,
): { passed: boolean; output: string } {
  const { tree } = workspace;
  const { status, stdout, stderr, error, signal } = spawnSync(
    "bwrap",
    [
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
      "--tmpfs",
      home,
      "--bind",
      tree,
      tree,
      "--ro-bind",
      workspace.git,
      workspace.git,
      "--unshare-net",
      "--unshare-pid",
      "--die-with-parent",
      "--clearenv",
      "--setenv",
      "HOME",
      "/tmp",
      "--setenv",
      "CI",
      "1",
      "--setenv",
      "PATH",
      process.env.PATH ?? "/usr/bin:/bin",
      // The host's installed package managers, which it cannot download.
      "--setenv",
      "COREPACK_HOME",
      process.env.COREPACK_HOME ??
        join(
          process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
          "node",
          "corepack",
        ),
      ...Object.entries(offline).flatMap((entry) => ["--setenv", ...entry]),
      "--chdir",
      tree,
      "--",
      "sh",
      "-c",
      command,
    ],
    {
      encoding: "utf8",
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
