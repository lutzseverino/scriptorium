// One detached process per run: it prepares the copy, runs the worker, checks
// and publishes the result, records it, then starts the next eligible work.
// It outlives the command that started it. Every record it makes requires its
// run token, so a runner replaced by recovery or cancellation changes nothing.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as delivery from "./delivery.ts";
import * as pull from "./pull.ts";
import { dispatch } from "./dispatch.ts";
import { find, holdOn } from "./schedule.ts";
import {
  implementsChange,
  label,
  openStore,
  type Assignment,
  type Change,
  type Review,
  type Run,
  type Store,
} from "./store.ts";
import {
  changeMessage,
  check,
  launch,
  readOutput,
  readReview,
  recordProblem,
  startedSession,
  type Failure,
} from "./worker.ts";
import {
  carry,
  commit,
  discard,
  moveTo,
  prepare,
  publish,
  resolveRevision,
  reviewDiff,
} from "./workspace.ts";

// How long the host may take to start a check before the one here decides.
const hostPatienceMs = 15 * 60_000;

const [home, id, token] = process.argv.slice(2);
const store = openStore(home);
let finish: Change<unknown> | undefined;
try {
  finish = await execute(store, Number(id), token);
} finally {
  dispatch(store, undefined, finish);
  store.close();
}

async function execute(store: Store, id: number, token: string) {
  type Update = (assignment: Assignment, run: Run) => string;
  const update =
    (change: Update): Change<Assignment> =>
    (snapshot, write) => {
      const assignment = find(snapshot, id);
      const run = assignment.runs.at(-1);
      if (assignment.state !== "running" || run?.token !== token)
        throw new Error("this run was replaced");
      write.event(id, null, change(assignment, run));
      write.save(assignment);
      return assignment;
    };
  const record = (change: Update) => store.change(update(change));
  const stop = (reason: string, detail: string) =>
    record((assignment, run) => {
      assignment.state = "stopped";
      assignment.stop = { reason, detail };
      run.outcome = reason;
      run.endedAt = new Date().toISOString();
      return `stopped: ${reason}`;
    });

  // Give up the slot until the deadline passes or the hold is released.
  const pause = (reason: string, detail: string, until?: string) =>
    record((assignment, run) => {
      assignment.state = "accepted";
      assignment.recovering = true;
      assignment.pause = until ? { reason, detail, until } : null;
      run.outcome = reason;
      run.endedAt = new Date().toISOString();
      return until ? `${reason} until ${until}` : `${reason}: ${detail}`;
    });
  const pauseOrStop = (reason: string, { message, until }: Failure) =>
    until ? pause("usage_limit", message, until) : stop(reason, message);

  // Checks a commit of the assignment's private copy in a disposable one.
  const checkCopy = (
    assignment: Assignment,
    directory: string,
    head: string,
  ) => {
    const checking = {
      tree: join(directory, "checking", "repository"),
      git: join(directory, "checking", "git"),
    };
    try {
      discard(checking);
      prepare(checking, store.workspace(id).git, null, head, assignment.target);
      return check(assignment.check!, checking, store.home, !!assignment.issue);
    } finally {
      discard(checking);
    }
  };

  const checksFailed = (
    assignment: Assignment,
    run: Run,
    directory: string,
    output: string,
    hosted?: string,
  ) => {
    assignment.checks = "failed";
    const name = hosted
      ? `The host's check \`${hosted}\``
      : `The check \`${assignment.check}\``;
    return failed(
      assignment,
      run,
      "checks_failed",
      `${name} failed on your change. Fix the cause within the assignment.\n\n\`\`\`\n${output.slice(-6000)}\n\`\`\``,
      hosted
        ? `${name} failed again:\n${output.slice(-1500)}\nIf the change isn't at fault, rerun it there and use a plain resume.`
        : `The check failed again. Read ${join(directory, "checks.log")}. If the change isn't at fault, a plain resume reruns only the check.`,
    );
  };

  // Puts the checked and reviewed head on its branch of `origin`, through a
  // pull request where the host has them. It moves the change onto whatever
  // landed there meanwhile, and pauses instead of waiting.
  const push = (
    assignment: Assignment,
    directory: string,
  ): Change<unknown> | undefined => {
    const { target } = assignment;
    const branch = assignment.deliver!;
    const topic = `scriptorium/${label(id).toLowerCase()}`;
    const pauseIfHeld = () => {
      const snapshot = store.read();
      const hold = holdOn(snapshot, find(snapshot, id));
      if (!hold) return false;
      pause("held", hold.detail);
      return true;
    };
    const later = (
      reason: string,
      detail: string,
      minutes: number,
    ): undefined => {
      // Release should retry immediately, even while a check is pending.
      if (pauseIfHeld()) return;
      const until = new Date(Date.now() + minutes * 60_000).toISOString();
      pause(reason, `Not on ${branch} yet: ${detail}.`, until);
    };
    const first = store
      .read()
      .assignments.find(
        (entry) =>
          assignment.dependsOn.includes(entry.id) &&
          entry.state !== "completed",
      );
    if (first)
      return later("push_waiting", `${label(first.id)} comes first`, 2);
    const land = (event: string): undefined => {
      moveTo(store.workspace(id), target, assignment.head!);
      record((assignment, run) => {
        assignment.pushPending = false;
        assignment.state = "completed";
        run.outcome = "completed";
        run.revision = assignment.head;
        run.endedAt = new Date().toISOString();
        return event;
      });
    };
    // Gives the change back to its writer, as one failed attempt.
    const sendBack = (output: string, hosted?: string, first?: Update) =>
      update((assignment, run) => {
        first?.(assignment, run);
        assignment.pushPending = false;
        assignment.pull = undefined;
        return checksFailed(assignment, run, directory, output, hosted);
      });
    // What the pull request for this commit says, opening it first.
    const ask = (topic: string, head: string, message: string) => {
      if (assignment.pull?.commit !== head) {
        delivery.push(target, topic, head, true);
        const url = pull.open(target, branch, topic, message);
        assignment = record((assignment) => {
          const since = new Date().toISOString();
          assignment.pull = { commit: head, since, url };
          return `opened ${url} for ${head}`;
        });
      }
      return pull.judge(target, branch, assignment.pull!.url, head);
    };
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const tip = delivery.fetchTip(target, branch);
        if (delivery.contains(target, tip, assignment.head!))
          return land(`${assignment.head} is on ${branch}`);
        const message = changeMessage(assignment);
        if (
          delivery.parent(target, assignment.head!) !== tip ||
          delivery.messageOf(target, assignment.head!) !== message
        ) {
          const head = assignment.head!;
          const { commit, conflicts } = delivery.rebase(
            target,
            { base: assignment.baseRevision!, head, tip },
            message,
          );
          moveTo(store.workspace(id), target, commit);
          const move: Update = (assignment, run) => {
            assignment.baseRevision = tip;
            assignment.head = commit;
            run.revision = commit;
            return `moved onto ${branch} at ${tip}`;
          };
          if (conflicts !== null)
            return update((assignment, run) => {
              move(assignment, run);
              assignment.pushPending = false;
              assignment.checks = null;
              assignment.state = "accepted";
              assignment.instruction = `${branch} changed while you worked, and your change conflicts with it. The current directory now holds the new ${branch} with your change on top and conflict markers where they collide. Resolve them so that both changes keep their purpose. If they can't both hold, ask.\n\n${conflicts}`;
              run.outcome = "conflict";
              run.endedAt = new Date().toISOString();
              return `conflicts with ${branch} at ${tip}`;
            });
          // Somebody merged it by hand.
          if (delivery.sameFiles(target, commit, tip)) {
            assignment = record((assignment) => {
              assignment.head = tip;
              return `${branch} already has this change`;
            });
            continue;
          }
          const checked = delivery.sameFiles(target, commit, head)
            ? null
            : checkCopy(assignment, directory, commit);
          if (checked) {
            writeFileSync(join(directory, "checks.log"), checked.output);
            if (!checked.passed)
              return sendBack(checked.output, undefined, move);
          }
          assignment = record(move);
        }
        const head = assignment.head!;
        const markers = delivery.leftoverMarkers(target, tip, head);
        if (markers.length) {
          stop("conflict_markers", markers.join("\n"));
          return;
        }
        const verdict = pull.hosted(target)
          ? ask(topic, head, message)
          : ({ state: "passed" } as const);
        if (verdict.state === "failed")
          return sendBack(verdict.log, verdict.check);
        if (verdict.state === "closed") {
          stop(
            "pull_request_closed",
            `${assignment.pull!.url} was closed without merging. Reopen it to go on, or cancel this.`,
          );
          return;
        }
        if (verdict.state === "waiting") {
          const waited = Date.now() - Date.parse(assignment.pull!.since);
          if (verdict.running || waited < hostPatienceMs)
            return later("checks_waiting", verdict.detail, 1);
          assignment = record((assignment) => {
            assignment.pull!.note = `The host's checks didn't run (${verdict.detail}), so the check here decided.`;
            return assignment.pull!.note;
          });
        }
        if (pauseIfHeld()) return;
        // Git takes exactly the checked commit, or nothing if the branch moved.
        // The host then marks the pull request merged.
        if (delivery.push(target, branch, head))
          return land(`merged ${head} into ${branch}`);
      }
      later("push_waiting", "it keeps moving", 2);
    } catch (error) {
      const { message } = error as Error;
      if (error instanceof delivery.Unreachable)
        later("push_waiting", message.split("\n")[0], 2);
      else stop("push_refused", message);
    }
  };

  const failed = (
    assignment: Assignment,
    run: Run,
    reason: string,
    instruction: string,
    detail: string,
  ) => {
    run.outcome = reason;
    run.revision = assignment.head;
    run.endedAt = new Date().toISOString();
    assignment.failedAttempts += 1;
    assignment.instruction = instruction;
    if (assignment.failedAttempts < 2) {
      assignment.state = "accepted";
      return `${reason} at ${assignment.head}; another attempt remains`;
    }
    assignment.state = "stopped";
    assignment.stop = { reason, detail };
    return `${reason} at ${assignment.head}; stopped after ${assignment.failedAttempts} failed attempts`;
  };

  const review = async (
    assignment: Assignment,
    directory: string,
  ): Promise<Change<unknown> | undefined> => {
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
    const evidence = join(combined ? directory : reviewDirectory, "checks.log");
    let checks = assignment.checks;
    // A failed check needs a fix first, so no reviewer starts.
    try {
      if (combined && !existsSync(evidence))
        throw new Error("the tested head has no check log");
      discard(snapshot);
      mkdirSync(reviewDirectory, { recursive: true });
      if (!combined && assignment.check) {
        prepare(snapshot, source, null, pair.head);
        const checked = check(assignment.check, snapshot, store.home, false);
        writeFileSync(evidence, checked.output);
        discard(snapshot);
        if (!checked.passed) {
          stop(
            "checks_failed",
            `The check failed, so no review started. Read ${evidence}. A plain resume runs both again.`,
          );
          return;
        }
        checks = "passed";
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
          checkLog: evidence,
          checkEvidence: assignment.check
            ? `The runner checked this exact head with \`${assignment.check}\`. It passed. Read ${evidence} for the full output.`
            : "No check command was supplied. Run appropriate read-only checks and describe what you verified.",
        },
      });
      const advice =
        failure === null ? readReview(reviewDirectory, pair) : null;
      if (!advice) {
        pauseOrStop(
          "review_pending",
          failure ?? {
            message: "the reviewer returned no valid review of this change",
            until: null,
          },
        );
        return;
      }
      const reviewed = update((current, run) => {
        if (
          current.baseRevision !== pair.base ||
          current.head !== pair.head ||
          !current.reviewPending
        )
          throw new Error("the pair awaiting review changed");
        if (combined && !current.deliver)
          publish(
            store.workspace(id),
            current.target,
            current.branch!,
            pair.head,
          );
        run.review = advice;
        current.review = advice;
        current.reviewPending = false;
        current.checks = checks;
        if (!combined) current.result = advice.summary;
        run.revision = pair.head;
        const event = `reviewed ${pair.base}..${pair.head}`;
        if (current.deliver && !advice.findings.length) {
          current.pushPending = true;
          return event;
        }
        current.state = current.deliver ? "accepted" : "completed";
        if (current.deliver) current.instruction = weigh(advice);
        run.outcome = current.deliver ? "reviewed" : "completed";
        run.endedAt = new Date().toISOString();
        return event;
      });
      // The writer's next run must start in the transaction that asks for it.
      if (assignment.deliver && advice.findings.length) return reviewed;
      const current = store.change(reviewed);
      return current.pushPending ? push(current, directory) : undefined;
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
    if (assignment.pushPending) return push(assignment, directory);
    if (assignment.reviewPending) return await review(assignment, directory);
    const writes = implementsChange(assignment.operation);
    const combined = assignment.operation === "implement_and_review";
    let cwd = assignment.target || directory;
    if (writes) {
      const base = assignment.baseRevision ?? baseOf(store, assignment);
      // Closing the request removed the copy, so a correction starts from the
      // finished commit.
      const start = assignment.head ?? base;
      prepare(
        workspace,
        assignment.target,
        assignment.branch,
        start,
        assignment.target,
        !!assignment.issue,
      );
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
        pauseOrStop(
          "worker_failed",
          failure ?? { message: "the worker returned no result", until: null },
        );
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
    if (assignment.deliver) {
      carry(workspace.git, assignment.target, head);
      const problem = recordProblem(
        assignment,
        message,
        output.record,
        store.home,
      );
      if (problem)
        return update((assignment, run) => {
          assignment.result = output.summary;
          return failed(
            assignment,
            run,
            "no_record",
            `The record of your change ${problem}. Return it complete. The files can stay as they are.`,
            `The record of this change ${problem}. Send the writer a correction.`,
          );
        });
      assignment = record((assignment) => {
        assignment.record = { ...output.record!, title: message };
        return "described";
      });
    }
    // Advice that changed nothing leaves the checked commit as it was.
    const same =
      assignment.review && assignment.checks === "passed" && assignment.head;
    const checked =
      same === head
        ? { passed: true, output: "Unchanged since its last check." }
        : combined
          ? checkCopy(assignment, directory, head)
          : check(assignment.check!, workspace, store.home, false);
    writeFileSync(join(directory, "checks.log"), checked.output);
    if (!checked.passed) {
      return update((assignment, run) => {
        assignment.head = head;
        assignment.result = output.summary;
        return checksFailed(assignment, run, directory, checked.output);
      });
    }
    // One review per assignment: a correction only repeats the check.
    if (combined && !assignment.review) {
      assignment = record((assignment, run) => {
        assignment.head = head;
        assignment.checks = "passed";
        assignment.result = output.summary;
        assignment.reviewPending = true;
        run.revision = head;
        return `checked ${head}; review pending`;
      });
      return await review(assignment, directory);
    }
    if (assignment.deliver) {
      assignment = record((assignment) => {
        assignment.head = head;
        assignment.checks = "passed";
        assignment.result = output.summary;
        assignment.pushPending = true;
        return `checked ${head}; push pending`;
      });
      return push(assignment, directory);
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

function weigh({ summary, findings }: Review): string {
  const points = findings.map(
    ({ requirement, reproduce, expected }) =>
      `- Failed requirement: ${requirement}\n  Reproduce: ${reproduce}\n  Expected: ${expected}`,
  );
  return `A fresh reviewer read your change once. This is advice, and nobody reads the change again: once the check passes, it goes out. Weigh each point yourself. Fix what someone will realistically meet and decline the rest. In \`summary\`, describe the whole change. In \`record.review\`, say in a few plain sentences what the review advised, what you changed for it, and what you declined and why.\n\n${summary}\n\n${points.join("\n")}`;
}

function baseOf(store: Store, assignment: Assignment): string {
  if (assignment.deliver && !assignment.base) {
    try {
      return delivery.fetchTip(assignment.target, assignment.deliver);
    } catch {
      // Start from the last known state. The push catches up.
      const known = `refs/remotes/origin/${assignment.deliver}`;
      return resolveRevision(assignment.target, known);
    }
  }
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
