// One detached process per run: it prepares the copy, runs the worker, checks
// and publishes the result, records it, then starts the next eligible work.
// It outlives the command that started it. Every record it makes requires its
// run token, so a runner replaced by recovery or cancellation changes nothing.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispatch } from "./dispatch.ts";
import { find } from "./schedule.ts";
import {
  implementsChange,
  label,
  openStore,
  type Assignment,
  type Review,
  type Run,
  type Store,
} from "./store.ts";
import {
  check,
  launch,
  readOutput,
  readReview,
  startedSession,
} from "./worker.ts";
import {
  commit,
  discard,
  prepare,
  publish,
  resolveRevision,
  reviewDiff,
} from "./workspace.ts";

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

  const failed = (
    assignment: Assignment,
    run: Run,
    reason: string,
    instruction: string,
    question: string,
  ) => {
    run.outcome = reason;
    run.revision = assignment.head;
    run.endedAt = new Date().toISOString();
    assignment.failedAttempts += 1;
    assignment.instruction = instruction;
    if (assignment.failedAttempts < assignment.attemptLimit) {
      assignment.state = "accepted";
      return `${reason} at ${assignment.head}; another attempt remains`;
    }
    assignment.state = "needs_input";
    assignment.questions.push({
      id: questionId(assignment),
      run: run.number,
      recipient: "owner",
      kind: "attempt_limit",
      text: `${question} The assignment has ${assignment.failedAttempts} failed attempts. Is there a different approach worth one more?`,
      options: [],
      recommendation: null,
      answer: null,
    });
    return `${reason} at ${assignment.head}; the attempt limit is reached`;
  };

  const review = async (assignment: Assignment, directory: string) => {
    const pair = { base: assignment.baseRevision!, head: assignment.head! };
    const combined = assignment.operation === "implement_and_review";
    const source = combined ? store.workspace(id).git : assignment.target;
    // Each launch has its own output. A recovered runner cannot accept output
    // left by a process whose successful exit it never observed.
    const reviewDirectory = join(directory, "reviews", token);
    const snapshot = {
      tree: join(directory, "review-copy", "repository"),
      git: join(directory, "review-copy", "git"),
    };
    const diff = join(reviewDirectory, "change.diff");
    // A correction can start a new run while the checked pair stays the same.
    const checkedRun = combined
      ? assignment.runs.findLast(
          (run) =>
            run.revision === pair.head &&
            existsSync(join(store.runDirectory(id, run.number), "checks.log")),
        )
      : null;
    const evidence = join(
      checkedRun ? store.runDirectory(id, checkedRun.number) : reviewDirectory,
      "checks.log",
    );
    let checks = assignment.checks;
    try {
      if (combined && !checkedRun)
        throw new Error("the tested head has no check log");
      discard(snapshot);
      mkdirSync(reviewDirectory, { recursive: true });
      if (!combined && assignment.check) {
        prepare(snapshot, source, null, pair.head);
        const checked = check(assignment.check, snapshot, store.home);
        writeFileSync(evidence, checked.output);
        checks = checked.passed ? "passed" : "failed";
        discard(snapshot);
      }
      prepare(snapshot, source, null, pair.head, assignment.target);
      reviewDiff(snapshot, pair.base, pair.head, diff);
      const failure = await launch({
        assignment,
        settings: store.settings(),
        directory: reviewDirectory,
        cwd: snapshot.tree,
        instruction: null,
        token,
        review: {
          ...pair,
          diff,
          checkEvidence: assignment.check
            ? `The runner checked this exact head with \`${assignment.check}\`. Result: ${checks}. Read ${evidence} for the full output. A failed check blocks approval.`
            : "No check command was supplied. Run appropriate read-only checks and describe what you verified.",
        },
      });
      const verdict =
        failure === null ? readReview(reviewDirectory, pair) : null;
      if (!verdict || (checks === "failed" && verdict.verdict === "approved")) {
        stop(
          "review_pending",
          failure ?? "the reviewer returned no valid verdict for this change",
        );
        return;
      }
      record((current, run) => {
        if (
          current.baseRevision !== pair.base ||
          current.head !== pair.head ||
          !current.reviewPending
        )
          throw new Error("the pair awaiting review changed");
        if (combined && verdict.verdict === "approved")
          publish(
            store.workspace(id),
            current.target,
            current.branch!,
            pair.head,
          );
        run.review = verdict;
        current.review = verdict;
        current.reviewPending = false;
        current.checks = checks;
        if (combined && verdict.verdict === "rejected") {
          return failed(
            current,
            run,
            "review_rejected",
            rejectionInstruction(verdict),
            "Independent review rejected the change.",
          );
        }
        if (!combined) current.result = verdict.summary;
        current.state = "completed";
        run.revision = pair.head;
        run.outcome = "completed";
        run.endedAt = new Date().toISOString();
        return `review ${verdict.verdict} at ${pair.base}..${pair.head}`;
      });
    } catch (error) {
      stop("review_pending", (error as Error).message);
    } finally {
      discard(snapshot);
    }
  };

  let assignment = find(store.read(), id);
  try {
    const run = assignment.runs.at(-1)!;
    const directory = store.runDirectory(id, run.number);
    mkdirSync(directory, { recursive: true });
    const workspace = store.workspace(id);
    if (assignment.reviewPending) {
      await review(assignment, directory);
      return;
    }
    const writes = implementsChange(assignment.operation);
    const combined = assignment.operation === "implement_and_review";
    let cwd = assignment.target || directory;
    if (writes) {
      const base = assignment.baseRevision ?? baseOf(store, assignment);
      prepare(workspace, assignment.target, assignment.branch!, base);
      cwd = workspace.tree;
      assignment = record((assignment) => {
        assignment.baseRevision = base;
        if (combined) assignment.review = null;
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
    const rejected =
      combined &&
      assignment.runs.findLast(
        ({ review }) =>
          review?.verdict === "rejected" &&
          review.base === assignment.baseRevision &&
          review.head === head,
      )?.review;
    if (rejected) {
      record((assignment, run) => {
        assignment.head = head;
        assignment.checks = "passed";
        assignment.result = output.summary;
        assignment.review = rejected;
        return failed(
          assignment,
          run,
          "review_unchanged",
          `The previous attempt left the rejected commit unchanged.\n\n${rejectionInstruction(rejected)}`,
          "The implementer left the rejected commit unchanged.",
        );
      });
      return;
    }
    const checking = combined
      ? {
          tree: join(directory, "checking", "repository"),
          git: join(directory, "checking", "git"),
        }
      : workspace;
    const checked = (() => {
      if (!combined) return check(assignment.check!, workspace, store.home);
      try {
        discard(checking);
        prepare(checking, workspace.git, null, head, assignment.target);
        return check(assignment.check!, checking, store.home);
      } finally {
        discard(checking);
      }
    })();
    writeFileSync(join(directory, "checks.log"), checked.output);
    if (!checked.passed) {
      record((assignment, run) => {
        assignment.head = head;
        assignment.checks = "failed";
        assignment.result = output.summary;
        assignment.review = null;
        return failed(
          assignment,
          run,
          "checks_failed",
          `The check \`${assignment.check}\` failed on your change. Fix the cause within the assignment.\n\n\`\`\`\n${checked.output.slice(-6000)}\n\`\`\``,
          "The checks failed.",
        );
      });
      return;
    }
    if (combined) {
      assignment = record((assignment, run) => {
        assignment.head = head;
        assignment.checks = "passed";
        assignment.result = output.summary;
        assignment.review = null;
        assignment.reviewPending = true;
        run.revision = head;
        return `checked ${head}; review pending`;
      });
      await review(assignment, directory);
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

function rejectionInstruction(review: Review): string {
  const findings = review.findings
    .map(
      ({ requirement, reproduce, expected }) =>
        `Failed requirement: ${requirement}\nReproduce: ${reproduce}\nExpected: ${expected}`,
    )
    .join("\n\n");
  return `Independent review rejected ${review.base}..${review.head}. Fix these findings on the current branch.\n\n${findings}`;
}

function questionId(assignment: Assignment): string {
  return `${label(assignment.id)}.Q${assignment.questions.length + 1}`;
}
