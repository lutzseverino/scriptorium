// Pure scheduling facts over one snapshot. Dispatch, status and `wait` share
// them, so what `scriptorium` shows is what it does.
import { label, type Assignment, type Snapshot } from "./store.ts";

export type Blocker = {
  kind: "held" | "dependency" | "failed_dependency";
  target: string;
  detail: string;
};

const settledStates = ["completed", "cancelled"];
export const settled = (assignment: Assignment) =>
  settledStates.includes(assignment.state);

export function find(snapshot: Snapshot, id: number): Assignment {
  const found = snapshot.assignments.find((entry) => entry.id === id);
  if (!found) throw new Error(`${label(id)} does not exist`);
  return found;
}

export const rootOf = (snapshot: Snapshot, assignment: Assignment) =>
  assignment.root === null ? assignment : find(snapshot, assignment.root);

// The assignment and, for a root, all work under it.
export const scope = (snapshot: Snapshot, assignment: Assignment) =>
  snapshot.assignments.filter(
    (entry) => entry.id === assignment.id || entry.root === assignment.id,
  );

// Its own hold, its group's or its root's.
export function holdOn(
  snapshot: Snapshot,
  assignment: Assignment,
): Blocker | null {
  if (assignment.hold !== null)
    return {
      kind: "held",
      target: label(assignment.id),
      detail: assignment.hold,
    };
  const group = snapshot.holds.find(
    (hold) => hold.group === assignment.group && assignment.group !== null,
  );
  if (group) return { kind: "held", target: group.group, detail: group.reason };
  return assignment.root === null
    ? null
    : holdOn(snapshot, find(snapshot, assignment.root));
}

// Everything except capacity that keeps an accepted assignment from starting.
export function blockers(
  snapshot: Snapshot,
  assignment: Assignment,
): Blocker[] {
  const hold = holdOn(snapshot, assignment);
  return [
    ...(hold ? [hold] : []),
    ...assignment.dependsOn.flatMap((id): Blocker[] => {
      const dependency = find(snapshot, id);
      if (dependency.state === "completed") return [];
      // Work built on its commit needn't wait for the push.
      if (
        dependency.pushPending &&
        dependency.state !== "cancelled" &&
        assignment.base === label(id)
      )
        return [];
      return [
        {
          kind:
            dependency.state === "cancelled"
              ? "failed_dependency"
              : "dependency",
          target: label(id),
          detail: `${dependency.title} (${dependency.state})`,
        },
      ];
    }),
  ];
}

const ranks = { high: 0, normal: 1, low: 2 };

// The highest priority and earliest urgency among the assignment and the
// unfinished work that needs it. A held dependent passes on neither.
export function effective(
  snapshot: Snapshot,
  assignment: Assignment,
): {
  priority: Assignment["priority"];
  urgentSince: string | null;
} {
  let { priority, urgentSince } = assignment;
  for (const dependent of snapshot.assignments) {
    const passes =
      dependent.dependsOn.includes(assignment.id) ||
      assignment.root === dependent.id;
    if (!passes || settled(dependent) || holdOn(snapshot, dependent)) continue;
    const passed = effective(snapshot, dependent);
    if (ranks[passed.priority] < ranks[priority]) priority = passed.priority;
    if (
      passed.urgentSince !== null &&
      (urgentSince === null || passed.urgentSince < urgentSince)
    )
      urgentSince = passed.urgentSince;
  }
  return { priority, urgentSince };
}

// Orders ISO times, with none after every time.
function earlier(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null || b === null) return a === null ? 1 : -1;
  return a < b ? -1 : 1;
}

export const paused = (assignment: Assignment) =>
  !!assignment.pause && Date.parse(assignment.pause.until) > Date.now();

// Accepted work that could start now, in the order it will.
export function eligible(snapshot: Snapshot): Assignment[] {
  return snapshot.assignments
    .filter(
      (entry) =>
        entry.state === "accepted" &&
        entry.operation !== "outcome" &&
        !paused(entry) &&
        blockers(snapshot, entry).length === 0,
    )
    .map((entry) => ({ entry, rank: effective(snapshot, entry) }))
    .sort(
      (a, b) =>
        earlier(a.rank.urgentSince, b.rank.urgentSince) ||
        ranks[a.rank.priority] - ranks[b.rank.priority] ||
        // During an outage, pushes that wait leave the slots to other work.
        Number(!!a.entry.pushPending) - Number(!!b.entry.pushPending) ||
        // At equal priority, finish started work first.
        Number(b.entry.runs.length > 0) - Number(a.entry.runs.length > 0) ||
        earlier(a.entry.createdAt, b.entry.createdAt) ||
        a.entry.id - b.entry.id,
    )
    .map(({ entry }) => entry);
}

// Whether settling `from` needs `to` settled, through dependencies or, for a
// root, the work under it.
export function needs(
  snapshot: Snapshot,
  from: Assignment,
  to: Assignment,
  seen = new Set<number>(),
): boolean {
  if (from.id === to.id) return true;
  if (seen.has(from.id)) return false;
  seen.add(from.id);
  return snapshot.assignments.some(
    (entry) =>
      (from.dependsOn.includes(entry.id) || entry.root === from.id) &&
      needs(snapshot, entry, to, seen),
  );
}

// Whether the assignment will move without anybody acting.
export function progressing(
  snapshot: Snapshot,
  assignment: Assignment,
  interrupted: (assignment: Assignment) => boolean,
): boolean {
  if (assignment.state === "running") return !interrupted(assignment);
  if (assignment.operation === "outcome")
    return snapshot.assignments.some(
      (entry) =>
        entry.root === assignment.id &&
        progressing(snapshot, entry, interrupted),
    );
  if (assignment.state !== "accepted" || assignment.stop?.reason === "low_disk")
    return false;
  return blockers(snapshot, assignment).every(
    (blocker) =>
      blocker.kind === "dependency" &&
      progressing(
        snapshot,
        find(snapshot, Number(blocker.target.slice(1))),
        interrupted,
      ),
  );
}

export const canWake = (address: string | null | undefined) =>
  address?.startsWith("t3:") ?? false;

export const openQuestion = (assignment: Assignment) =>
  assignment.state === "needs_input"
    ? (assignment.questions.findLast((entry) => entry.answer === null) ?? null)
    : null;

// A root whose work has settled but whose requester has no closing reply.
export const closingDue = (snapshot: Snapshot, assignment: Assignment) =>
  assignment.root === null &&
  !assignment.closed &&
  scope(snapshot, assignment).every(
    (entry) =>
      settled(entry) ||
      (entry.id === assignment.id &&
        entry.operation === "outcome" &&
        entry.state === "accepted"),
  );
