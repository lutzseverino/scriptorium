// One view for people, agents and wakes: the text is written from the same
// facts the JSON carries.
import { interrupted } from "./engine.ts";
import {
  blockers,
  closingDue,
  effective,
  eligible,
  find,
  openQuestion,
  rootOf,
  scope,
  settled,
} from "./schedule.ts";
import { label, type Assignment, type Snapshot, type Store } from "./store.ts";

type Next = { reason: string; instruction: string };

// What must happen next, and by whom, or null when it moves by itself.
function next(snapshot: Snapshot, assignment: Assignment): Next | null {
  const id = label(assignment.id);
  const question = openQuestion(assignment);
  if (question)
    return {
      reason:
        question.kind === "attempt_limit" ? "attempt_limit" : "needs_input",
      instruction:
        question.recipient === "owner"
          ? `Read the failed attempts, then ask the owner with a recommendation. With their answer: scriptorium answer ${question.id} --text "…" allows one more attempt; or scriptorium cancel ${id}.`
          : `Answer within your authority or ask the requester: scriptorium answer ${question.id} --text "…"`,
    };
  if (assignment.state === "stopped")
    return {
      reason: assignment.stop!.reason,
      instruction: `${assignment.stop!.detail}\nFix the cause, then scriptorium resume ${id}. To change direction, add --text "…".`,
    };
  if (interrupted(assignment))
    return {
      reason: "interrupted",
      instruction: `Its worker is gone. scriptorium resume ${id} keeps what it finished and continues.`,
    };
  const blocked = blockers(snapshot, assignment);
  if (assignment.state === "accepted") {
    const held = blocked.find((blocker) => blocker.kind === "held");
    if (held)
      return {
        reason: "held",
        instruction: `${held.detail}. When that no longer applies: scriptorium release ${held.target}`,
      };
    const lost = blocked.find(
      (blocker) => blocker.kind === "failed_dependency",
    );
    if (lost)
      return {
        reason: "dependency_cancelled",
        instruction: `${lost.target} was cancelled. Cancel this and submit it again without it.`,
      };
  }
  if (closingDue(snapshot, assignment)) {
    if (
      assignment.operation === "outcome" &&
      scope(snapshot, assignment).length === 1
    )
      return {
        reason: "no_work",
        instruction: `Submit work with "root": "${id}".`,
      };
    return {
      reason: "closing_reply_due",
      instruction: `${assignment.operation === "outcome" ? "Submit any work still missing. When the request is met, check" : "Check"} the result against the request, then scriptorium reply ${id} --closing --text "…"`,
    };
  }
  if (assignment.replies.some((entry) => entry.deliveredAt === null))
    return {
      reason: "reply_unconfirmed",
      instruction: `Check whether the recorded message reached the requester. If so: scriptorium delivered ${id}. Otherwise send it once, then confirm.`,
    };
  return null;
}

export function describe(
  store: Store,
  snapshot: Snapshot,
  assignment: Assignment,
  session: string | null,
) {
  const root = rootOf(snapshot, assignment);
  const run = assignment.runs.at(-1);
  const rank = effective(snapshot, assignment);
  return {
    assignment: label(assignment.id),
    title: assignment.title,
    operation: assignment.operation,
    state: interrupted(assignment) ? "interrupted" : assignment.state,
    root: label(root.id),
    session: root.session!.number,
    yours: root.session!.address === session,
    target: assignment.target || null,
    branch: assignment.branch,
    base: assignment.baseRevision ?? assignment.base,
    head: assignment.head,
    checks: assignment.checks,
    // Reviews do not exist yet, so none is ever implied.
    review: null,
    group: assignment.group,
    priority: rank.priority,
    urgent: rank.urgentSince !== null,
    blockedBy: settled(assignment) ? [] : blockers(snapshot, assignment),
    since: run?.endedAt ?? run?.startedAt ?? assignment.createdAt,
    failedAttempts: assignment.failedAttempts,
    question: openQuestion(assignment),
    pendingNotes: assignment.notes.filter((entry) => !entry.delivered),
    closingReply:
      assignment.root !== null
        ? null
        : !assignment.closed
          ? "due"
          : assignment.replies.findLast((entry) => entry.closing)?.deliveredAt
            ? "delivered"
            : "unconfirmed",
    next: next(snapshot, assignment),
  };
}
export type Described = ReturnType<typeof describe>;

// Finished requests older than the newest few leave the overview.
const recent = 5;

export function status(store: Store, session: string | null) {
  const snapshot = store.read();
  const all = snapshot.assignments.map((entry) =>
    describe(store, snapshot, entry, session),
  );
  const order = eligible(snapshot).map((entry) => label(entry.id));
  const isDone = (entry: Described) =>
    ["completed", "cancelled"].includes(entry.state) && !entry.next;
  return {
    version: 1,
    mode: "on_demand",
    workers: {
      running: all.filter((entry) => entry.state === "running").length,
      limit: store.settings().workers,
    },
    holds: snapshot.holds,
    needsAttention: all.filter((entry) => entry.next !== null),
    running: all.filter((entry) => entry.state === "running" && !entry.next),
    ready: order.map((id) => all.find((entry) => entry.assignment === id)!),
    waiting: all.filter(
      (entry) =>
        entry.state === "accepted" &&
        !entry.next &&
        !order.includes(entry.assignment),
    ),
    done: all.filter(isDone).slice(-recent),
  };
}

export function show(store: Store, id: number, session: string | null) {
  const snapshot = store.read();
  const assignment = find(snapshot, id);
  const last = assignment.runs.at(-1);
  return {
    version: 1,
    ...describe(store, snapshot, assignment, session),
    brief: assignment.brief,
    references: assignment.references,
    check: assignment.check,
    result: assignment.result,
    attempts: assignment.runs.map(
      ({ number, startedAt, endedAt, instruction, outcome, revision }) => ({
        number,
        startedAt,
        endedAt,
        instruction,
        outcome,
        revision,
      }),
    ),
    questions: assignment.questions,
    notes: assignment.notes,
    replies: assignment.replies,
    logs: last ? store.runDirectory(id, last.number) : null,
    work: scope(snapshot, assignment)
      .filter((entry) => entry.id !== id)
      .map((entry) => describe(store, snapshot, entry, session)),
  };
}

export function elapsed(since: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

function line(entry: Described): string {
  const parts = [
    `${entry.assignment.padEnd(4)} ${entry.title}`,
    entry.root === entry.assignment ? null : `for ${entry.root}`,
    entry.state.replace("_", " "),
    entry.branch && entry.head
      ? `${entry.branch} @ ${entry.head.slice(0, 7)}, checks ${entry.checks}`
      : null,
    entry.urgent ? "urgent" : null,
    entry.blockedBy.length
      ? `waits for ${entry.blockedBy.map(({ target }) => target).join(", ")}`
      : null,
    entry.yours ? null : "another conversation",
    elapsed(entry.since),
  ];
  return `  ${parts.filter((part) => part !== null).join(" · ")}`;
}

function detail(entry: Described): string[] {
  const { question } = entry;
  const lines = question
    ? [
        `Question ${question.id}: ${question.text}`,
        ...question.options.map((option) => `- ${option}`),
        ...(question.recommendation
          ? [`Worker recommends: ${question.recommendation}`]
          : []),
      ]
    : [];
  return [
    ...lines,
    ...(entry.next ? entry.next.instruction.split("\n") : []),
  ].map((text) => `         ${text}`);
}

export function statusText(view: ReturnType<typeof status>): string {
  const section = (title: string, entries: Described[], details = false) =>
    entries.length
      ? [
          title,
          ...entries.flatMap((entry) => [
            line(entry),
            ...(details ? detail(entry) : []),
          ]),
        ]
      : [];
  const lines = [
    `On demand · ${view.workers.running} of ${view.workers.limit} workers busy · nothing watches after a host restart`,
    ...view.holds.map((hold) => `Hold on ${hold.group}: ${hold.reason}`),
    ...section("Needs attention", view.needsAttention, true),
    ...section("Running", view.running),
    ...section("Next", view.ready),
    ...section("Waiting", view.waiting),
    ...section("Recently closed", view.done),
  ];
  return lines.length === 1 ? `${lines[0]}\nNo work.` : lines.join("\n");
}

export function showText(view: ReturnType<typeof show>): string {
  const block = (title: string, lines: string[]) =>
    lines.length ? ["", title, ...lines.map((text) => `  ${text}`)] : [];
  return [
    line(view).trim(),
    ...detail(view),
    ...(view.target ? [`Repository  ${view.target}`] : []),
    ...(view.branch && view.head
      ? [`Compare     git diff ${view.base}..${view.head}`]
      : []),
    ...(view.root === view.assignment
      ? [`Session     ${view.session} · closing reply ${view.closingReply}`]
      : []),
    ...(view.logs ? [`Logs        ${view.logs}`] : []),
    ...block("Brief", view.brief.split("\n")),
    ...block("Result", view.result?.split("\n") ?? []),
    ...block(
      "Attempts",
      view.attempts.map(
        (run) =>
          `${run.number}  ${run.outcome ?? "running"}${run.revision ? ` at ${run.revision.slice(0, 7)}` : ""}`,
      ),
    ),
    ...block(
      "Answered",
      view.questions
        .filter((entry) => entry.answer !== null)
        .map((entry) => `${entry.id}  ${entry.text} → ${entry.answer}`),
    ),
    ...block(
      "Tell the requester",
      view.pendingNotes.map((entry) => entry.text),
    ),
    ...block(
      "Work",
      view.work.flatMap((entry) => [line(entry).trim()]),
    ),
  ].join("\n");
}
