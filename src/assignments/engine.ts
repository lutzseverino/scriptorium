// The operations behind `scriptorium`. Each validates the caller and the current facts
// in the transaction that applies it.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { dispatch } from "./dispatch.ts";
import {
  closingDue,
  find,
  holdOn,
  needs,
  openQuestion,
  progressing,
  rootOf,
  scope,
  settled,
} from "./schedule.ts";
import {
  implementsChange,
  label,
  type Assignment,
  type Snapshot,
  type Store,
  type Submission,
} from "./store.ts";
import { endRun, runProcesses } from "./worker.ts";
import { branchExists, git, onOrigin, resolveRevision } from "./workspace.ts";

export class Refusal extends Error {}

export function parseId(value: string | undefined): number {
  const match = /^A(\d+)$/.exec(value ?? "");
  if (!match) throw new Refusal(`expected an assignment such as A1`);
  return Number(match[1]);
}

const fields: Record<
  keyof Submission,
  "string" | "strings" | "version" | string[]
> = {
  version: "version",
  key: "string",
  operation: ["run", "implement", "implement_and_review", "review", "outcome"],
  title: "string",
  brief: "string",
  branch: "string",
  base: "string",
  head: "string",
  intent: "string",
  root: "string",
  dependsOn: "strings",
  references: "strings",
  priority: ["high", "normal", "low"],
  group: "string",
  check: "string",
  deliver: "string",
  model: "string",
};

export function parseSubmission(text: string): Submission {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Refusal("the input is not JSON", { cause: error });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Refusal("the input must be one JSON object");
  for (const name of Object.keys(value))
    if (!Object.hasOwn(fields, name))
      throw new Refusal(`unknown field ${name}`);
  for (const [name, kind] of Object.entries(fields)) {
    const field = value[name];
    const required = ["version", "key", "operation", "title", "brief"].includes(
      name,
    );
    if (field === undefined && !required) continue;
    const valid =
      kind === "version"
        ? field === 1
        : kind === "strings"
          ? Array.isArray(field) &&
            field.every((entry) => typeof entry === "string")
          : typeof field === "string" &&
            field.trim() !== "" &&
            (kind === "string" || kind.includes(field));
    if (!valid)
      throw new Refusal(
        `${name} must be ${kind === "version" ? "1" : kind === "strings" ? "a list of strings" : kind === "string" ? "a non-empty string" : kind.join(", ")}`,
      );
  }
  return value;
}

function owned(
  snapshot: Snapshot,
  assignment: Assignment,
  session: string,
): void {
  const root = rootOf(snapshot, assignment);
  if (root.session!.address !== session)
    throw new Refusal(
      `${label(root.id)} belongs to another conversation (session ${root.session!.number}). Take it over only when its requester asks: scriptorium takeover ${label(root.id)} --if-current ${root.session!.number}`,
    );
}

function defaultCheck(repository: string): string | null {
  const path = join(repository, "package.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")).scripts?.test
    ? "npm test"
    : null;
}

function committed(repository: string, revision: string): string {
  try {
    return resolveRevision(repository, revision);
  } catch (error) {
    throw new Refusal(`${revision} does not resolve to a commit`, {
      cause: error,
    });
  }
}

export function submit(
  store: Store,
  session: string,
  input: Submission,
  options: {
    local?: string;
    urgent?: boolean;
    // Where it came from, and what to ask before any work starts.
    issue?: { url: string; question: string | null };
  },
): { assignment: Assignment; existing: boolean } {
  let target = "";
  if (options.local !== undefined)
    try {
      target = realpathSync(
        git(options.local, ["rev-parse", "--show-toplevel"]),
      );
    } catch (error) {
      throw new Refusal(`${options.local} is not a local Git repository`, {
        cause: error,
      });
    }
  const submission = JSON.stringify(input, Object.keys(fields));
  const prior = store
    .read()
    .assignments.find(
      (entry) => entry.target === target && entry.key === input.key,
    );
  const reuse = (prior: Assignment) => {
    if (prior.submission !== submission)
      throw new Refusal(
        `${label(prior.id)} already uses the key ${input.key} with different content`,
      );
    return { assignment: prior, existing: true };
  };
  if (prior) return reuse(prior);

  const writes = implementsChange(input.operation);
  const review = input.operation === "review";
  const check = writes
    ? (input.check ?? (target ? defaultCheck(target) : null))
    : review
      ? (input.check ?? null)
      : null;
  const fromAssignment = writes && /^A\d+$/.test(input.base ?? "");
  if (!review && input.head) throw new Refusal("head applies to review only");
  if (review) {
    if (!target || !input.base || !input.head)
      throw new Refusal(
        "review needs --local <repository> and explicit committed base and head",
      );
    if (input.branch) throw new Refusal("review takes head instead of branch");
  }
  if (writes) {
    if (!target) throw new Refusal("implement needs --local <repository>");
    if (input.deliver) {
      if (input.operation !== "implement_and_review")
        throw new Refusal("deliver needs implement_and_review");
      if (input.branch) throw new Refusal("deliver takes the place of branch");
      git(target, ["check-ref-format", "--branch", input.deliver]);
      if (!onOrigin(target, input.deliver))
        throw new Refusal(
          `origin has no branch ${input.deliver} here; fetch it first`,
        );
    } else if (!input.branch)
      throw new Refusal("implement needs a branch, or deliver");
    if (!check)
      throw new Refusal("no check command: pass check, or define npm test");
    if (input.branch)
      git(target, ["check-ref-format", "--branch", input.branch]);
    // Work to deliver starts from origin, so the checkout doesn't matter.
    const checkout = !input.deliver || !!input.base;
    if (checkout && git(target, ["status", "--porcelain"]) !== "")
      throw new Refusal(
        "the checkout has uncommitted changes, which the worker would not see; commit or remove them first",
      );
    if (input.branch && branchExists(target, input.branch))
      throw new Refusal(`the branch ${input.branch} already exists`);
  } else if (
    input.deliver ||
    (!review && (input.branch || input.base || input.check))
  )
    throw new Refusal(
      "branch, base, check and deliver apply to implementation or review",
    );

  const base =
    !writes && !review
      ? null
      : fromAssignment
        ? input.base!
        : input.deliver && !input.base
          ? null
          : committed(target, input.base ?? "HEAD");
  const head = review ? committed(target, input.head!) : null;
  const result = store.change((snapshot, write) => {
    const raced = snapshot.assignments.find(
      (entry) => entry.target === target && entry.key === input.key,
    );
    if (raced) return reuse(raced);
    const claim = snapshot.assignments.find(
      (entry) =>
        writes &&
        entry.target === target &&
        entry.branch === input.branch &&
        entry.state !== "cancelled",
    );
    if (claim)
      throw new Refusal(
        `${label(claim.id)} already owns the branch ${input.branch}`,
      );
    const root =
      input.root === undefined ? null : find(snapshot, parseId(input.root));
    if (root) {
      if (root.root !== null)
        throw new Refusal(`${label(root.id)} is not a root`);
      if (root.closed || root.state === "cancelled")
        throw new Refusal(`${label(root.id)} is closed`);
      owned(snapshot, root, session);
    }
    const dependsOn = new Set((input.dependsOn ?? []).map(parseId));
    if (fromAssignment) {
      const source = find(snapshot, parseId(input.base));
      if (source.target !== target || !implementsChange(source.operation))
        throw new Refusal(
          `${label(source.id)} supplies no revision in this repository`,
        );
      dependsOn.add(source.id);
    }
    for (const id of dependsOn) {
      if (root && needs(snapshot, find(snapshot, id), root))
        throw new Refusal(
          `${label(id)} already needs ${label(root.id)}, so work under it cannot depend on ${label(id)}`,
        );
      find(snapshot, id);
    }
    const now = new Date().toISOString();
    const question = options.issue?.question;
    const assignment = write.insert({
      submission,
      target,
      key: input.key,
      operation: input.operation,
      title: input.title,
      brief: input.brief,
      branch: input.branch ?? null,
      deliver: input.deliver,
      issue: options.issue?.url,
      // Its session belongs to this model's provider, whatever changes later.
      model: input.model ?? store.settings().model,
      base,
      check,
      references: input.references ?? [],
      root: root?.id ?? null,
      dependsOn: [...dependsOn],
      priority: input.priority ?? "normal",
      group: input.group ?? null,
      createdAt: now,
      urgentSince: options.urgent ? now : null,
      hold: null,
      state: question ? "needs_input" : "accepted",
      stop: null,
      instruction: null,
      workerSession: null,
      runs: [],
      failedAttempts: 0,
      baseRevision: review ? base : null,
      head,
      intent: input.intent,
      reviewPending: review,
      checks: null,
      result: null,
      questions: [],
      session: root ? null : { number: 1, address: session },
      notes: [],
      replies: [],
      closed: false,
    });
    if (question) {
      assignment.questions.push({
        id: `${label(assignment.id)}.Q1`,
        kind: "worker",
        run: null,
        recipient: "owner",
        text: question,
        options: [],
        recommendation: null,
        answer: null,
      });
      write.save(assignment);
    }
    write.event(assignment.id, session, "accepted");
    return { assignment, existing: false };
  });
  dispatch(store);
  return result;
}

// Changes one owned assignment, then starts whatever became eligible.
function change(
  store: Store,
  session: string,
  id: number,
  event: string,
  apply: (assignment: Assignment, snapshot: Snapshot) => void,
): void {
  store.change((snapshot, write) => {
    const assignment = find(snapshot, id);
    owned(snapshot, assignment, session);
    apply(assignment, snapshot);
    write.save(assignment);
    write.event(id, session, event);
  });
  dispatch(store);
}

export function ask(
  store: Store,
  session: string,
  id: number,
  text: string,
): void {
  change(store, session, id, "asked the requester", (assignment) => {
    root(assignment);
    if (openQuestion(assignment))
      throw new Refusal(`${label(id)} already has an open question`);
    if (assignment.operation !== "outcome" || assignment.state !== "accepted")
      throw new Refusal("ask needs an open outcome");
    assignment.questions.push({
      id: `${label(id)}.Q${assignment.questions.length + 1}`,
      kind: "outcome",
      run: null,
      recipient: "owner",
      text,
      options: [],
      recommendation: null,
      answer: null,
    });
    assignment.state = "needs_input";
  });
}

export function handled(
  store: Store,
  session: string,
  id: number,
  expected: number,
): void {
  change(
    store,
    session,
    id,
    `handled run ${expected}`,
    (assignment, snapshot) => {
      const run = assignment.runs.at(-1);
      if (
        assignment.root === null ||
        assignment.state !== "completed" ||
        !run ||
        rootOf(snapshot, assignment).closed
      )
        throw new Refusal(
          "handled needs a completed contribution to an open root",
        );
      if (run.number !== expected)
        throw new Refusal(
          `${label(id)} is at run ${run.number}. Check the current result first`,
        );
      run.handled = true;
      assignment.reported = true;
    },
  );
}

export function answer(
  store: Store,
  session: string,
  question: string,
  text: string,
): number {
  const match = /^(A\d+)\.Q\d+$/.exec(question);
  if (!match) throw new Refusal("expected a question such as A1.Q1");
  const id = parseId(match[1]);
  change(store, session, id, `answered ${question}`, (assignment) => {
    const open = openQuestion(assignment);
    if (open?.id !== question) {
      const known = assignment.questions.find((entry) => entry.id === question);
      throw new Refusal(
        known?.answer
          ? `${question} was already answered`
          : `${question} is not an open question`,
      );
    }
    open.answer = text;
    assignment.state = "accepted";
    if (open.kind === "outcome") return;
    rememberIntent(
      assignment,
      `Question: ${open.text}\nRequester answer: ${text}`,
    );
    assignment.instruction = `Your question was: ${open.text}\n\nThe answer: ${text}\n\nContinue and finish the assignment.`;
  });
  return id;
}

function rememberIntent(assignment: Assignment, text: string): void {
  assignment.intent = [assignment.intent, text].filter(Boolean).join("\n\n");
}

export async function resume(
  store: Store,
  session: string,
  id: number,
  text: string | null,
): Promise<void> {
  const current = find(store.read(), id);
  const run = current.runs.at(-1);
  if (text !== null) {
    change(store, session, id, "sent a correction", (assignment, snapshot) => {
      if (assignment.operation === "outcome")
        throw new Refusal(
          "nothing runs for an outcome; submit work under it instead",
        );
      if (assignment.state === "needs_input")
        throw new Refusal(
          `answer ${openQuestion(assignment)!.id} instead: scriptorium answer`,
        );
      if (!["completed", "stopped"].includes(assignment.state))
        throw new Refusal(
          `${label(id)} is ${assignment.state}; a correction needs it stopped or completed`,
        );
      const root = rootOf(snapshot, assignment);
      if (root.id !== id && root.closed)
        throw new Refusal(
          `${label(root.id)} already closed; submit this as a new request`,
        );
      // What a failed run was told may never have reached its worker.
      const missed =
        assignment.state === "stopped"
          ? (assignment.instruction ?? assignment.runs.at(-1)!.instruction)
          : null;
      // What was already pushed is what a correction changes.
      if (assignment.deliver && assignment.state === "completed")
        assignment.baseRevision = assignment.head;
      assignment.state = "accepted";
      assignment.stop = null;
      assignment.instruction = `${missed ? `${missed}\n\n` : ""}A correction from the requester, which overrides the brief where they differ:\n\n${text}`;
      rememberIntent(
        assignment,
        `Requester correction (overrides earlier instructions where they differ): ${text}`,
      );
      assignment.pushPending = false;
      assignment.corrected = !!assignment.review;
      assignment.reviewPending = assignment.operation === "review";
      if (assignment.reviewPending) assignment.review = null;
      // A corrected root owes a new closing reply.
      assignment.closed = false;
    });
    return;
  }
  const interrupted =
    current.state === "running" && runProcesses(run!.token).length === 0;
  if (current.state !== "stopped" && !interrupted) {
    if (current.pause)
      change(store, session, id, "asked to continue now", (assignment) => {
        assignment.pause = null;
      });
    else dispatch(store);
    return;
  }
  owned(store.read(), current, session);
  // The former runner may have died and left its worker writing.
  await endRun(run!.token);
  store.change((snapshot, write) => {
    const assignment = find(snapshot, id);
    owned(snapshot, assignment, session);
    if (
      assignment.state !== current.state ||
      assignment.runs.at(-1)!.token !== run!.token
    )
      throw new Refusal(`${label(id)} changed meanwhile; check it again`);
    const hold = holdOn(snapshot, assignment);
    if (hold)
      throw new Refusal(
        `${label(id)} is held by ${hold.target}: ${hold.detail}`,
      );
    // It waits for a worker slot like any other start.
    assignment.state = "accepted";
    assignment.recovering = true;
    write.save(assignment);
    write.event(id, session, "recovery requested");
  });
  dispatch(store);
}

export function hold(
  store: Store,
  session: string,
  target: string,
  reason: string | null,
): void {
  if (/^A\d+$/.test(target))
    change(
      store,
      session,
      parseId(target),
      reason === null ? "hold released" : `held: ${reason}`,
      (assignment) => {
        assignment.hold = reason;
      },
    );
  else {
    store.change((snapshot, write) => {
      if (
        reason !== null &&
        !snapshot.assignments.some((entry) => entry.group === target)
      )
        throw new Refusal(`no assignment is in the group ${target}`);
      write.hold(target, reason);
      write.event(
        null,
        session,
        reason === null ? `released ${target}` : `held ${target}: ${reason}`,
      );
    });
    dispatch(store);
  }
}

export function urgent(
  store: Store,
  session: string,
  id: number,
  wanted: boolean,
): void {
  change(
    store,
    session,
    id,
    wanted ? "made urgent" : "urgency withdrawn",
    (assignment) => {
      assignment.urgentSince = wanted
        ? (assignment.urgentSince ?? new Date().toISOString())
        : null;
    },
  );
}

export async function cancel(
  store: Store,
  session: string,
  id: number,
  reason: string,
): Promise<void> {
  const tokens = store.change((snapshot, write) => {
    const target = find(snapshot, id);
    owned(snapshot, target, session);
    if (settled(target))
      throw new Refusal(`${label(id)} is already ${target.state}`);
    return scope(snapshot, target).flatMap((assignment) => {
      if (settled(assignment)) return [];
      const run = assignment.runs.at(-1);
      const running = assignment.state === "running";
      assignment.state = "cancelled";
      assignment.stop = { reason: "cancelled", detail: reason };
      if (running) {
        run!.outcome = "cancelled";
        run!.endedAt = new Date().toISOString();
      }
      write.save(assignment);
      write.event(assignment.id, session, `cancelled: ${reason}`);
      return running ? [run!.token] : [];
    });
  });
  for (const token of tokens) await endRun(token);
  dispatch(store);
}

const root = (assignment: Assignment) => {
  if (assignment.root !== null)
    throw new Refusal(
      `${label(assignment.id)} is not a root; use ${label(assignment.root)}`,
    );
};

export function expect(
  store: Store,
  session: string,
  id: number,
  outside?: Assignment["outside"],
): void {
  change(
    store,
    session,
    id,
    outside ? "waiting outside" : "outside wait ended",
    (assignment) => {
      root(assignment);
      if (outside) {
        if (assignment.closed || assignment.state === "cancelled")
          throw new Refusal("expect needs an open root");
        if (!Number.isFinite(Date.parse(outside.until)))
          throw new Refusal("--until needs a date and time");
        if (outside.file !== undefined && !isAbsolute(outside.file))
          throw new Refusal("--file needs an absolute path");
      }
      assignment.outside = outside;
    },
  );
}

export function outsideState(assignment: Assignment) {
  const wait = assignment.outside;
  if (!wait || assignment.closed || assignment.state === "cancelled")
    return null;
  if (wait.file && existsSync(wait.file)) return "met";
  return Date.now() >= Date.parse(wait.until) ? "due" : "waiting";
}

// Worker events are evidence of activity, not proof of useful progress.
// Quiet work needs inspection. Only a missing process permits recovery.
export function stall(store: Store, assignment: Assignment) {
  if (assignment.state !== "running") return null;
  const run = assignment.runs.at(-1)!;
  const directory = store.runDirectory(assignment.id, run.number);
  const last = Math.max(
    Date.parse(run.startedAt),
    ...[directory, join(directory, "reviews", run.token)].flatMap((path) =>
      ["events.jsonl", "output.json", "checks.log"].map(
        (file) =>
          statSync(join(path, file), { throwIfNoEntry: false })?.mtimeMs ?? 0,
      ),
    ),
  );
  const limit = store.settings().idleSeconds ?? 900;
  return Date.now() - last >= limit * 1000
    ? { last: new Date(last).toISOString(), limit }
    : null;
}

export function moving(
  store: Store,
  snapshot: Snapshot,
  assignment: Assignment,
): boolean {
  const blocked = (entry: Assignment) =>
    (interrupted(entry) && !store.watched()) || !!stall(store, entry);
  if (!progressing(snapshot, assignment, blocked)) return false;
  if (assignment.state !== "accepted" || assignment.operation === "outcome")
    return true;
  if (store.watched()) return true;
  // A queued job cannot start by itself if no healthy runner can dispatch it.
  if (assignment.pause) return false;
  return snapshot.assignments.some(
    (entry) => entry.state === "running" && !blocked(entry),
  );
}

export function note(
  store: Store,
  session: string,
  id: number,
  text: string,
): void {
  change(store, session, id, "noted", (assignment) => {
    root(assignment);
    assignment.notes.push({
      id: `${label(id)}.N${assignment.notes.length + 1}`,
      text,
      delivered: false,
    });
  });
}

export function reply(
  store: Store,
  session: string,
  id: number,
  text: string,
  closing: boolean,
): void {
  change(
    store,
    session,
    id,
    closing ? "closing reply recorded" : "reply recorded",
    (assignment, snapshot) => {
      root(assignment);
      if (closing) {
        if (assignment.closed)
          throw new Refusal(`${label(id)} already has its closing reply`);
        if (outsideState(assignment))
          throw new Refusal("clear the outside wait before closing");
        if (!closingDue(snapshot, assignment))
          throw new Refusal(
            `${label(id)} still has unsettled work: ${scope(
              snapshot,
              assignment,
            )
              .filter(
                (entry) =>
                  !settled(entry) &&
                  !(
                    entry.id === id &&
                    entry.operation === "outcome" &&
                    entry.state === "accepted"
                  ),
              )
              .map((entry) => `${label(entry.id)} ${entry.state}`)
              .join(", ")}`,
          );
        if (assignment.state === "accepted") assignment.state = "completed";
        assignment.closed = true;
        // Serialize cleanup with corrections that can reopen this root.
        for (const entry of scope(snapshot, assignment))
          if (settled(entry)) store.clear(entry.id);
      }
      assignment.replies.push({
        id: `${label(id)}.R${assignment.replies.length + 1}`,
        closing,
        text,
        notes: assignment.notes
          .filter((entry) => !entry.delivered)
          .map((entry) => entry.id),
        session: assignment.session!.number,
        recordedAt: new Date().toISOString(),
        deliveredAt: null,
      });
    },
  );
}

// Confirms every recorded reply of the caller's roots, or of one root.
export function delivered(
  store: Store,
  session: string,
  id: number | null,
): string[] {
  return store.change((snapshot, write) =>
    snapshot.assignments.flatMap((assignment) => {
      if (id !== null && assignment.id !== id) return [];
      if (id !== null) owned(snapshot, assignment, session);
      if (assignment.session?.address !== session) return [];
      const waiting = assignment.replies.filter(
        (entry) => entry.deliveredAt === null,
      );
      if (waiting.length === 0) return [];
      for (const entry of waiting) {
        entry.deliveredAt = new Date().toISOString();
        for (const note of assignment.notes)
          if (entry.notes.includes(note.id)) note.delivered = true;
      }
      write.save(assignment);
      write.event(assignment.id, session, "reply delivered");
      return waiting.map((entry) => entry.id);
    }),
  );
}

export function takeover(
  store: Store,
  session: string,
  id: number,
  expected: number,
): void {
  store.change((snapshot, write) => {
    const assignment = find(snapshot, id);
    root(assignment);
    if (assignment.session!.number !== expected)
      throw new Refusal(
        `${label(id)} is at session ${assignment.session!.number}, not ${expected}; read its current state first`,
      );
    if (assignment.session!.address === session)
      throw new Refusal(`this conversation already owns ${label(id)}`);
    assignment.session = { number: expected + 1, address: session };
    write.save(assignment);
    write.event(id, session, `taken over from session ${expected}`);
  });
}

// Runs that hold a slot but have no process left. A run that only just
// started may not have its process yet.
export const interrupted = (assignment: Assignment) => {
  const run = assignment.runs.at(-1);
  return (
    assignment.state === "running" &&
    Date.now() - Date.parse(run!.startedAt) > 5000 &&
    runProcesses(run!.token).length === 0
  );
};

const maxRecoveries = 3;

// Continues every run whose process is gone, after a restart or a kill.
export async function recover(store: Store): Promise<void> {
  for (const { id, runs } of store.read().assignments.filter(interrupted)) {
    const { token } = runs.at(-1)!;
    await endRun(token);
    store.change((snapshot, write) => {
      const assignment = find(snapshot, id);
      const run = assignment.runs.at(-1)!;
      if (assignment.state !== "running" || run.token !== token) return;
      run.recoveries = (run.recoveries ?? 0) + 1;
      const again = run.recoveries <= maxRecoveries;
      assignment.state = again ? "accepted" : "stopped";
      assignment.recovering = again;
      if (!again)
        assignment.stop = {
          reason: "interrupted",
          detail: `Its processes disappeared ${run.recoveries} times.`,
        };
      write.save(assignment);
      write.event(id, null, "lost its process");
    });
  }
}

// Marks results as returned and counts them, leaving out any that a concurrent
// wait claimed first or that a correction reopened.
function claimed(store: Store, results: Assignment[]): number {
  return store.change((current, write) => {
    const fresh = results
      .map(({ id, runs }) => ({ entry: find(current, id), runs }))
      .filter(
        ({ entry, runs }) =>
          settled(entry) &&
          !entry.reported &&
          entry.runs.length === runs.length,
      );
    for (const { entry } of fresh) write.save({ ...entry, reported: true });
    return fresh.length;
  });
}

// Blocks until the assignment, or work under a root, needs somebody or has a
// result that no earlier wait returned to the accountable conversation.
export async function wait(
  store: Store,
  id: number,
  session: string | null,
): Promise<void> {
  for (;;) {
    const snapshot = store.read();
    const target = find(snapshot, id);
    const work = scope(snapshot, target).filter(
      (entry) => entry.operation !== "outcome",
    );
    const active = work.filter((entry) => moving(store, snapshot, entry));
    const stopped = work.some(
      (entry) => !settled(entry) && !active.includes(entry),
    );
    const results = work.filter((entry) => settled(entry) && !entry.reported);
    // Another conversation's wait observes without consuming anything.
    const consumes = rootOf(snapshot, target).session!.address === session;
    const news =
      results.length > 0 && (!consumes || claimed(store, results) > 0);
    const outside = outsideState(target);
    if (
      openQuestion(target) ||
      stopped ||
      (outside && outside !== "waiting") ||
      (active.length === 0 && outside !== "waiting") ||
      news
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
