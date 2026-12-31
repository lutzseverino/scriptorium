// One view for people, agents and wakes: the text is written from the same
// facts the JSON carries.
import { interrupted, stall, moving, outsideState } from "./engine.ts";
import {
  blockers,
  canWake,
  closingDue,
  effective,
  eligible,
  find,
  openQuestion,
  paused,
  rootOf,
  scope,
  settled,
} from "./schedule.ts";
import { label, type Assignment, type Snapshot, type Store } from "./store.ts";

type Next = { reason: string; instruction: string };

// What must happen next, and by whom, or null when it moves by itself.
function next(
  store: Store,
  snapshot: Snapshot,
  assignment: Assignment,
): Next | null {
  const id = label(assignment.id);
  const question = openQuestion(assignment);
  if (question?.kind === "outcome")
    return {
      reason: "needs_input",
      instruction: `Wait for the requester’s answer, then scriptorium answer ${question.id} --text "…".`,
    };
  if (question)
    return {
      reason: "needs_input",
      instruction: `Answer within your authority or ask the requester: scriptorium answer ${question.id} --text "…"`,
    };
  if (assignment.state === "stopped")
    return {
      reason: assignment.stop!.reason,
      instruction: `${assignment.stop!.detail}\nFix the cause, then scriptorium resume ${id}. To change direction, add --text "…".`,
    };
  if (interrupted(assignment) && !store.watched())
    return {
      reason: "interrupted",
      instruction: `Its worker is gone. scriptorium resume ${id} keeps what it finished and continues.`,
    };
  const blocked = blockers(snapshot, assignment);
  const idle = stall(store, assignment);
  if (idle)
    return {
      reason: "stalled",
      instruction: `No worker activity since ${idle.last} (limit ${idle.limit}s). Inspect the live run before intervening.`,
    };
  const outside = outsideState(assignment);
  if (outside && outside !== "waiting")
    return {
      reason: "outside_" + outside,
      instruction: `${assignment.outside!.text}. Check the event and update the wait or run scriptorium expect ${id} --clear.`,
    };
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
    if (assignment.stop?.reason === "low_disk")
      return {
        reason: assignment.stop.reason,
        instruction: assignment.stop.detail,
      };
  }
  if (paused(assignment) && !store.watched())
    return {
      reason: assignment.pause!.reason,
      instruction: `${assignment.pause!.detail}\nNothing continues it by itself here. After ${assignment.pause!.until}, run scriptorium resume ${id}.`,
    };
  if (
    assignment.state === "accepted" &&
    assignment.operation !== "outcome" &&
    !moving(store, snapshot, assignment)
  )
    return {
      reason: "blocked",
      instruction: `Check the prerequisites and worker capacity for ${id}. If dispatch was interrupted, run scriptorium resume ${id}.`,
    };
  const run = assignment.runs.at(-1);
  const weigh =
    run?.review && !assignment.deliver
      ? "Weigh the review and fix what matters, then repeat only the check. "
      : "";
  if (
    assignment.root !== null &&
    assignment.state === "completed" &&
    run &&
    !run.handled &&
    !rootOf(snapshot, assignment).closed
  )
    return {
      reason: "result_due",
      instruction: `${weigh}Check the result, then scriptorium handled ${id} --if-current ${run.number} or send a correction with scriptorium resume ${id} --text "…".`,
    };
  if (!outside && closingDue(snapshot, assignment)) {
    if (
      assignment.operation === "outcome" &&
      scope(snapshot, assignment).length === 1
    )
      return {
        reason: "no_work",
        instruction: `Continue the request, name an outside wait with scriptorium expect, or close when satisfied.`,
      };
    return {
      reason: "closing_reply_due",
      instruction: `${weigh}${assignment.operation === "outcome" ? "Submit any work still missing, or name an outside wait with scriptorium expect. When the request is met, check" : "Check"} the result against the request, then scriptorium reply ${id} --closing --text "…"`,
    };
  }
  if (assignment.replies.some((entry) => entry.deliveredAt === null))
    return {
      reason: "reply_unconfirmed",
      instruction: `Check whether the recorded message reached the requester. If so: scriptorium delivered ${id}. Resend only if known missing. If uncertain, ask for confirmation.`,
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
    deliver: assignment.deliver ?? null,
    pushPending:
      assignment.state !== "cancelled" && (assignment.pushPending ?? false),
    pull: assignment.pull ?? null,
    issue: assignment.issue ?? null,
    model: assignment.model ?? store.settings().model,
    base: assignment.baseRevision ?? assignment.base,
    head: assignment.head,
    checks: assignment.checks,
    review: assignment.review ?? null,
    reviewPending:
      assignment.state !== "cancelled" && (assignment.reviewPending ?? false),
    group: assignment.group,
    priority: rank.priority,
    urgent: rank.urgentSince !== null,
    blockedBy: settled(assignment) ? [] : blockers(snapshot, assignment),
    since: run?.endedAt ?? run?.startedAt ?? assignment.createdAt,
    failedAttempts: assignment.failedAttempts,
    question: openQuestion(assignment),
    pause: paused(assignment) ? assignment.pause! : null,
    unconfirmed: assignment.replies
      .filter((entry) => !entry.deliveredAt)
      .map((entry) => entry.id),
    pendingNotes: assignment.notes.filter((entry) => !entry.delivered),
    closingReply:
      assignment.root !== null
        ? null
        : !assignment.closed
          ? "due"
          : assignment.replies.findLast((entry) => entry.closing)?.deliveredAt
            ? "delivered"
            : "unconfirmed",
    outside: outsideState(assignment) && assignment.outside,
    next: next(store, snapshot, assignment),
  };
}
export type Described = ReturnType<typeof describe>;

// Finished requests older than the newest few leave the overview.
const recent = 5;

export function status(store: Store, session: string | null, ticking: boolean) {
  const snapshot = store.read();
  const all = snapshot.assignments.map((entry) =>
    describe(store, snapshot, entry, session),
  );
  const order = eligible(snapshot).map((entry) => label(entry.id));
  const isDone = (entry: Described) =>
    ["completed", "cancelled"].includes(entry.state) &&
    !entry.next &&
    !entry.outside;
  return {
    version: 1,
    mode: ticking && canWake(session) ? "watched" : "on_demand",
    workers: {
      running: all.filter((entry) => entry.state === "running").length,
      limit: store.settings().workers,
    },
    holds: snapshot.holds,
    needsAttention: all.filter((entry) => entry.next !== null),
    running: all.filter((entry) => entry.state === "running" && !entry.next),
    ready: order
      .map((id) => all.find((entry) => entry.assignment === id)!)
      .filter((entry) => !entry.next),
    waiting: all.filter(
      (entry) =>
        (entry.state === "accepted" ||
          (entry.state === "completed" && !!entry.outside)) &&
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
    intent: assignment.intent ?? null,
    check: assignment.check,
    result: assignment.result,
    attempts: assignment.runs.map(
      ({
        number,
        startedAt,
        endedAt,
        instruction,
        outcome,
        revision,
        handled,
        review,
      }) => ({
        handled,
        number,
        startedAt,
        endedAt,
        instruction,
        outcome,
        revision,
        review,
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
    (entry.branch || entry.deliver) && entry.head
      ? `${entry.branch ?? entry.deliver} @ ${entry.head.slice(0, 7)}, checks ${entry.checks}`
      : null,
    entry.pushPending ? "not pushed yet" : null,
    entry.pause
      ? `${entry.pause.detail} Tries again at ${entry.pause.until}`
      : null,
    entry.reviewPending
      ? "review pending"
      : entry.review
        ? `reviewed @ ${entry.review.head.slice(0, 7)}, findings ${entry.review.findings.length}`
        : null,
    entry.outside
      ? `outside: ${entry.outside.text}, check by ${entry.outside.until}`
      : null,
    entry.unconfirmed.length
      ? `unconfirmed: ${entry.unconfirmed.join(", ")}`
      : null,
    entry.urgent ? "urgent" : null,
    entry.blockedBy.length
      ? `waits for ${entry.blockedBy.map(({ target }) => target).join(", ")}`
      : null,
    entry.issue ?? (entry.yours ? null : "another conversation"),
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

export function statusText(
  view: ReturnType<typeof status>,
  ticking: boolean,
): string {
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
  const watched = view.mode === "watched";
  const hint = !ticking
    ? " · nothing watches after a host restart"
    : watched
      ? ""
      : " · ticks won't wake this conversation. Use scriptorium wait.";
  const lines = [
    `${watched ? "Watched" : "On demand"} · ${view.workers.running} of ${view.workers.limit} workers busy${hint}`,
    ...view.holds.map((hold) => `Hold on ${hold.group}: ${hold.reason}`),
    ...section("Needs attention", view.needsAttention, true),
    ...section("Running", view.running),
    ...section("Next", view.ready),
    ...section("Waiting", view.waiting),
    ...section("Recently closed", view.done),
  ];
  return lines.length === 1 ? `${lines[0]}\nNo work.` : lines.join("\n");
}

export function showText(
  view: ReturnType<typeof show>,
  includeDeliveredNotes: boolean,
): string {
  const block = (title: string, lines: string[]) =>
    lines.length ? ["", title, ...lines.map((text) => `  ${text}`)] : [];
  return [
    line(view).trim(),
    ...detail(view),
    ...(view.target ? [`Repository  ${view.target}`] : []),
    ...(view.base && view.head
      ? [`Compare     git diff ${view.base}..${view.head}`]
      : []),
    ...(view.root === view.assignment
      ? [`Session     ${view.session} · closing reply ${view.closingReply}`]
      : []),
    ...(view.pull ? [`Pull request ${view.pull.url}`] : []),
    ...(view.pull?.note ? [`Note        ${view.pull.note}`] : []),
    ...(view.logs ? [`Logs        ${view.logs}`] : []),
    ...block("Brief", view.brief.split("\n")),
    ...block("Result", view.result?.split("\n") ?? []),
    ...block(
      "Review",
      view.review
        ? [
            `Advice on ${view.review.base}..${view.review.head}`,
            view.review.summary,
            ...view.review.findings.flatMap(
              ({ requirement, reproduce, expected }) => [
                `Failed requirement: ${requirement}`,
                `Reproduce: ${reproduce}`,
                `Expected: ${expected}`,
              ],
            ),
          ]
        : [],
    ),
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
    ...(includeDeliveredNotes
      ? block(
          "Delivered notes",
          view.notes
            .filter((entry) => entry.delivered)
            .map((entry) => entry.text),
        )
      : []),
    ...block(
      "Work",
      view.work.flatMap((entry) => [line(entry).trim()]),
    ),
  ].join("\n");
}
