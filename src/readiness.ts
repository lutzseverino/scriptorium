// The readiness module: whether an issue's ready label counts, decided from
// its ready-label changes, the issue-contract validator's decision, a parent's
// body edits and links, and its blockers, as the platform reports them. It
// knows no issue template and reads no issue body.
import type { Issue, IssueId } from "./factory.ts";
import { holdKeys, type HoldKey } from "./hold-comments.ts";

// Who last applied an issue's ready label. Only a user authorizes, by their
// repository role now as the platform names it, which is null when they hold
// none. A user whose role this pass could not read waits. A bot or app never
// authorizes, nor does an account the platform no longer knows.
export type Actor =
  | { kind: "user"; login: string; role: string | null }
  | { kind: "unreadable"; login: string }
  | { kind: "bot"; login: string }
  | { kind: "unknown" };

// The latest event that applied an issue's ready label. `triage` marks one
// the factory's triage run applied, backed by its result for the brief the
// validator approved, which counts without a role.
export type LabelApplication = { at: string; actor: Actor; triage?: true };
export type Readiness =
  LabelApplication | { at: string; verdict: true; triage?: never };

// The repository's ready label, and its platform's role names and accounts
// the host configuration authorizes and never authorizes.
export type Policy = {
  ready: string;
  authorizedRoles: string[];
  neverAuthorize: string[];
};

// A refusal or a transient wait for platform or validator facts. A visible
// refusal can keep a pending retry eligible for reevaluation.
export type ReadinessHold = {
  reason: string;
  waiting: boolean;
  retryable?: true;
};

// Successfully read parent facts under their own policy, plus served paths
// whose pass may be unreadable. No caller reads an unserved repository.
export type ParentRepositories = {
  served: string[];
  read: { name: string; issues: Issue[]; policy: Policy }[];
};

// Closure needs accepted readiness, closed blockers and a verified nonempty
// native sub-issue inventory whose children are all closed.
export function closes(issue: Issue, policy: Policy): boolean {
  return (
    issue.labels.includes(policy.ready) &&
    refusal(issue, policy) === null &&
    issue.blockedBy.every((blocker) => blocker.state === "closed") &&
    issue.subIssuesComplete === true &&
    issue.subIssues.length > 0 &&
    issue.subIssues.every((ticket) => ticket.state === "closed")
  );
}

type ReadinessMode = "pickup" | "continuation" | "triage";
type ReadinessExclusion = ReadinessHold &
  (
    | { key?: HoldKey; unverifiedKey?: never }
    | { key?: never; unverifiedKey: HoldKey }
  );

// Why a ready-labelled issue's readiness holds its pickup, given its
// repository's open issues, or null when nothing does: its own readiness, its
// being a parent, or its native parent's readiness.
export function readinessExclusion(
  issue: Issue,
  openIssues: Issue[],
  policy: Policy,
  repositories?: ParentRepositories,
  mode: ReadinessMode = "pickup",
): ReadinessExclusion | null {
  return (
    readinessExclusions(issue, openIssues, policy, repositories, mode)[0] ??
    null
  );
}

// All readiness reasons, so one actionable reason cannot hide another's
// comment. Legacy continuations keep their own authorization; every child
// needs its parent's current readiness under the parent's policy.
export function readinessExclusions(
  issue: Issue,
  openIssues: Issue[],
  policy: Policy,
  repositories?: ParentRepositories,
  mode: ReadinessMode = "pickup",
): ReadinessExclusion[] {
  // Triage establishes readiness. An independently claimed PR has no issue grant.
  if (mode === "triage" || issue.pullRequest) return [];
  const holds: ReadinessExclusion[] = [];
  const carriesReady = issue.labels.includes(policy.ready);
  if (!carriesReady && issue.contractUnreadable) {
    holds.push({
      unverifiedKey: holdKeys.readiness,
      reason: "its readiness waits: the validator's verdict could not be read",
      waiting: true,
    });
  } else if (!carriesReady && (mode === "pickup" || issue.grantVerdict)) {
    holds.push({
      reason: `it no longer carries ${policy.ready}`,
      waiting: false,
    });
  } else if (
    mode === "pickup" ||
    issue.grantVerdict ||
    issue.contractUnreadable
  ) {
    const refused = refusal(issue, policy);
    if (refused)
      holds.push({
        ...refused,
        ...(refused.waiting
          ? { unverifiedKey: holdKeys.readiness }
          : { key: holdKeys.readiness }),
        reason: `its readiness ${refused.reason}`,
      });
  }
  if (issue.subIssues.length > 0)
    return [
      ...holds,
      {
        reason:
          "an issue with sub-issues never runs; its readiness releases its tickets",
        waiting: false,
      },
    ];
  const held = nativeParentHold(issue, openIssues, policy, repositories);
  if (held)
    holds.push({
      ...held,
      ...(held.waiting
        ? { unverifiedKey: holdKeys.parentReadiness }
        : !held.blocked && { key: holdKeys.parentReadiness }),
      reason: `sub-issue of ${reference(issue.nativeParent!)}, ${held.reason}`,
    });
  return holds;
}

function nativeParentHold(
  issue: Issue,
  openIssues: Issue[],
  policy: Policy,
  repositories: ParentRepositories | undefined,
): (ReadinessHold & { blocked?: true }) | null {
  const { nativeParent, nativeParentState } = issue;
  if (nativeParent === null || nativeParentState === "closed") return null;
  if (typeof nativeParent === "string")
    return crossRepositoryParentHold(nativeParent, repositories);
  const parent = openIssues.find(({ number }) => number === nativeParent);
  if (parent) return parentHold(parent, policy);
  return nativeParentState === "open" ? unreadableParent() : null;
}

function unreadableParent(): ReadinessHold {
  return {
    reason: "whose readiness waits: its facts could not be read this pass",
    waiting: true,
  };
}

// A parent in another repository is judged from that repository's own pass
// under its own policy. A closed one holds nothing; one whose served
// repository has no read this pass waits; an unserved one cannot be read.
function crossRepositoryParentHold(
  id: string,
  repositories: ParentRepositories | undefined,
): (ReadinessHold & { blocked?: true }) | null {
  const [path, number] = id.split("#");
  const repository = repositories?.read.find(
    (other) => other.name.toLowerCase() === path.toLowerCase(),
  );
  const served =
    repository ||
    repositories?.served.some(
      (name) => name.toLowerCase() === path.toLowerCase(),
    );
  const parent = repository?.issues.find(
    (other) => other.number === Number(number),
  );
  if (!served)
    return {
      reason:
        "whose repository is not served by the host; the factory cannot read its readiness",
      waiting: false,
    };
  if (!repository || !parent) return unreadableParent();
  return parentHold(parent, repository.policy, path);
}

// Why a ready-labelled issue's readiness doesn't count, as a clause after
// "its readiness" or "whose readiness", or null when it counts: the label's
// latest actor must be a user the host doesn't exclude, holding an authorized
// role now, and the validator's current result must approve the label's
// event. A parent's label must also be newer than its body's last edit when
// the platform reports it; whether an edit cancels a running issue's
// readiness is the validator's decision. `on` names the issue to re-apply it
// on when that is another issue.
function refusal(issue: Issue, policy: Policy, on = ""): ReadinessHold | null {
  const { ready } = policy;
  const reapply = `remove and re-apply ${ready}${on}`;
  if (issue.contractUnreadable && issue.contractHold)
    return { ...issue.contractHold, retryable: true };
  // Without an event, the platform projects a contract hold only when a
  // current validator approval vouches for that missing event. It still
  // cannot authorize pickup, parent release or closure.
  if (issue.ready === null)
    return (
      issue.contractHold ?? {
        reason: `is refused: no event applying ${ready} was found; ${reapply}`,
        waiting: false,
        ...(issue.contractUnreadable && { retryable: true }),
      }
    );
  if ("verdict" in issue.ready) return issue.contractHold;
  const { at, actor, triage } = issue.ready;
  const refused =
    !triage &&
    actorRefusal(actor, policy, { subject: ready, action: "applied" }, on);
  if (refused) return refused;
  if (
    issue.subIssues.length > 0 &&
    issue.editedAt !== null &&
    Date.parse(at) <= Date.parse(issue.editedAt)
  )
    return {
      reason: `is refused: ${ready} was applied at ${at}, not after the body's last edit at ${issue.editedAt}; review the edit, then ${reapply}`,
      waiting: false,
    };
  return issue.contractHold;
}

// Why the triage label's latest application cannot start a triage run, or
// null when a person the host authorizes applied it.
export function triageRefusal(
  issue: Issue,
  policy: Policy,
  label: string,
): ReadinessHold | null {
  if (!issue.triage)
    return {
      reason: `no event applying ${label} was found; remove and re-apply ${label}`,
      waiting: false,
    };
  return actorRefusal(
    issue.triage.actor,
    { ...policy, ready: label },
    { subject: label, action: "applied" },
  );
}

// Ready labels, link additions and triage labels share the host's complete
// actor policy.
export function actorRefusal(
  actor: Actor,
  policy: Policy,
  event: { subject: string; action: "applied" | "linked" | "opened" },
  on = "",
): ReadinessHold | null {
  const { ready, authorizedRoles, neverAuthorize } = policy;
  const authorized = `a person with the ${authorizedRoles.join(" or ")} role must remove and re-apply ${ready}${on}`;
  if (actor.kind === "bot")
    return {
      reason: `is refused: ${event.subject} was ${event.action} by ${actor.login}, a bot or app, which never authorizes; ${authorized}`,
      waiting: false,
    };
  if (actor.kind === "unknown")
    return {
      reason: `is refused: ${event.subject} was ${event.action} by an account that is not a user, which never authorizes; ${authorized}`,
      waiting: false,
    };
  // Platform logins ignore case.
  if (
    neverAuthorize.some(
      (account) => account.toLowerCase() === actor.login.toLowerCase(),
    )
  )
    return {
      reason: `is refused: ${event.subject} was ${event.action} by @${actor.login}, an account the host configuration never lets authorize; ${authorized}`,
      waiting: false,
    };
  if (actor.kind === "unreadable")
    return {
      reason: `waits: the repository role of @${actor.login}, who ${event.action} ${event.subject}, could not be read this pass`,
      waiting: true,
    };
  if (actor.role === null)
    return {
      reason: `is refused: ${event.subject} was ${event.action} by @${actor.login}, who holds no repository role; ${authorized}`,
      waiting: false,
    };
  if (!authorizedRoles.includes(actor.role))
    return {
      reason: `is refused: ${event.subject} was ${event.action} by @${actor.login}, whose repository role ${actor.role} is not authorized; ${authorized}`,
      waiting: false,
    };
  return null;
}

// A parent's readiness releases its sub-issues while it counts, every link
// since readiness is authorized, and no open blocker holds the parent. Without
// complete link history, readiness must follow the latest link time. A
// parent in another repository qualifies that repository's own numbers.
function parentHold(
  parent: Issue,
  policy: Policy,
  repository?: string,
): (ReadinessHold & { blocked?: true }) | null {
  const { ready } = policy;
  const qualified = (id: IssueId) =>
    repository && typeof id === "number"
      ? `${repository}#${id}`
      : reference(id);
  const name = qualified(parent.number);
  if (!parent.labels.includes(ready))
    return {
      reason: `which is not ready; apply ${ready} to ${name} once its tickets are published`,
      waiting: false,
    };
  const refused = refusal(parent, policy, ` on ${name}`);
  if (refused)
    return { ...refused, reason: `whose readiness ${refused.reason}` };
  const link = parent.latestLink;
  if (parent.linkAdditions !== null) {
    for (const addition of parent.linkAdditions) {
      if (addition.at === null)
        return {
          reason: `whose ticket link has no known time; remove and re-apply ${ready} on ${name} once its tickets are published`,
          waiting: false,
        };
      if (Date.parse(addition.at) < Date.parse(parent.ready!.at)) continue;
      const refused = actorRefusal(
        addition.actor,
        policy,
        {
          subject: `ticket${addition.ticket === null ? "" : ` ${qualified(addition.ticket)}`}`,
          action: "linked",
        },
        ` on ${name}`,
      );
      if (refused)
        return { ...refused, reason: `whose readiness ${refused.reason}` };
    }
  } else if (link && Date.parse(parent.ready!.at) <= Date.parse(link.at))
    return {
      reason: `whose readiness predates its latest ticket${link.ticket === null ? "" : ` ${qualified(link.ticket)}`}; remove and re-apply ${ready} on ${name} once its tickets are published`,
      waiting: false,
    };
  const blockers = parent.blockedBy.filter(
    (blocker) => blocker.state === "open",
  );
  if (blockers.length > 0)
    return {
      reason: `which is blocked by ${blockers.map(({ number }) => qualified(number)).join(", ")}; it waits until ${name}'s blockers close`,
      waiting: false,
      blocked: true,
    };
  return null;
}

export function references(issues: { number: IssueId }[]): string {
  return issues.map((issue) => reference(issue.number)).join(", ");
}

export function reference(id: IssueId): string {
  return typeof id === "number" ? `#${id}` : id;
}
