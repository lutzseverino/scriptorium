// One detached process per run: it prepares the copy, runs the worker, checks
// and publishes the result, records it, then starts the next eligible work.
// It outlives the command that started it. Every record it makes requires its
// run token, so a runner replaced by recovery or cancellation changes nothing.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispatch } from "./dispatch.ts";
import { find } from "./schedule.ts";
import {
  label,
  openStore,
  type Assignment,
  type Run,
  type Store,
} from "./store.ts";
import { check, launch, readOutput, startedSession } from "./worker.ts";
import { commit, prepare, publish, resolveRevision } from "./workspace.ts";

const [home, id, token] = process.argv.slice(2);
const store = openStore(home);
try {
  await execute(store, Number(id), token);
} finally {
  dispatch(store);
  store.close();
}

async function execute(store: Store, id: number, token: string) {
  const record = (change: (assignment: Assignment, run: Run) => string) =>
    store.change((snapshot, write) => {
      const assignment = find(snapshot, id);
      const run = assignment.runs.at(-1);
      if (assignment.state !== "running" || run?.token !== token)
        throw new Error("this run was replaced");
      write.event(id, null, change(assignment, run));
      write.save(assignment);
      return assignment;
    });
  const stop = (reason: string, detail: string) =>
    record((assignment, run) => {
      assignment.state = "stopped";
      assignment.stop = { reason, detail };
      run.outcome = reason;
      run.endedAt = new Date().toISOString();
      return `stopped: ${reason}`;
    });

  let assignment = find(store.read(), id);
  try {
    const run = assignment.runs.at(-1)!;
    const directory = store.runDirectory(id, run.number);
    mkdirSync(directory, { recursive: true });
    const workspace = store.workspace(id);
    const writes = assignment.operation === "implement";
    let cwd = assignment.target || directory;
    if (writes) {
      const base = assignment.baseRevision ?? baseOf(store, assignment);
      prepare(workspace, assignment.target, assignment.branch!, base);
      cwd = workspace.tree;
      assignment = record((assignment) => {
        assignment.baseRevision = base;
        return `prepared at ${base}`;
      });
    }

    // A recovered run may already hold its worker's result.
    if (readOutput(directory) === null) {
      const session = assignment.workerSession ?? startedSession(directory);
      const failure = await launch({
        assignment: { ...assignment, workerSession: session },
        settings: store.settings(),
        directory,
        cwd,
        instruction: run.instruction,
        token,
      });
      assignment = record((assignment) => {
        assignment.workerSession = session ?? startedSession(directory);
        return "worker ended";
      });
      if (readOutput(directory) === null) {
        stop("worker_failed", failure ?? "the worker returned no result");
        return;
      }
    }
    const output = readOutput(directory)!;

    if (output.outcome === "needs_input") {
      record((assignment, run) => {
        assignment.state = "needs_input";
        assignment.questions.push({
          id: questionId(assignment),
          run: run.number,
          recipient: "orchestrator",
          kind: "worker",
          ...output.question!,
          answer: null,
        });
        run.outcome = "needs_input";
        run.endedAt = new Date().toISOString();
        return "asked a question";
      });
      return;
    }

    if (!writes) {
      record((assignment, run) => {
        assignment.state = "completed";
        assignment.result = output.summary;
        run.outcome = "completed";
        run.endedAt = new Date().toISOString();
        return "completed";
      });
      return;
    }

    const message = output.commit?.split("\n")[0].trim() || assignment.title;
    const head = commit(workspace, message);
    if (head === assignment.baseRevision) {
      stop("no_change", output.summary);
      return;
    }
    const checked = check(assignment.check!, workspace, store.home);
    writeFileSync(join(directory, "checks.log"), checked.output);
    if (!checked.passed) {
      record((assignment, run) => {
        run.outcome = "checks_failed";
        run.revision = head;
        run.endedAt = new Date().toISOString();
        assignment.head = head;
        assignment.checks = "failed";
        assignment.result = output.summary;
        assignment.failedAttempts += 1;
        assignment.instruction = `The check \`${assignment.check}\` failed on your change. Fix the cause within the assignment.\n\n\`\`\`\n${checked.output.slice(-6000)}\n\`\`\``;
        if (assignment.failedAttempts < assignment.attemptLimit) {
          assignment.state = "accepted";
          return `checks failed at ${head}; another attempt remains`;
        }
        assignment.state = "needs_input";
        assignment.questions.push({
          id: questionId(assignment),
          run: run.number,
          recipient: "owner",
          kind: "attempt_limit",
          text: `The checks failed after ${assignment.failedAttempts} attempts. Is there a different approach worth one more?`,
          options: [],
          recommendation: null,
          answer: null,
        });
        return `checks failed at ${head}; the attempt limit is reached`;
      });
      return;
    }
    try {
      publish(workspace, assignment.target, assignment.branch!, head);
    } catch (error) {
      stop("branch_not_updated", (error as Error).message);
      return;
    }
    record((assignment, run) => {
      run.outcome = "completed";
      run.revision = head;
      run.endedAt = new Date().toISOString();
      assignment.state = "completed";
      assignment.head = head;
      assignment.checks = "passed";
      assignment.result = output.summary;
      return `completed at ${head}`;
    });
  } catch (error) {
    // Nothing is recorded when the run was replaced meanwhile.
    stop("execution_failed", (error as Error).message);
  }
}

function baseOf(store: Store, assignment: Assignment): string {
  const base = assignment.base ?? "HEAD";
  const source = /^A(\d+)$/.exec(base);
  return resolveRevision(
    assignment.target,
    source ? (find(store.read(), Number(source[1])).head ?? base) : base,
  );
}

function questionId(assignment: Assignment): string {
  return `${label(assignment.id)}.Q${assignment.questions.length + 1}`;
}
