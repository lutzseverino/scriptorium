// The hosting platform's comments are the durable index for actionable holds.
// Cleared and recurring reasons reuse the same comment, including after restart.
import type { Comment, IssueTracker } from "@lutzseverino/postern";

export const holdKeys = {
  model: "model-label",
  admission: "model-admission",
  factory: "factory-hold",
  release: "release-hold",
  configuration: "repository-configuration",
  readiness: "readiness",
  parentReadiness: "parent-readiness",
} as const;
export type HoldKey = (typeof holdKeys)[keyof typeof holdKeys];
// A model wait's `brief` is its reason without the model explanation, which a
// crowded run comment carries instead of the full reason.
export type Hold = {
  key: HoldKey;
  reason: string;
  details?: string[];
  brief?: string;
  retainDetails?: true;
};

// A hold comment's marker line, keyed by its reason, and the wording of its
// next line while the reason holds and once it is resolved.
const markerLine = /^<!-- scriptorium:hold:([a-z0-9-]+) -->$/m;
const held = "⏸️ **Held:**";
const resolved = "✅ **Resolved:** this reason no longer holds the issue.";
const legacyHolding = "The factory is holding this issue: ";
const legacyHeld = "The factory is holding this issue.";
const legacyResolved = "Resolved: this reason no longer holds the issue.";
const publication = "publication";
const declinedTitle = "Declined model candidates";
const detailsStart = (title: string) =>
  `<details>\n<summary>${title}</summary>\n\n`;

export function declinedModelDetails(
  details: string[],
  title = declinedTitle,
): string {
  return details.length
    ? `${detailsStart(title)}${details.map((line) => `- ${line}`).join("\n")}\n\n</details>`
    : "";
}

// A retained publication manages its own hold, independently of admission.
export async function reconcilePublicationHold(
  tracker: IssueTracker,
  issue: number,
  reason?: string,
): Promise<void> {
  const comment = (await tracker.comments(issue)).find(
    (comment) =>
      comment.author?.bot === true &&
      isHoldComment(comment.body) &&
      markerLine.exec(comment.body)?.[1] === publication,
  );
  if (comment || reason !== undefined)
    await upsert(
      tracker,
      issue,
      comment,
      holdComment(publication, reason?.replace(/\s*\n\s*/g, " ")),
    );
}

export async function reconcileHolds(
  tracker: IssueTracker,
  issue: number,
  holds: Hold[],
  compact = false,
  comments?: Comment[],
  confirm?: true,
  unverified: readonly HoldKey[] = [],
): Promise<string | undefined> {
  const observed = comments ?? (await tracker.comments(issue));
  const preClaim = "pre-claim";
  const pending = new Map<string, { reason: string; details?: string[] }>(
    compact && holds.length
      ? [
          [
            preClaim,
            {
              reason: holds.map((hold) => hold.reason).join("; "),
              details: holds.some((hold) => hold.details !== undefined)
                ? holds.flatMap((hold) => hold.details ?? [])
                : undefined,
            },
          ],
        ]
      : holds.map((hold) => [hold.key, hold]),
  );
  const updates: { key: string; comment?: Comment; body: string }[] = [];
  let compactLink: string | undefined;
  for (const comment of observed) {
    if (comment.author?.bot !== true || !isHoldComment(comment.body)) continue;
    const match = markerLine.exec(comment.body);
    if (!match || match[1] === publication) continue;
    const key = match[1];
    const hold = pending.get(key);
    if (
      unverified.some(
        (reason) =>
          key === reason ||
          (key === preClaim && showsReadinessReason(comment.body, reason)),
      )
    ) {
      pending.delete(key);
      continue;
    }
    const body = holdComment(key, hold?.reason, hold?.details);
    if (comment.body !== body) updates.push({ key, comment, body });
    else if (key === preClaim && hold) compactLink = comment.url;
    pending.delete(key);
  }
  for (const [key, hold] of pending)
    updates.push({ key, body: holdComment(key, hold.reason, hold.details) });
  if (confirm && updates.length)
    return reconcileHolds(
      tracker,
      issue,
      holds,
      compact,
      undefined,
      undefined,
      unverified,
    );
  for (const { key, comment, body } of updates) {
    const saved = await upsert(tracker, issue, comment, body);
    if (key === preClaim && compact && holds.length) compactLink = saved.url;
  }
  return compactLink;
}

// Compact notices have a single marker. Their rendered reason is the only
// durable way to tell whether editing them would remove an unverified hold.
function showsReadinessReason(body: string, key: HoldKey): boolean {
  const prefix =
    key === holdKeys.readiness
      ? "its readiness "
      : key === holdKeys.parentReadiness
        ? "sub-issue of "
        : undefined;
  if (!prefix) return false;
  const [, lead, , splitReason] = body.split("\n", 4);
  const reason =
    lead === held || lead === legacyHeld
      ? splitReason
      : lead?.replace(`${held} `, "").replace(legacyHolding, "");
  return Boolean(reason?.startsWith(prefix) || reason?.includes(`; ${prefix}`));
}

// A marker-keyed comment's write: the comment its marker found, edited only
// when its body changed, or a new one.
export async function upsert(
  tracker: IssueTracker,
  issue: number,
  comment: Comment | undefined,
  body: string,
): Promise<Comment> {
  if (!comment) return tracker.createComment(issue, body);
  return comment.body === body
    ? comment
    : tracker.updateComment(comment.id, body);
}

function holdComment(key: string, reason?: string, details?: string[]): string {
  const marker = `<!-- scriptorium:hold:${key} -->`;
  if (reason === undefined) return `${marker}\n${resolved}`;
  const lead = `${held} ${reason}.`;
  const summary =
    details && [...lead].length > 100 ? `${held}\n\n${reason}.` : lead;
  const evidence = declinedModelDetails(details ?? []);
  return [`${marker}\n${summary}`, evidence].filter(Boolean).join("\n\n");
}

// Recognize current and legacy hold comments with a one-line reason and
// optional evidence.
export function isHoldComment(body: string): boolean {
  const [marker, text, ...rest] = body.split("\n");
  if (!markerLine.test(marker)) return false;
  if (text === resolved || text === legacyResolved) return rest.length === 0;
  const [separator, reason, ...following] = rest;
  const splitReason = text === held || text === legacyHeld;
  const inlineReason =
    text?.startsWith(`${held} `) || text?.startsWith(legacyHolding);
  if (
    splitReason
      ? separator !== "" || !reason?.endsWith(".")
      : !inlineReason || !text.endsWith(".")
  )
    return false;
  const detail = splitReason ? following : rest;
  if (detail.length === 0) return true;
  const evidence = detail.join("\n");
  const start = `\n${detailsStart(declinedTitle)}`;
  const end = "\n\n</details>";
  return (
    evidence.startsWith(start) &&
    evidence.endsWith(end) &&
    evidence
      .slice(start.length, -end.length)
      .split("\n")
      .every((line) => line.startsWith("- "))
  );
}
