// The factory's decision core: a pure function from a snapshot of the host's
// repositories and runs to the decisions the host carries out.
import type { ImplementLimits } from "./host-configuration.ts";
import type { Recovery } from "./clone.ts";
import {
  launchArguments,
  runKind,
  type FactoryConfiguration,
  type RunKindName,
} from "./factory-configuration.ts";
import { holdKeys, type HoldKey } from "./hold-comments.ts";
import {
  configured,
  exclusionReason,
  gateLabels,
  isStopped,
  priority,
  stopLabels,
  type Continuing,
} from "./label-roles.ts";
import type { ModelPolicy } from "./model-policy.ts";
import {
  repositoryHold,
  repositoryGate,
  ownedPullRequests,
  heldPullRequests,
} from "./repository-holds.ts";
import { pauseDeadline } from "./pause.ts";
import type { Model, ModelStage, Registry } from "./providers.ts";
import type { ReportedWindow } from "./providers/usage.ts";
import type { ReadResult } from "./run-result.ts";
import {
  runBranch,
  type ImplementationHead,
  type MergeRelaunch,
  type InputResume,
  type LabelledItem,
} from "./platform.ts";
import {
  noTriageTrigger,
  triageTrigger,
  reviewTrigger,
  type Trigger,
} from "./triggers.ts";
import {
  closes,
  readinessExclusion,
  readinessExclusions,
  references,
  triageRefusal,
  type Actor,
  type Policy,
  type Readiness,
  type LabelApplication,
  type ReadinessHold,
  type ParentRepositories,
} from "./readiness.ts";
import {
  settleEnding,
  type EndingFacts,
  type Retry,
  type RunEnding,
} from "./run-ending.ts";

// An issue's number in its own repository, or `<owner>/<name>#<n>` in another.
export type IssueId = number | string;

export type Issue = {
  number: number;
  createdAt: string;
  labels: string[];
  // The latest application of the ready label while the issue carries it, or
  // null when it doesn't or no event applying it was found.
  ready: Readiness | null;
  // The latest application of the triage label while the issue carries it,
  // or null or absent when it doesn't or no event applying it was found.
  triage?: LabelApplication | null;
  author?: Actor;
  reporter?: LabelApplication | null;
  authorReply?: string | null;
  filingRun?: string | null;
  filedByTrustedRun?: boolean;
  trustedHistory?: boolean;
  lastTriageAt?: string;
  // The latest carried-label application, even after removal: older triage
  // triggers cannot revive a request whose fate was already settled.
  carriedAt?: string;
  reviewedHeads?: string[];
  // The continuation its unfinished pass's run comment holds for a released
  // stop, which resumes its work on the same PRs.
  continuation?: InputResume;
  // A PR is also a work item, claimed by its own number. Linked issues stay
  // available to the review skill; an issue-less PR uses its body as the spec.
  pullRequest?: { target: MergeRelaunch; draft: boolean };
  // When the body was last edited, or null when it never was. Title and
  // ordinary discussion changes don't count. Only a parent's readiness reads
  // it.
  editedAt: string | null;
  // Why the issue-contract validator's posted result doesn't approve the
  // current readiness, or null when it does or the issue isn't ready.
  // With no ready event, only a verified approval's bounded wait/hold is
  // projected here; otherwise readiness uses its ordinary missing-event refusal.
  contractHold: ReadinessHold | null;
  grantVerdict?: true;
  // Its parent, or null when it has none.
  nativeParent: IssueId | null;
  // The platform's state of that parent, without another repository read.
  nativeParentState?: "open" | "closed";
  // When a sub-issue was last linked, and which when the platform says, or
  // null when none was or the platform doesn't report it.
  latestLink: { ticket: IssueId | null; at: string } | null;
  // Complete link additions in platform order, including repeats and unknown
  // facts; null when the capability is unsupported or history wasn't needed.
  linkAdditions:
    { ticket: IssueId | null; at: string | null; actor: Actor }[] | null;
  subIssues: { number: IssueId; state: "open" | "closed" }[];
  blockedBy: { number: IssueId; state: "open" | "closed" }[];
};

// Why the factory paused a run, which it resumes by itself, and the reset the
// cause stated, if any: the repository's GitHub quota ran out, the agent
// exited on its provider's usage limit, or the
// factory stopped its sandbox once its provider's usage reached the pause
// threshold. `at` is when the run paused, and `until` is its quota deadline
// or the end of its wait for provider usage, both fixed once as it pauses.
export type Pause = {
  cause: "usage limit" | "pause threshold" | "GitHub rate limit";
  reset: string | null;
  at: string;
  until: string;
};

// Launch facts retained whole through the host, snapshots and restarts.
export type Continuation = {
  trigger?: Trigger;
  recovery?: Recovery;
  // Absent for implement, the kind every version-2 run is.
  runKind?: Exclude<RunKindName, "implement">;
  attempt: 1 | 2;
  // The first attempt's failure and log a retry launched with.
  retry?: { failure: string; log: string };
  // The delivery task, retained through interruptions and provider pauses.
  mergeRelaunch?: MergeRelaunch;
  inputResume?: InputResume;
  // The PR a review or hand-back works on, the hand-back count for display,
  // and, for a review, the provider of the implement attempt it reviews.
  target?: MergeRelaunch;
  handBacks?: number;
  implementedBy?: string;
  // PR heads already present when a retry launches.
  implementationBases?: ImplementationHead[];
  // An interrupted or paused run launching again as the same attempt.
  relaunch?: true;
  // Same-attempt recoveries spent only on GitHub quota exhaustion.
  quotaRelaunches?: number;
};

// A run the host started, in the repository named `<owner>/<name>`. Its
// agent's exit is independent of publication, observed ending and settlement.
export type Run = {
  repository: string;
  issue: number;
  continuation: Continuation;
  provider: string;
  model: string;
  effort: string;
  // Where the model came from, and whether a review that asked for another
  // provider than its implement attempt's could not have one.
  selection?: Selection;
  standIn?: StandIn;
  diversity?: "unavailable";
  modelDecision?: ModelDecision;
  // Observed hold numbers; null means a read failed during the run.
  holdObserved?: number[] | null;
  // PRs the run owns, retaining ownership of PRs that have since closed.
  ownedPullRequests?: number[];
  // Heads first observed at settlement, or current heads for a paused run.
  observedPullRequestHeads?: ImplementationHead[];
  startedAt: string;
  log: string;
  // The result the run left when its agent exited, as the host read it.
  result?: ReadResult;
  // A stop request still occupies capacity until the agent actually exits.
  exited: boolean;
  // Null while the agent runs and after exit until its ending can be
  // observed; interrupted once a factory restart stopped its sandbox, and
  // paused once its agent exited on a pause's cause.
  ended: null | { interrupted: true } | { paused: Pause } | RunEnding;
};

// A running- or paused-labelled issue that no run on the host holds.
export type Claim = EndingFacts & { issue: number; inputResume?: InputResume };

export type ImplementationRefusal = { reason: string; exhausted?: true };

// One repository the host configuration lists, as this pass read it: its open
// issues and its claims. A paused repository claims and launches nothing,
// while its runs keep settling, and so does a factory-held one, except that a
// merge relaunch whose target PR alone carries the hold label launches.
export type Repository = {
  name: string;
  configuration: FactoryConfiguration;
  // False when settlement uses cached configuration after this pass's read
  // failed. That cached policy cannot authorize another repository's child.
  configurationReadable?: boolean;
  // Its platform's role names whose readiness the factory accepts, and the
  // accounts whose readiness it never accepts.
  authorization: { authorizedRoles: string[]; neverAuthorize: string[] };
  paused: string | null;
  issues: Issue[];
  claims: Claim[];
  ownedPullRequests?: number[];
  // Decisions from the PR's live review records, scoped to this pass.
  implementationRefusals?: Map<number, ImplementationRefusal>;
  // Absent entries get a prepared checkout. Null means a retained clone's
  // checked-out branch could not be established.
  retainedCloneBranches?: ReadonlyMap<number, string | null>;
  // Open or reopenable PRs carrying skip. Null means the label read failed.
  skippedPullRequests?: LabelledItem[] | null;
  // Open labelled PR numbers; null means the configured hold read failed.
  releaseHold?: number[] | null;
  // Open issue and PR numbers carrying `labels.hold`; null means the
  // configured hold read failed.
  factoryHold?: number[] | null;
  // The repository's model policy, null when it has none.
  modelPolicy?: ModelPolicy | null;
  // Open PRs carrying a configured gate label; null means the read failed.
  gated?: number[] | null;
};

// The host's default models: for an implement attempt, its retry, and when
// set, a triage and a review run, which otherwise take the default.
export type Settings = {
  defaultModel: string;
  retryModel: string;
  triageModel?: string;
  reviewModel?: string;
  caps: Record<string, number>;
  implement?: ImplementLimits;
  // The usage percentages at or above which a provider claims no new issue,
  // and at or above which its running runs stop too, or null when off.
  drainThreshold: number | null;
  pauseThreshold: number | null;
  timeLimitMinutes: number;
};

// A provider's usage reading recent enough to trust: its fullest window's
// percentage, when it was read, and that window's reset when the provider
// reported one, and every window it reported, except in a reading recorded
// before readings kept them.
export type Usage = {
  used: number;
  at: string;
  reset?: string;
  windows?: ReportedWindow[];
};

// A provider's usage hold: its latest reading at or above a threshold, which
// still holds it once its usage is unknown, until `until`. Both `since`, when
// the hold began, and `until` are fixed once as it begins.
export type UsageHold = Usage & { since: string; until: string };

// The owner's control of one provider's claims. An owner hold, set when the
// provider drained on an owner-resume host, holds every new claim until the
// owner's resume request lifts it, whatever its usage reads. A reserve raise,
// which a resume request grants, raises the drain threshold for new claims
// once, up to the pause threshold, until a reading below the configured drain
// threshold or `until`, the reset the provider reported, when it reported one.
// Neither holds nor releases running work or paused runs.
// `used` is the usage that set the owner hold, or null when the hold stands in
// for an owner record the factory could not read.
export type OwnerHold = { since: string; used: number | null };
export type ReserveRaise = {
  drainThreshold: number;
  since: string;
  until: string | null;
};
export type OwnerControl = {
  hold: OwnerHold | null;
  reserve: ReserveRaise | null;
};

// Runs of a repository this pass could not read are present only while their
// sandboxes run, so caps and the time limit still apply to them. A provider's
// usage is null or absent while unknown, and so is its usage hold while it has
// none, and so is the owner's control of it while it has neither an owner
// hold nor a reserve raise.
export type Snapshot = {
  now: string;
  repositories: Repository[];
  // Includes served repositories whose configuration or issue read failed.
  // When a snapshot omits it, only read repositories are known served.
  servedRepositories?: string[];
  runs: Run[];
  usage: Record<string, Usage | null>;
  holds: Record<string, UsageHold | null>;
  owners: Record<string, OwnerControl | null>;
  settings: Settings;
};

// How the decision core resolves models: the provider registry.
export type Models = Pick<
  Registry,
  "resolveModel" | "resolveModelLabel" | "modelFacts"
>;

// Where a launch's model came from: the issue's model label, the repository's
// model policy, the host's default, an authorized fallback or diversity
// candidate, a pace stand-in, or the run it relaunches.
export type Selection =
  | "issue-label"
  | "policy"
  | "host-default"
  | "fallback"
  | "diversity"
  | "stand-in"
  | "recorded";

type PrimarySource = Extract<
  Selection,
  "issue-label" | "policy" | "host-default"
>;

type ProviderDenial = {
  kind:
    | "missing-cap"
    | "provider-capacity"
    | "owner-hold"
    | "usage-hold"
    | "usage-threshold";
  reason: string;
};

type ModelDenial =
  | ProviderDenial
  | { kind: "review-diversity"; reason: string }
  | { kind: "unavailable-model"; reason: string }
  | { kind: "paused"; reason: string };

export type ModelDecision = {
  stage: ModelStage | "recorded";
  primary: Model & { source: PrimarySource | "recorded" };
  actual: Model | null;
  reason:
    | "primary"
    | "provider-denied"
    | "review-diversity"
    | "spare-usage"
    | "shared-capacity"
    | "repository-hold";
  authorization:
    "primary" | "repository-host-default" | "host-alternatives" | "host-pace";
  primaryDenial?: ModelDenial;
  sharedCapacity?: string;
  declined: (Alternative & { denial: ModelDenial })[];
  paceDeclined?: NoStandIn[];
  diversity?: {
    implementedBy: string | null;
    outcome: "satisfied" | "unavailable" | "waiting" | "unknown";
  };
};

// Why admission ran a broader model than its fresh choice. The run's own
// provider/model identify what actually ran, including after recovery.
export type StandIn = {
  chosen: string;
  reason:
    | { kind: "spare usage"; used: number; elapsed: number }
    | { kind: "chosen provider cannot launch"; reason: string };
};

// A stand-in's reason as the run comment and `status` both word it.
export function standInReason(reason: StandIn["reason"]): string {
  const percent = (value: number) => Math.round(value * 10) / 10;
  return reason.kind === "spare usage"
    ? `spare usage (${percent(reason.used)}% used, ${percent(reason.elapsed)}% elapsed)`
    : `chosen provider cannot launch (${reason.reason})`;
}

export type Launch = {
  kind: "launch";
  repository: string;
  issue: number;
  continuation: Continuation;
  provider: string;
  model: string;
  effort: string;
  selection: Selection;
  standIn?: StandIn;
  modelDecision?: ModelDecision;
};

export type Decision = { repository: string; issue: number } & (
  | {
      kind: "claim";
      // A ready PR claimed for review returns to draft first, so the
      // review's draft-only hand-back, failure and grill stop apply to it.
      returnToDraft?: number;
    }
  | { kind: "close"; tickets: IssueId[] }
  | Launch
  | {
      kind: "skip";
      reason: string;
      hold?: HoldKey;
      modelDecision?: ModelDecision;
    }
  // Stops a running run's sandbox: at the time limit, or at the pause
  // threshold with the pause it ends with once its agent exits.
  | { kind: "stop"; reason: string; pause?: Pause }
  | {
      kind: "fail";
      failure: string;
      log: string | null;
      unpushedChanges?: string[];
      implementationLimit?: true;
    }
  // Retains the claim, telling the issue it awaits merge, and why the run
  // ended, unless a run kind takes the PR next.
  | { kind: "keep"; quiet?: true; reason?: string }
  | { kind: "complete" }
  | { kind: "release" }
  // Swaps the running label for the paused one and tells the issue why.
  | { kind: "pause"; pause: Pause }
  // Swaps the paused label for the running one.
  | { kind: "unpause" }
);

export function decideFactory(snapshot: Snapshot, models: Models): Decision[] {
  const decisions: Decision[] = [];
  const parents = parentRepositories(snapshot);
  const running = runningCounts(snapshot.runs);
  const retries = new Map<string, Retry>();
  // Interrupted and paused runs, which launch again rather than settle.
  const held = new Map<string, Run>();
  const closing = new Set(
    snapshot.repositories.flatMap((repository) =>
      repository.issues
        .filter((issue) => closes(issue, policy(repository)))
        .map((issue) => key(repository.name, issue.number)),
    ),
  );
  for (const run of snapshot.runs) {
    if (closing.has(key(run.repository, run.issue))) continue;
    const settled = settle(run, snapshot, models);
    if ("failure" in settled)
      retries.set(key(run.repository, run.issue), settled);
    else if ("held" in settled)
      held.set(key(run.repository, run.issue), settled.held);
    else decisions.push(...settled);
  }
  for (const repository of snapshot.repositories)
    for (const claim of repository.claims)
      if (
        !closing.has(key(repository.name, claim.issue)) &&
        // An answered continuation may still be gated. Its PR stays with it
        // until it can resume or has actually merged.
        !(
          claim.inputResume &&
          claim.pullRequest !== "merged" &&
          (resumes(repository, claim) ||
            !repository.issues.some(
              (issue) =>
                issue.number === claim.issue &&
                isStopped(issue.labels, repository.configuration.labels),
            ))
        )
      ) {
        const settled = settleEnding({ claim }, repository, snapshot, models);
        if ("failure" in settled)
          retries.set(key(repository.name, claim.issue), settled);
        else {
          // Nothing resumes a paused-labelled claim that awaits merge.
          if (
            settled.some(({ kind }) => kind === "keep") &&
            carriesPaused(repository, claim.issue)
          )
            decisions.push({
              kind: "unpause",
              repository: repository.name,
              issue: claim.issue,
            });
          decisions.push(...settled);
        }
      }
  const continuations = snapshot.repositories.flatMap((repository) =>
    repository.issues.map((issue) =>
      continuation(
        repository,
        issue,
        held.get(key(repository.name, issue.number)),
        retries.get(key(repository.name, issue.number)),
        snapshot,
        models,
        parents,
      ),
    ),
  );
  for (const next of pickupOrder(continuations)) {
    const { repository, issue } = next;
    const at = { repository: repository.name, issue: issue.number };
    if (closing.has(key(repository.name, issue.number))) {
      decisions.push({
        kind: "close",
        ...at,
        tickets: issue.subIssues.map((ticket) => ticket.number),
      });
      continue;
    }
    if (
      decisions.some(
        (decision) =>
          decision.repository === at.repository &&
          decision.issue === at.issue &&
          (decision.kind === "complete" || decision.kind === "fail"),
      )
    )
      continue;
    if (next.kind === "resume") held.delete(key(repository.name, issue.number));
    if (next.kind === "retry")
      retries.delete(key(repository.name, issue.number));
    decisions.push(...admit(next, running, snapshot, models));
  }
  for (const retry of retries.values())
    decisions.push(unretried(retry, "its issue is no longer open"));
  // An interrupted or paused run whose issue closed has nothing left to do.
  for (const run of held.values())
    decisions.push({
      kind: "release",
      repository: run.repository,
      issue: run.issue,
    });
  // Reconcile every actionable reason independently of pickup's precedence.
  // A blocked issue may also have a model error; neither clears the other.
  for (const next of continuations) {
    const { repository, issue, previous, own, reconcile, label } = next;
    const { labels } = repository.configuration;
    const at = { repository: repository.name, issue: issue.number };
    const holds: { hold: HoldKey; reason: string }[] = [];
    // Labels that exclude fresh pickup already explain the issue, except a
    // claim's own while its continuation is pending.
    if (!(
      (reconcile.readiness && !issue.labels.includes(labels.ready)) ||
      configured(
        labels,
        (role) =>
          role.excludes?.some(({ from }) => from.includes("fresh")) &&
          !(reconcile.pending && role.removes?.includes("release")),
      ).some((label) => issue.labels.includes(label)) ||
      !decisions.some(
        (decision) =>
          decision.repository === at.repository &&
          decision.issue === at.issue &&
          decision.kind === "skip",
      )
    )) {
      holds.push(
        ...(reconcile.readiness
          ? readinessExclusions(
              issue,
              repository.issues,
              policy(repository),
              parents,
            )
          : []
        ).flatMap((hold) =>
          hold.key ? [{ hold: hold.key, reason: hold.reason }] : [],
        ),
      );
      if (issue.subIssues.length === 0) {
        if (label && "error" in label)
          holds.push({ hold: holdKeys.model, reason: label.error });
        const configuration = repositoryGate(repository);
        if (configuration?.hold === holdKeys.configuration)
          holds.push(configuration);
        const held = repositoryHold("factory", repository, own);
        if (held) holds.push(held);
      }
    }
    const observedOwn = ownedPullRequests(previous);
    if (
      previous?.ended &&
      "pullRequest" in previous.ended &&
      previous.ended.pullRequest === "open" &&
      heldPullRequests(previous.holdObserved, observedOwn).length
    )
      for (const scope of ["release", "factory"] as const) {
        const held = repositoryHold(scope, repository, observedOwn);
        if (held) holds.push(held);
      }
    for (const hold of holds)
      if (
        !decisions.some(
          (decision) =>
            decision.repository === at.repository &&
            decision.issue === at.issue &&
            decision.kind === "skip" &&
            decision.hold === hold.hold,
        )
      )
        decisions.push({
          kind: "skip",
          ...at,
          ...hold,
        });
  }
  return decisions;
}

// The identity of an open PR the factory continues, without the rest of its
// observation.
export function pullRequestIdentity({
  number,
  headCommit,
  baseBranch,
  createdAt,
  headBranch,
}: MergeRelaunch): MergeRelaunch {
  return {
    number,
    headCommit,
    baseBranch,
    createdAt,
    ...(headBranch && { headBranch }),
  };
}

// A later implement attempt owns the change it published. If it left a
// pre-existing head in place, keep that head's original attribution. A review
// and its relaunches implement nothing, so the heads they leave, such as a
// review fix or a rebase, keep their PR's attribution.
export function implementingProvider(
  run: Run,
  { number, headCommit }: ImplementationHead,
): string | undefined {
  const { continuation } = run;
  const target = continuation.mergeRelaunch ?? continuation.target;
  if (continuation.runKind === "review")
    return target?.number === number ? continuation.implementedBy : undefined;
  if (!headCommit) return undefined;
  if (continuation.runKind !== undefined) return undefined;
  if (
    run.observedPullRequestHeads &&
    !run.observedPullRequestHeads.some(
      (pr) => pr.number === number && pr.headCommit === headCommit,
    )
  )
    return undefined;
  const base =
    continuation.implementationBases?.find((pr) => pr.number === number) ??
    (target?.number === number
      ? { ...target, implementedBy: continuation.implementedBy }
      : continuation.inputResume?.pullRequests.find(
          (pr) => pr.number === number,
        ));
  return base && (!base.headCommit || base.headCommit === headCommit)
    ? base.implementedBy
    : run.provider;
}

function key(repository: string, issue: number): string {
  return `${repository}#${issue}`;
}

function policy(repository: Repository): Policy {
  return {
    ready: repository.configuration.labels.ready,
    ...repository.authorization,
  };
}

// Parent facts and policy belong to the parent's repository pass. All pickup
// consumers share this projection; it performs no additional platform read.
export function parentRepositories(
  snapshot: Pick<Snapshot, "repositories" | "servedRepositories">,
): ParentRepositories {
  return {
    served:
      snapshot.servedRepositories ??
      snapshot.repositories.map(({ name }) => name),
    read: snapshot.repositories
      .filter((repository) => repository.configurationReadable !== false)
      .map((repository) => ({
        name: repository.name,
        issues: repository.issues,
        policy: policy(repository),
      })),
  };
}

export type RunKindCounts = Record<RunKindName, number>;

export function emptyRunKindCounts(): RunKindCounts {
  return { implement: 0, triage: 0, review: 0 };
}

type RunningCounts = {
  providers: Map<string, number>;
  host: RunKindCounts;
  repositories: Map<string, RunKindCounts>;
};

// Both the initial snapshot and this pass's admissions use the same mutation.
function countRunning(
  counts: RunningCounts,
  run: Pick<Run, "repository" | "provider" | "continuation">,
): void {
  counts.providers.set(
    run.provider,
    (counts.providers.get(run.provider) ?? 0) + 1,
  );
  const kind = run.continuation.runKind ?? "implement";
  counts.host[kind]++;
  const kinds = counts.repositories.get(run.repository) ?? emptyRunKindCounts();
  kinds[kind]++;
  counts.repositories.set(run.repository, kinds);
}

// Shared by admission and operational status. Missing kinds are v2 implement
// work; only a run whose agent has not exited occupies capacity.
export function runningCounts(runs: readonly Run[]): RunningCounts {
  const counts: RunningCounts = {
    providers: new Map(),
    host: emptyRunKindCounts(),
    repositories: new Map(),
  };
  for (const run of runs) if (!run.exited) countRunning(counts, run);
  return counts;
}

export type ReadyItem = { issue: number; readySince: string };

// The fresh pickups with a free implement slot and an authorized route at
// the pass's final running counts, ordered by readiness time.
export function readyQueue(
  snapshot: Snapshot,
  decisions: readonly Decision[],
  models: Models,
): Map<string, ReadyItem[]> {
  const counts = runningCounts(snapshot.runs);
  for (const decision of decisions)
    if (decision.kind === "launch") countRunning(counts, decision);
  const { threshold, stage } = continuationRules.fresh;
  const denied = ({ provider }: Model) =>
    gate(provider, counts.providers, snapshot, threshold);
  const queues = new Map<string, ReadyItem[]>();
  for (const repository of snapshot.repositories) {
    const items: ReadyItem[] = [];
    queues.set(repository.name, items);
    if (
      implementGate(
        { attempt: 1 },
        repository.name,
        counts,
        snapshot.settings.implement,
      )
    )
      continue;
    for (const issue of repository.issues) {
      if (
        !issue.ready ||
        !issue.labels.includes(repository.configuration.labels.ready)
      )
        continue;
      const own = decisions.filter(
        (decision) =>
          decision.repository === repository.name &&
          decision.issue === issue.number,
      );
      const waiting = own[0]?.kind === "skip" ? own[0].modelDecision : null;
      if (
        !waiting ||
        waiting.reason === "repository-hold" ||
        waiting.stage !== stage ||
        own.some((decision) => decision.kind !== "skip" || decision.hold)
      )
        continue;
      const { source: selection } = waiting.primary;
      if (selection === "recorded") continue;
      const primary = { model: waiting.primary, selection };
      const primaryDenial = denied(primary.model);
      const claimable =
        !primaryDenial ||
        (primaryDenial.kind !== "missing-cap" &&
          stageAlternatives(
            waiting.stage,
            primary,
            repository.modelPolicy ?? null,
            snapshot.settings,
            models,
          ).some(({ model }) => !denied(model)));
      if (claimable)
        items.push({
          issue: issue.number,
          readySince: new Date(issue.ready.at).toISOString(),
        });
    }
    items.sort(
      (a, b) =>
        Date.parse(a.readySince) - Date.parse(b.readySince) ||
        a.issue - b.issue,
    );
  }
  return queues;
}

// Shared by admission and operational status. Exited work is retained even
// before its ending is observed; only an explicit paused ending is paused.
export function providerRunCounts(
  runs: readonly Pick<Run, "provider" | "exited" | "ended">[],
): Map<string, { running: number; paused: number; retained: number }> {
  const counts = new Map<
    string,
    { running: number; paused: number; retained: number }
  >();
  for (const run of runs) {
    const entry = counts.get(run.provider) ?? {
      running: 0,
      paused: 0,
      retained: 0,
    };
    if (!run.exited) entry.running++;
    else {
      entry.retained++;
      if (run.ended && "paused" in run.ended) entry.paused++;
    }
    counts.set(run.provider, entry);
  }
  return counts;
}

// A running run over the time limit is stopped, and so is one whose provider's
// usage reached the pause threshold, which pauses it. An interrupted or paused
// run is not settled: it launches again. Any other ended run settles through
// its ending.
function settle(
  run: Run,
  snapshot: Snapshot,
  models: Models,
): Decision[] | Retry | { held: Run } {
  const at = { repository: run.repository, issue: run.issue };
  const limit = snapshot.settings.timeLimitMinutes;
  const overtime = `the time limit of ${limit} minutes`;
  if (!run.exited) {
    const elapsed = Date.parse(snapshot.now) - Date.parse(run.startedAt);
    if (elapsed > limit * 60_000)
      return [{ kind: "stop", ...at, reason: `exceeded ${overtime}` }];
    const high = highUsage(run.provider, snapshot);
    if (high?.threshold !== "pause") return [];
    const reset = high.usage.reset ?? null;
    return [
      {
        kind: "stop",
        ...at,
        reason: `${run.provider} ${described(high, snapshot.settings)}`,
        pause: {
          cause: "pause threshold",
          reset,
          at: snapshot.now,
          until: pauseDeadline(reset, new Date(snapshot.now)).toISOString(),
        },
      },
    ];
  }
  // Publication or ending observation may still be pending after exit.
  if (run.ended === null) return [];
  if ("interrupted" in run.ended || "paused" in run.ended) return { held: run };
  const repository = snapshot.repositories.find(
    (repository) => repository.name === run.repository,
  );
  // Unreadable repositories supply only running sandboxes.
  if (!repository) return [];
  return settleEnding({ run, ending: run.ended }, repository, snapshot, models);
}

// Every issue has one continuation for both admission and hold reconciliation.
// The table makes hold applicability explicit; owned PRs include a merge or
// review target. Each row's stage picks its model: an implement attempt's,
// its retry's, a triage or review run's, or the run it relaunches.
const continuationRules = {
  triage: {
    factoryHold: "all",
    releaseHold: false,
    threshold: "drain",
    prefix: "triage waits: ",
    modelBeforeRepository: false,
    stage: "triage",
  },
  fresh: {
    factoryHold: "all",
    releaseHold: false,
    threshold: "drain",
    prefix: "",
    modelBeforeRepository: false,
    stage: "initial",
  },
  retry: {
    factoryHold: "all",
    releaseHold: false,
    threshold: "drain",
    prefix: "retry waits: ",
    modelBeforeRepository: true,
    stage: "retry",
  },
  review: {
    factoryHold: "unowned",
    releaseHold: false,
    threshold: "drain",
    prefix: "review waits: ",
    modelBeforeRepository: true,
    stage: "review",
  },
  handBack: {
    factoryHold: "all",
    releaseHold: false,
    threshold: "drain",
    prefix: "hand-back waits: ",
    modelBeforeRepository: true,
    stage: "initial",
  },
  resume: {
    factoryHold: "unowned",
    releaseHold: false,
    threshold: "pause",
    prefix: "relaunch waits: ",
    modelBeforeRepository: true,
    stage: "recorded",
  },
  merge: {
    factoryHold: "unowned",
    releaseHold: true,
    threshold: "pause",
    prefix: "merge relaunch waits: ",
    modelBeforeRepository: true,
    stage: "recorded",
  },
} as const;

type ContinuationState =
  | { kind: "triage" | "fresh" | "merge" }
  | { kind: "retry"; retry: Retry }
  | { kind: "resume"; run: Run }
  // A review of an implement attempt's PR, or of a stopped review's PR once
  // its stop is answered, which claims the issue again.
  | {
      kind: "review";
      target: MergeRelaunch;
      implementedBy?: string;
      handBacks: number;
      claim?: true;
    }
  | {
      kind: "handBack";
      target: MergeRelaunch;
      implementedBy?: string;
      handBacks: number;
    };

type Admission = {
  kind: ContinuationState["kind"];
  repository: Repository;
  issue: Issue;
  previous: Run | undefined;
  own: number[];
  // The issue's model label, null without one.
  label: Model | { error: string } | null;
  modelSource:
    | { kind: "stage"; stage: ModelStage }
    | { kind: "recorded"; run: Run; retain: boolean };
  // Whether the launch asks for a provider other than the implement
  // attempt's that produced its PR, which it names.
  diversity: string | null | undefined;
  exclusions: Decision[] | null;
  afterModel: Decision[] | null;
  pause: Pause | null;
  reconcile: { readiness: boolean; pending: boolean };
  launch: Continuation;
  claim: boolean;
  unpause: boolean;
  // A ready PR the review claims independently, which returns to draft first.
  returnToDraft?: number;
};

function continuation(
  repository: Repository,
  issue: Issue,
  resumed: Run | undefined,
  retry: Retry | undefined,
  snapshot: Snapshot,
  models: Models,
  parents: ParentRepositories,
): Admission {
  const { configuration } = repository;
  const { labels } = configuration;
  const previous = snapshot.runs.find(
    (run) => run.repository === repository.name && run.issue === issue.number,
  );
  const claim = repository.claims.find((claim) => claim.issue === issue.number);
  const target = mergeTarget(previous, claim);
  const running = snapshot.runs.some(
    (run) =>
      run.repository === repository.name &&
      run.issue === issue.number &&
      !run.exited,
  );
  const merge = !claim?.inputResume && target && !running;
  const reviews = runKind(configuration, "review");
  const ended =
    previous?.ended && "pullRequest" in previous.ended
      ? previous.ended
      : undefined;
  const open =
    ended?.pullRequest === "open" ? ended.openPullRequest : undefined;
  const pullRequest = open && pullRequestIdentity(open);
  const nonHoldingHeads = ended?.implementationReviews?.nonHoldingHeads;
  const handoff: ContinuationState | undefined =
    reviews && previous && pullRequest && !isStopped(issue.labels, labels)
      ? previous.continuation.runKind === undefined
        ? {
            kind: "review",
            target: pullRequest,
            implementedBy: implementingProvider(previous, pullRequest),
            handBacks: previous.continuation.handBacks ?? 0,
          }
        : previous.continuation.runKind === "review" &&
            open.draft &&
            !ended?.implementationReviews?.holdingHeads.includes(
              pullRequest.headCommit,
            ) &&
            nonHoldingHeads?.some(
              (head) =>
                head === pullRequest.headCommit ||
                head === previous.continuation.target?.headCommit,
            )
          ? {
              kind: "handBack",
              target: pullRequest,
              implementedBy: implementingProvider(previous, pullRequest),
              handBacks: nonHoldingHeads.length,
            }
          : undefined
      : reviews &&
          claim?.inputResume?.review &&
          claim.pullRequest === "open" &&
          resumes(repository, claim)
        ? {
            kind: "review",
            target: claim.inputResume.review.target,
            implementedBy:
              claim.openPullRequest?.number ===
                claim.inputResume.review.target.number &&
              claim.openPullRequest.headCommit ===
                claim.inputResume.review.target.headCommit
                ? claim.inputResume.review.implementedBy
                : undefined,
            handBacks: claim.inputResume.review.handBacks,
            claim: true,
          }
        : undefined;
  const trigger =
    runKind(configuration, "triage") && !issue.pullRequest
      ? triageTrigger(issue, labels, policy(repository))
      : null;
  const externalReview =
    reviews &&
    issue.pullRequest &&
    !previous &&
    !claim &&
    !repository.ownedPullRequests?.includes(issue.number) &&
    !snapshot.runs.some(
      (run) =>
        run.repository === repository.name &&
        (ownedPullRequests(run, run.continuation.target).includes(
          issue.number,
        ) ||
          issue.pullRequest?.target.headBranch === runBranch(run.issue)),
    ) &&
    reviewTrigger(issue, policy(repository));
  const state: ContinuationState = resumed
    ? { kind: "resume", run: resumed }
    : retry
      ? { kind: "retry", retry }
      : (handoff ??
        (externalReview
          ? {
              kind: "review",
              target: issue.pullRequest!.target,
              handBacks: 0,
              claim: true,
            }
          : undefined) ??
        (merge
          ? { kind: "merge" }
          : !issue.pullRequest &&
              runKind(configuration, "triage") &&
              labels.triage !== undefined &&
              (issue.labels.includes(labels.triage) || trigger !== null)
            ? { kind: "triage" }
            : { kind: "fresh" }));
  // A stopped claim can defer a fresh merge launch while the previous
  // candidate still keeps its continuation holds actionable.
  const continuing = Boolean(
    (previous?.ended &&
      ("interrupted" in previous.ended ||
        "paused" in previous.ended ||
        ("mergeCandidate" in previous.ended &&
          previous.ended.mergeCandidate))) ||
    (claim?.mergeCandidate && !claim.inputResume) ||
    handoff,
  );
  const run = resumed ?? previous;
  const classified = { ...state, repository, issue, previous };
  const recorded = resumed ?? (state.kind === "merge" ? previous : undefined);
  const mergeExcluded = resumed?.continuation.mergeRelaunch
    ? exclusionReason(issue.labels, labels, "merge")
    : null;
  const pause =
    resumed?.ended && "paused" in resumed.ended ? resumed.ended : null;
  const handedOn =
    state.kind === "review" || state.kind === "handBack" ? state : undefined;
  // Review owns merge relaunches when it is configured.
  const kind: RunKindName =
    state.kind === "triage"
      ? "triage"
      : state.kind === "review" || (state.kind === "merge" && reviews)
        ? "review"
        : state.kind === "resume"
          ? (resumed!.continuation.runKind ?? "implement")
          : "implement";
  // The current configuration selects the kind; retained facts cannot override it.
  const retained = { ...(run?.continuation ?? { attempt: 1 as const }) };
  delete retained.runKind;
  const retryBases = previous?.observedPullRequestHeads ?? [];
  const retryHeads = open
    ? [...retryBases.filter((pr) => pr.number !== open.number), open]
    : retryBases;
  const reviewTarget =
    state.kind === "merge"
      ? target
      : (retained.mergeRelaunch ?? retained.target);
  const recordedReviewHead = run?.observedPullRequestHeads?.find(
    (pr) => pr.number === reviewTarget?.number,
  );
  const recordedImplementer =
    kind === "review" && run && reviewTarget
      ? implementingProvider(
          run,
          state.kind === "resume" && run.observedPullRequestHeads
            ? (recordedReviewHead ?? { number: reviewTarget.number })
            : reviewTarget,
        )
      : undefined;
  const launch: Continuation = {
    ...((trigger || externalReview) && {
      trigger: trigger || externalReview || undefined,
    }),
    ...(kind !== "implement" && { runKind: kind }),
    ...(state.kind === "fresh" || state.kind === "triage"
      ? {
          attempt: 1,
          ...(state.kind === "fresh" &&
            claim?.inputResume && { inputResume: claim.inputResume }),
        }
      : state.kind === "retry"
        ? {
            attempt: 2,
            retry: {
              failure: state.retry.failure,
              log: state.retry.run.log ?? "",
            },
            ...(state.retry.run.continuation.inputResume && {
              inputResume: state.retry.run.continuation.inputResume,
            }),
            // A hand-back's retry continues the same PR.
            ...(state.retry.run.continuation.target && {
              target: state.retry.run.continuation.target,
              handBacks: state.retry.run.continuation.handBacks,
              ...(state.retry.run.continuation.implementedBy !== undefined && {
                implementedBy: state.retry.run.continuation.implementedBy,
              }),
            }),
            ...(previous &&
              retryHeads.length > 0 && {
                implementationBases: retryHeads.map(
                  ({ number, headCommit }) => ({
                    number,
                    headCommit,
                    implementedBy: implementingProvider(previous, {
                      number,
                      headCommit,
                    }),
                  }),
                ),
              }),
          }
        : handedOn
          ? {
              attempt: 1,
              target: handedOn.target,
              handBacks: handedOn.handBacks,
              ...(handedOn.implementedBy !== undefined && {
                implementedBy: handedOn.implementedBy,
              }),
              ...((claim?.inputResume ??
                previous?.continuation.inputResume) && {
                inputResume:
                  claim?.inputResume ?? previous?.continuation.inputResume,
              }),
            }
          : {
              ...retained,
              relaunch: true,
              ...(kind === "review" && { implementedBy: recordedImplementer }),
              ...((state.kind === "merge"
                ? target
                : run?.continuation.mergeRelaunch) && {
                mergeRelaunch:
                  state.kind === "merge"
                    ? target
                    : run?.continuation.mergeRelaunch,
              }),
            }),
  };
  const expanded = launchArguments(
    configuration,
    kind,
    issue.number,
    (launch.target ?? launch.mergeRelaunch)?.number,
  );
  const gatedReview =
    state.kind === "fresh" &&
    claim?.inputResume?.review?.gated &&
    claim.pullRequest === "open" &&
    !isStopped(issue.labels, labels) &&
    !resumes(repository, claim);
  return {
    ...classified,
    modelSource: recorded
      ? { kind: "recorded", run: recorded, retain: state.kind === "resume" }
      : ({
          kind: "stage",
          stage:
            state.kind === "merge"
              ? reviews
                ? "review"
                : "initial"
              : continuationRules[state.kind].stage,
        } as Admission["modelSource"]),
    diversity:
      kind === "review" && reviews?.differentProvider === true
        ? launch.implementedBy || null
        : undefined,
    exclusions: gatedReview
      ? skipped(classified, "its review is stopped at a gate")
      : continuationExclusions(classified, parents),
    afterModel: mergeExcluded
      ? skipped(classified, mergeExcluded, undefined, "merge relaunch waits: ")
      : typeof expanded === "object"
        ? skipped(classified, expanded.error)
        : null,
    pause: pause?.paused ?? null,
    own: ownedPullRequests(run, target ?? handedOn?.target),
    label: labelModel(issue, configuration.modelLabelPrefix, models),
    reconcile: {
      readiness: !continuing,
      pending:
        continuing ||
        Boolean(
          (previous?.ended &&
            "pullRequest" in previous.ended &&
            previous.ended.pullRequest !== "open") ||
          (claim && claim.pullRequest !== "open"),
        ),
    },
    launch,
    claim:
      state.kind === "fresh" ||
      state.kind === "triage" ||
      (state.kind === "review" && state.claim === true),
    unpause:
      state.kind === "resume"
        ? Boolean(resumed?.ended && "paused" in resumed.ended)
        : state.kind !== "fresh" &&
          state.kind !== "triage" &&
          issue.labels.includes(labels.paused),
    ...(externalReview &&
      !resumed &&
      !issue.pullRequest!.draft && {
        returnToDraft: issue.pullRequest!.target.number,
      }),
  };
}

// Whether a released claim's stop is answered, so its work resumes: a review
// stopped at a gate once no gate label remains on its issue or PR, outside
// every other stop; any other work once its issue is out of every stop.
function resumes(repository: Repository, claim: Claim): boolean {
  const issue = repository.issues.find((issue) => issue.number === claim.issue);
  if (!issue) return false;
  const { labels } = repository.configuration;
  const review = claim.inputResume?.review;
  if (!review?.gated) return !isStopped(issue.labels, labels);
  return (
    repository.gated !== null &&
    !repository.gated?.includes(review.target.number) &&
    !gateLabels(labels).some((label) => issue.labels.includes(label)) &&
    !stopLabels(labels).some(
      (label) =>
        (issue.grantVerdict || label !== labels.owner) &&
        issue.labels.includes(label),
    )
  );
}

// Exclusions are selected once with the continuation, before admission.
function continuationExclusions(
  next: ContinuationState &
    Pick<Admission, "repository" | "issue" | "previous">,
  parents: ParentRepositories,
): Decision[] | null {
  const { repository, issue } = next;
  const { labels } = repository.configuration;
  const at = { repository: repository.name, issue: issue.number };
  const pause =
    next.kind === "resume" && next.run.ended && "paused" in next.run.ended
      ? next.run.ended
      : null;
  if (next.kind === "resume") {
    if (
      exclusionReason(
        issue.labels,
        labels,
        "resume",
        next.run.continuation.runKind,
      )
    )
      return [{ kind: "release", ...at }];
    // Its issue is told once, as the paused label replaces the running one.
    if (pause && !issue.labels.includes(labels.paused))
      return [{ kind: "pause", ...at, pause: pause.paused }];
  } else if (
    next.kind === "merge" ||
    next.kind === "review" ||
    next.kind === "handBack"
  ) {
    // A review resumed from its stop is in that stop until it runs.
    const answered = next.kind === "review" && next.claim;
    const reason = exclusionReason(
      answered
        ? issue.labels.filter(
            (label) =>
              label === labels.wontfix || !stopLabels(labels).includes(label),
          )
        : issue.labels,
      labels,
      "merge",
    );
    if (reason) return skipped(next, reason);
    if (answered) {
      const held = releasedWorkHold(issue, repository, parents);
      if (held) return skipped(next, held);
    }
    if (
      next.kind !== "merge" &&
      !answered &&
      !issue.pullRequest &&
      !issue.labels.includes(labels.ready)
    )
      return skipped(next, `it no longer carries ${labels.ready}`);
  } else if (next.kind === "triage") {
    const reason =
      exclusionReason(issue.labels, labels, "triage") ??
      (next.previous ? "a factory run for it is still on the host" : null) ??
      (triageTrigger(issue, labels, policy(repository))
        ? null
        : (triageRefusal(issue, policy(repository), labels.triage!)?.reason ??
          noTriageTrigger));
    if (reason) return skipped(next, reason);
  } else {
    // A carried issue reports its disposition even without readiness.
    if (
      !issue.labels.includes(labels.ready) &&
      !(labels.carried && issue.labels.includes(labels.carried))
    )
      return next.kind === "retry"
        ? [unretried(next.retry, `it no longer carries ${labels.ready}`)]
        : [];
    const excluded = exclusion(issue, repository, next.kind, parents);
    if (next.kind === "retry" && excluded) {
      const readiness = readinessExclusion(
        issue,
        repository.issues,
        policy(repository),
        parents,
      );
      return readiness?.waiting || readiness?.retainedGrant
        ? skipped(next, excluded.reason)
        : [unretried(next.retry, excluded.reason)];
    }
    if (next.kind === "fresh") {
      if (excluded) return skipped(next, excluded.reason, excluded.key);
      if (next.previous)
        return skipped(next, "a factory run for it is still on the host");
    }
    return null;
  }
  if (
    issue.pullRequest ||
    next.kind === "triage" ||
    (next.kind === "resume" && next.run.continuation.runKind === "triage")
  )
    return null;
  // Issue-owned continuations use the current v5 readiness decision too.
  // A skip leaves the claim and the run's target intact for reevaluation.
  if (issue.grantVerdict && !issue.labels.includes(labels.ready))
    return skipped(next, `it no longer carries ${labels.ready}`);
  const held = readinessExclusion(
    issue,
    repository.issues,
    policy(repository),
    parents,
    !issue.grantVerdict,
  );
  return held ? skipped(next, held.reason, held.key) : null;
}

// A launch can name several PRs and can write to a branch without naming a
// PR at all. Triage has no PR delivery path, but it can acquire a published
// run branch or reuse a retained checkout.
function pullRequestExclusion(
  { repository, issue, launch, own, kind }: Admission,
  checkoutBranch: string | undefined,
): string | null {
  const { labels } = repository.configuration;
  const { skippedPullRequests } = repository;
  const skip = labels.skip;
  const triage = launch.runKind === "triage";
  if (skip === undefined) return null;
  if (skippedPullRequests === null) return "PR skip labels could not be read";
  // Snapshot callers without a separate label read use the PR inventory.
  const skipped =
    skippedPullRequests ??
    repository.issues.flatMap((item) =>
      item.pullRequest && item.labels.includes(skip)
        ? [item.pullRequest.target]
        : [],
    );
  if (skipped.length === 0) return null;

  const numbers = new Set<number>();
  const branches = new Set([runBranch(issue.number)]);
  if (checkoutBranch !== undefined) branches.add(checkoutBranch);
  if (!triage) {
    for (const number of own) numbers.add(number);
    for (const target of [
      issue.pullRequest?.target,
      launch.target,
      launch.mergeRelaunch,
    ]) {
      if (!target) continue;
      numbers.add(target.number);
      const branch =
        target.headBranch ??
        repository.issues.find(({ number }) => number === target.number)
          ?.pullRequest?.target.headBranch;
      if (branch) branches.add(branch);
    }
    for (const pr of launch.inputResume?.pullRequests ?? []) {
      if (pr.state === "merged") continue;
      numbers.add(pr.number);
      if (!pr.crossRepository) branches.add(pr.headBranch);
    }
  }
  const target = skipped.find(
    ({ number, headBranch }) =>
      numbers.has(number) ||
      (headBranch !== undefined && branches.has(headBranch)),
  );
  if (!target) return null;
  const stage = kind === "review" || kind === "handBack" ? "merge" : kind;
  return `PR #${target.number} is ${exclusionReason([skip], labels, stage)}`;
}

function skipped(
  next: Pick<Admission, "repository" | "issue" | "kind">,
  reason: string,
  hold?: HoldKey,
  prefix: string = continuationRules[next.kind].prefix,
  modelDecision?: ModelDecision,
): Decision[] {
  return [
    {
      kind: "skip",
      repository: next.repository.name,
      issue: next.issue.number,
      reason: `${prefix}${reason}`,
      ...(hold && { hold }),
      ...(modelDecision && { modelDecision }),
    },
  ];
}

type Choice = {
  model: Model;
  selection: Selection;
  standIn?: StandIn;
  modelDecision?: ModelDecision;
};

type Primary = { model: Model; selection: PrimarySource };

// Admission preserves reason precedence: fresh repository gates and a fresh
// merge's release hold precede model validation; retry/resume models precede
// repository gates. A paused run's first notice precedes all admission holds.
function admit(
  next: Admission,
  running: RunningCounts,
  snapshot: Snapshot,
  models: Models,
): Decision[] {
  const { repository, issue, label, modelSource } = next;
  const policy = repository.modelPolicy ?? null;
  const rules = continuationRules[next.kind];
  const at = { repository: repository.name, issue: issue.number };
  // Check before claiming or returning a ready PR to draft. Keep interrupted
  // work attached to its PR while it waits on skip, even if the source issue
  // also requests a release. A fresh claim checks its checkout branch again.
  if (
    next.exclusions &&
    !next.exclusions.some(({ kind }) => kind === "release")
  )
    return next.exclusions;
  const checkoutBranch = repository.retainedCloneBranches?.get(issue.number);
  if (checkoutBranch === null)
    return skipped(next, "the retained clone's branch could not be read");
  const pullRequestHold = pullRequestExclusion(next, checkoutBranch);
  if (pullRequestHold) return skipped(next, pullRequestHold);
  const expectedBranch = runBranch(issue.number);
  if (checkoutBranch !== undefined && checkoutBranch !== expectedBranch)
    return skipped(
      next,
      `the retained clone is on ${checkoutBranch}, expected ${expectedBranch}`,
    );
  if (next.exclusions) return next.exclusions;
  const refusal =
    next.launch.runKind === undefined
      ? repository.implementationRefusals?.get(issue.number)
      : undefined;
  if (refusal)
    return refusal.exhausted
      ? [
          {
            kind: "fail",
            ...at,
            failure: refusal.reason,
            log: next.previous?.log ?? null,
            implementationLimit: true,
          },
        ]
      : skipped(next, refusal.reason);
  const repositoryHeld = repositoryGate(
    repository,
    rules.factoryHold === "all" ? [] : next.own,
  );
  if (!rules.modelBeforeRepository && repositoryHeld)
    return skipped(next, repositoryHeld.reason, repositoryHeld.hold);
  if (rules.releaseHold) {
    const held = repositoryHold("release", repository, next.own);
    if (held) return skipped(next, held.reason, held.hold, "relaunch waits: ");
  }
  if (label && "error" in label)
    return skipped(next, label.error, holdKeys.model);
  const providerDenial = (model: Model) =>
    gate(model.provider, running.providers, snapshot, rules.threshold);
  const sharedCapacity = implementGate(
    next.launch,
    repository.name,
    running,
    snapshot.settings.implement,
  );
  let choice: Choice;
  if (modelSource.kind === "recorded") {
    const { run } = modelSource;
    const recordedModel = {
      provider: run.provider,
      model: run.model,
      effort: run.effort,
    };
    const resolved = models.resolveModel(
      `${run.provider}/${run.model}@${run.effort}`,
    );
    const implementedBy = next.diversity;
    if ("error" in resolved && implementedBy === undefined)
      return skipped(next, resolved.error, holdKeys.model);
    if (next.afterModel !== null) return next.afterModel;
    const model =
      modelSource.retain || "error" in resolved ? recordedModel : resolved;
    const diversityDenial = reviewProviderDenial(model, implementedBy);
    const unavailable = "error" in resolved ? resolved.error : null;
    const paused = next.pause && limited(model.provider, next.pause, snapshot);
    const primaryDenial: ModelDenial | null =
      diversityDenial ??
      (unavailable !== null
        ? { kind: "unavailable-model", reason: unavailable }
        : paused !== null
          ? { kind: "paused", reason: paused }
          : providerDenial(model));
    const reason =
      repositoryHeld?.reason ?? primaryDenial?.reason ?? sharedCapacity;
    const modelDecision: ModelDecision | undefined =
      implementedBy === undefined
        ? run.modelDecision
        : {
            stage: "recorded",
            primary: { ...model, source: "recorded" },
            actual: reason ? null : model,
            reason: repositoryHeld
              ? "repository-hold"
              : diversityDenial
                ? "review-diversity"
                : reason
                  ? "provider-denied"
                  : "primary",
            authorization: "primary",
            ...(primaryDenial && { primaryDenial }),
            declined: [],
            diversity: {
              implementedBy,
              outcome:
                implementedBy === null
                  ? "unknown"
                  : reason
                    ? "waiting"
                    : "satisfied",
            },
          };
    if (reason)
      return skipped(
        next,
        !repositoryHeld && implementedBy !== undefined
          ? diversityWait(implementedBy, reason)
          : reason,
        repositoryHeld?.hold ?? (unavailable ? holdKeys.model : undefined),
        undefined,
        implementedBy !== undefined ? modelDecision : undefined,
      );
    choice = {
      model,
      selection: "recorded",
      standIn: run.standIn,
      modelDecision,
    };
  } else {
    const primary = stageModel(
      modelSource.stage,
      label,
      policy,
      snapshot.settings,
      models,
    );
    if ("error" in primary) return skipped(next, primary.error, holdKeys.model);
    if (next.afterModel !== null) return next.afterModel;
    const selected = freshChoice({
      stage: modelSource.stage,
      primary,
      policy,
      implementedBy: next.diversity,
      snapshot,
      models,
      providerDenial,
      repositoryHeld: repositoryHeld?.reason ?? null,
      sharedCapacity,
    });
    if ("wait" in selected)
      return skipped(
        next,
        selected.wait,
        repositoryHeld?.hold ?? selected.hold,
        undefined,
        selected.modelDecision,
      );
    choice = selected;
  }
  const { model, selection, standIn, modelDecision } = choice;
  countRunning(running, {
    repository: repository.name,
    provider: model.provider,
    continuation: next.launch,
  });
  return [
    ...(next.claim
      ? [
          {
            kind: "claim" as const,
            ...at,
            ...(next.returnToDraft && { returnToDraft: next.returnToDraft }),
          },
        ]
      : []),
    ...(next.unpause ? [{ kind: "unpause" as const, ...at }] : []),
    {
      kind: "launch",
      ...at,
      ...model,
      selection,
      ...(standIn && { standIn }),
      ...(modelDecision && { modelDecision }),
      continuation: next.launch,
    },
  ];
}

// Why a declared broader model did not stand in.
export type NoStandIn = { broader: string } & (
  | { kind: "outside capabilities"; reason: string }
  | { kind: "implemented the change" }
  | { kind: "cannot launch"; reason: string }
  | {
      kind: "no spare usage";
      spareUsage: Exclude<SpareUsage, { state: "yes" }>;
    }
);

// The model the stand-in step runs: the first broader model that stands in,
// or else the chosen one, with why its chosen model cannot launch and why
// each broader model before it did not stand in.
export type StandInStep = {
  model: Model;
  standIn: StandIn | null;
  chosenCannotLaunch: string | null;
  declined: NoStandIn[];
};

// The provider facts a launch gate reads.
export type ProviderFacts = Pick<
  Snapshot,
  "now" | "usage" | "holds" | "owners"
> & { settings: Pick<Settings, "caps" | "drainThreshold" | "pauseThreshold"> };

// Pace applies while the chosen model can launch. A broader candidate
// must also be able to launch and have fresh spare usage.
// Seam (deferred): the stand-in choice; consumers: 2 (admission, status); extract at 3.
function standInStep(
  chosen: Model,
  implementedBy: string | null | undefined,
  facts: ProviderFacts,
  models: Models,
  available: (model: Model) => string | null,
): StandInStep {
  const unavailable = available(chosen);
  const declined: NoStandIn[] = [];
  if (unavailable !== null)
    return {
      model: chosen,
      standIn: null,
      chosenCannotLaunch: unavailable,
      declined:
        implementedBy === undefined
          ? declined
          : broaderModels(chosen, models).map((broader) => ({
              broader,
              kind: "cannot launch",
              reason: `the host default cannot launch (${unavailable})`,
            })),
    };

  const identity = `${chosen.provider}/${chosen.model}`;
  for (const broaderIdentity of broaderModels(chosen, models)) {
    const broader = models.resolveModel(broaderIdentity);
    const at = { broader: broaderIdentity };
    if ("error" in broader) {
      declined.push({
        ...at,
        kind: "outside capabilities",
        reason: broader.error,
      });
      continue;
    }
    const diversityDenial = reviewProviderDenial(broader, implementedBy);
    if (diversityDenial) {
      declined.push(
        implementedBy === null
          ? { ...at, kind: "cannot launch", reason: diversityDenial.reason }
          : { ...at, kind: "implemented the change" },
      );
      continue;
    }
    const blocked = available(broader);
    if (blocked !== null) {
      declined.push({ ...at, kind: "cannot launch", reason: blocked });
      continue;
    }
    const spare = spareUsage(
      facts.usage[broader.provider] ?? null,
      facts.now,
      facts.settings.drainThreshold,
    );
    if (spare.state === "yes")
      return {
        model: broader,
        standIn: {
          chosen: identity,
          reason: {
            kind: "spare usage",
            used: spare.pace.used,
            elapsed: spare.pace.elapsed,
          },
        },
        chosenCannotLaunch: null,
        declined,
      };
    declined.push({ ...at, kind: "no spare usage", spareUsage: spare });
  }
  return {
    model: chosen,
    standIn: null,
    chosenCannotLaunch: null,
    declined,
  };
}

function broaderModels(chosen: Model, models: Models): readonly string[] {
  const identity = `${chosen.provider}/${chosen.model}`;
  return (
    models.modelFacts.catalog.find((entry) => entry.identity === identity)
      ?.narrowerThan ?? []
  );
}

// Status's provider-only pace comparison for a hypothetical host default.
// Admission applies the full repository, issue and continuation context.
export function freshStandIn(
  chosen: Model,
  facts: ProviderFacts,
  running: ReadonlyMap<string, number>,
  models: Models,
): StandInStep {
  return standInStep(
    chosen,
    undefined,
    facts,
    models,
    (model) => gate(model.provider, running, facts, "drain")?.reason ?? null,
  );
}

// Every implement continuation acquires both budgets at the same gate,
// including retries, recovery, resumption and review hand-backs.
function implementGate(
  continuation: Continuation,
  repository: string,
  running: RunningCounts,
  limits: ImplementLimits | undefined,
): string | null {
  if (continuation.runKind !== undefined) return null;
  if (limits?.total !== undefined && running.host.implement >= limits.total)
    return `the host already runs its implement cap of ${limits.total}`;
  if (
    limits?.perRepository !== undefined &&
    (running.repositories.get(repository)?.implement ?? 0) >=
      limits.perRepository
  )
    return `the repository already runs its implement cap of ${limits.perRepository}`;
  return null;
}

// Initial implementation, including a hand-back, starts with the issue
// label when present. Otherwise the stage uses its repository preference
// or host default. A preference may select the issue label for any stage.
function stageModel(
  stage: ModelStage,
  label: Model | null,
  policy: ModelPolicy | null,
  settings: Settings,
  models: Models,
): Primary | { error: string } {
  if (stage === "initial" && label)
    return { model: label, selection: "issue-label" };
  const [path, preference] =
    stage === "initial" || stage === "retry"
      ? [`runKinds.implement.${stage}`, policy?.runKinds.implement?.[stage]]
      : [`runKinds.${stage}`, policy?.runKinds[stage]];
  if (!preference) return hostDefault(stage, settings, models);
  if ("source" in preference)
    return label
      ? { model: label, selection: "issue-label" }
      : {
          error: `the model policy's ${path} selects the issue's model label, and the issue has none`,
        };
  const model = models.resolveModel(
    `${preference.provider}/${preference.model}${preference.effort === undefined ? "" : `@${preference.effort}`}`,
  );
  return "error" in model
    ? {
        error: `the model policy's ${path} is outside this host's capabilities: ${model.error}`,
      }
    : { model, selection: "policy" };
}

function hostDefault(
  stage: ModelStage,
  settings: Settings,
  models: Models,
): Primary | { error: string } {
  const model = models.resolveModel(
    {
      initial: settings.defaultModel,
      retry: settings.retryModel,
      triage: settings.triageModel ?? settings.defaultModel,
      review: settings.reviewModel ?? settings.defaultModel,
    }[stage],
  );
  return "error" in model ? model : { model, selection: "host-default" };
}

type Alternative = {
  model: Model;
  authorization: "repository-host-default" | "host-alternatives";
};

// Seam (deferred): stage admission policy; consumers: 2 (admission, ready queue); extract at 3.
function stageAlternatives(
  stage: ModelStage,
  primary: Primary,
  policy: ModelPolicy | null,
  settings: Settings,
  models: Models,
): Alternative[] {
  if (primary.selection === "issue-label" || policy?.fallback === "wait")
    return [];
  const declared = models.modelFacts.alternatives?.[stage] ?? [];
  const host =
    primary.selection === "policy"
      ? hostDefault(stage, settings, models)
      : null;
  const candidates: Alternative[] = [];
  if (host && !("error" in host))
    candidates.push({
      model: host.model,
      authorization: "repository-host-default",
    });
  for (const model of declared)
    candidates.push({ model, authorization: "host-alternatives" });
  return candidates.filter(
    ({ model }) =>
      model.provider !== primary.model.provider ||
      model.model !== primary.model.model,
  );
}

function reviewProviderDenial(
  model: Model,
  implementedBy: string | null | undefined,
): Extract<ModelDenial, { kind: "review-diversity" }> | null {
  if (implementedBy === null)
    return {
      kind: "review-diversity",
      reason: "the implementing provider is unknown",
    };
  if (model.provider === implementedBy)
    return {
      kind: "review-diversity",
      reason: `uses the implementing provider ${implementedBy}`,
    };
  return null;
}

function diversityWait(implementedBy: string | null, reason: string): string {
  if (implementedBy === null) return "the implementing provider is unknown";
  return `requires a provider other than the implementing provider ${implementedBy}. ${reason}`;
}

// Select from the primary and its authorized stage. A healthy host default
// may still supply a pace candidate when diversity excludes the default.
function freshChoice({
  stage,
  primary,
  policy,
  implementedBy,
  snapshot,
  models,
  providerDenial,
  repositoryHeld,
  sharedCapacity,
}: {
  stage: ModelStage;
  primary: Primary;
  policy: ModelPolicy | null;
  implementedBy: string | null | undefined;
  snapshot: Snapshot;
  models: Models;
  providerDenial: (model: Model) => ProviderDenial | null;
  repositoryHeld: string | null;
  sharedCapacity: string | null;
}): Choice | { wait: string; modelDecision: ModelDecision; hold?: HoldKey } {
  const decision: ModelDecision = {
    stage,
    primary: { ...primary.model, source: primary.selection },
    actual: null,
    reason: "primary",
    authorization: "primary",
    declined: [],
    ...(implementedBy !== undefined && {
      diversity: {
        implementedBy,
        outcome: implementedBy === null ? "unknown" : "waiting",
      },
    }),
  };
  const launch = (choice: Choice): Choice => {
    decision.actual = choice.model;
    if (decision.diversity) decision.diversity.outcome = "satisfied";
    return { ...choice, modelDecision: decision };
  };
  if (repositoryHeld) {
    decision.reason = "repository-hold";
    return { wait: repositoryHeld, modelDecision: decision };
  }
  const providerBlocked = providerDenial(primary.model);
  const diversityDenied = reviewProviderDenial(primary.model, implementedBy);
  const denied = diversityDenied ?? providerBlocked;
  if (denied) decision.primaryDenial = denied;
  if (sharedCapacity) {
    decision.reason = "shared-capacity";
    decision.sharedCapacity = sharedCapacity;
    return { wait: denied?.reason ?? sharedCapacity, modelDecision: decision };
  }

  const candidates =
    denied && denied.kind !== "missing-cap"
      ? stageAlternatives(stage, primary, policy, snapshot.settings, models)
      : [];
  for (const { model, authorization } of candidates) {
    const denial =
      reviewProviderDenial(model, implementedBy) ?? providerDenial(model);
    if (denial) {
      decision.declined.push({ model, authorization, denial });
      continue;
    }
    decision.reason = providerBlocked ? "provider-denied" : "review-diversity";
    decision.authorization = authorization;
    return launch({
      model,
      selection: providerBlocked ? "fallback" : "diversity",
    });
  }
  if (primary.selection === "host-default" && !providerBlocked) {
    const pace = standInStep(
      primary.model,
      implementedBy,
      snapshot,
      models,
      (model) => providerDenial(model)?.reason ?? null,
    );
    if (pace.declined.length) decision.paceDeclined = pace.declined;
    if (pace.standIn) {
      decision.reason = "spare-usage";
      decision.authorization = "host-pace";
      return launch({
        model: pace.model,
        selection: "stand-in",
        standIn: pace.standIn,
      });
    }
  }
  if (denied) {
    decision.reason = diversityDenied ? "review-diversity" : "provider-denied";
    const configurationProblem =
      typeof implementedBy === "string" &&
      primary.model.provider === implementedBy &&
      candidates.every(({ model }) => model.provider === implementedBy) &&
      (primary.selection !== "host-default" ||
        broaderModels(primary.model, models).every((identity) => {
          const model = models.resolveModel(identity);
          return "error" in model || model.provider === implementedBy;
        }));
    return {
      wait:
        implementedBy === undefined
          ? denied.reason
          : diversityWait(
              implementedBy,
              configurationProblem
                ? "The review stage has a configuration problem because every authorized choice uses that provider"
                : diversityDenied
                  ? "No authorized choice on a different provider can launch"
                  : denied.reason,
            ),
      modelDecision: decision,
      ...(configurationProblem && { hold: holdKeys.configuration }),
    };
  }
  return launch(primary);
}

function unretried({ run, failure }: Retry, reason: string): Decision {
  return {
    kind: "fail",
    repository: run.repository,
    issue: run.issue,
    failure: `${failure}, and its retry did not launch: ${reason}`,
    log: run.log,
  };
}

// A paused run is held while its provider's usage is at or above a
// configured threshold, read or held, and released once a reading taken since
// the pause is below every configured threshold; an owner hold or a reserve
// raise changes neither. Unlike a fresh launch, which unknown usage holds
// only during a usage hold, the pause is evidence of exhaustion: unknown
// usage, a reading from before the pause, or a host that sets no threshold
// holds it until the pause's deadline, and no longer, so a provider whose
// usage stays unreadable cannot hold it forever.
function limited(
  provider: string,
  pause: Pause,
  snapshot: Snapshot,
): string | null {
  const { settings } = snapshot;
  if (pause.cause === "GitHub rate limit") {
    const high = highUsage(provider, snapshot);
    if (high) return `${provider} ${described(high, settings)}`;
    return Date.parse(snapshot.now) < Date.parse(pause.until)
      ? `GitHub rate limit; waits until ${pause.until}`
      : null;
  }
  const cause =
    pause.cause === "pause threshold"
      ? `${provider} reached its pause threshold`
      : `${provider} hit its usage limit`;
  const limit = `${cause}${pause.reset === null ? "" : ` (resets ${pause.reset})`}`;
  const high = highUsage(provider, snapshot);
  if (high) return `${limit}; ${described(high, settings)}`;
  const reading = snapshot.usage[provider];
  const thresholds =
    settings.drainThreshold !== null || settings.pauseThreshold !== null;
  if (thresholds && reading && Date.parse(reading.at) >= Date.parse(pause.at))
    return null;
  if (Date.parse(snapshot.now) >= Date.parse(pause.until)) return null;
  const unknown = !thresholds
    ? "the host sets no usage threshold"
    : reading
      ? "its usage was last read before the pause"
      : "its usage is unreadable";
  return `${limit}; ${unknown}, so it waits until ${pause.until} at most`;
}

export type Threshold = "drain" | "pause";

// The highest threshold a usage percentage is at or above, or null when it is
// below every threshold the host sets.
export function reached(
  used: number,
  settings: Pick<Settings, "drainThreshold" | "pauseThreshold">,
): Threshold | null {
  if (settings.pauseThreshold !== null && used >= settings.pauseThreshold)
    return "pause";
  if (settings.drainThreshold !== null && used >= settings.drainThreshold)
    return "drain";
  return null;
}

// The window that sets a provider's pace: its longest window with a length
// and a reset, and the percentage of that window already elapsed.
export type Pace = {
  used: number;
  minutes: number;
  reset: string;
  elapsed: number;
};

// Whether a provider has spare usage, and why not when it has none: its fresh
// reading's pace window is used less than its elapsed percentage, and every
// shorter window is below the configured drain threshold, which a host that
// sets none never reaches. Usage is unknown without a fresh reading or
// without a window that has both a length and a reset.
export type SpareUsage =
  | { state: "yes"; pace: Pace }
  | {
      state: "no";
      reason: "over-pace" | "shorter-window-at-drain-threshold";
      pace: Pace;
    }
  | { state: "unknown"; reason: "no-fresh-reading" | "no-pace-window" };

export function spareUsage(
  reading: Usage | null,
  now: string,
  drainThreshold: number | null,
): SpareUsage {
  if (reading === null) return { state: "unknown", reason: "no-fresh-reading" };
  const windows = reading.windows ?? [];
  let longest: (ReportedWindow & { minutes: number; reset: string }) | null =
    null;
  for (const window of windows)
    if (
      window.minutes !== null &&
      window.reset !== null &&
      (longest === null || window.minutes > longest.minutes)
    )
      longest = { ...window, minutes: window.minutes, reset: window.reset };
  if (longest === null) return { state: "unknown", reason: "no-pace-window" };
  const remaining = (Date.parse(longest.reset) - Date.parse(now)) / 60_000;
  const pace: Pace = {
    used: longest.used,
    minutes: longest.minutes,
    reset: longest.reset,
    elapsed: Math.min(1, Math.max(0, 1 - remaining / longest.minutes)) * 100,
  };
  if (pace.used >= pace.elapsed)
    return { state: "no", reason: "over-pace", pace };
  if (
    drainThreshold !== null &&
    windows.some(
      (window) =>
        window.minutes !== null &&
        window.minutes < pace.minutes &&
        window.used >= drainThreshold,
    )
  )
    return { state: "no", reason: "shorter-window-at-drain-threshold", pace };
  return { state: "yes", pace };
}

// A provider's usage in force: its reading while the snapshot trusts one, or
// else its usage hold until the hold ends, which `hold` then names.
export function usageInForce(
  reading: Usage | null,
  hold: UsageHold | null,
  now: string,
): { usage: Usage; hold: UsageHold | null } | null {
  if (reading !== null) return { usage: reading, hold: null };
  return hold !== null && Date.parse(now) < Date.parse(hold.until)
    ? { usage: hold, hold }
    : null;
}

// The thresholds that hold a provider's new claims: the configured ones, with
// the drain threshold its reserve raise grants while it lasts.
export function claimThresholds(
  settings: Pick<Settings, "drainThreshold" | "pauseThreshold">,
  control: OwnerControl | null,
): Pick<Settings, "drainThreshold" | "pauseThreshold"> {
  return {
    drainThreshold: control?.reserve?.drainThreshold ?? settings.drainThreshold,
    pauseThreshold: settings.pauseThreshold,
  };
}

// A provider's usage in force at or above one of `thresholds`, the configured
// ones unless a new claim's reserve raise lifts its drain threshold.
type HighUsage = {
  threshold: Threshold;
  usage: Usage;
  hold: UsageHold | null;
  thresholds: Pick<Settings, "drainThreshold" | "pauseThreshold">;
};

function highUsage(
  provider: string,
  snapshot: ProviderFacts,
  thresholds: HighUsage["thresholds"] = snapshot.settings,
): HighUsage | null {
  const inForce = usageInForce(
    snapshot.usage[provider] ?? null,
    snapshot.holds[provider] ?? null,
    snapshot.now,
  );
  const threshold = inForce && reached(inForce.usage.used, thresholds);
  return inForce && threshold ? { threshold, ...inForce, thresholds } : null;
}

function described(
  { threshold, usage, hold, thresholds }: HighUsage,
  settings: Pick<Settings, "drainThreshold">,
) {
  const percent =
    threshold === "pause"
      ? thresholds.pauseThreshold
      : thresholds.drainThreshold;
  const raised =
    threshold === "drain" && percent !== settings.drainThreshold
      ? `, which the owner raised once from ${settings.drainThreshold}%`
      : "";
  const over = `at or above the ${percent}% ${threshold} threshold${raised}`;
  return hold
    ? `usage is unknown, and its usage hold from ${usage.used}% at ${usage.at}, ${over}, lasts until ${hold.until} at most`
    : `usage ${usage.used}% is ${over}`;
}

function carriesPaused(repository: Repository, number: number): boolean {
  return (
    repository.issues
      .find((issue) => issue.number === number)
      ?.labels.includes(repository.configuration.labels.paused) ?? false
  );
}

// The PR a continuing issue's next launch would deliver: an ended run's or
// orphaned claim's merge candidate, or an interrupted or paused merge
// relaunch's target.
function mergeTarget(
  previous: Run | undefined,
  claim: Claim | undefined,
): MergeRelaunch | undefined {
  if (previous?.ended && "mergeCandidate" in previous.ended)
    return previous.ended.mergeCandidate;
  if (
    previous?.ended &&
    ("interrupted" in previous.ended || "paused" in previous.ended)
  )
    return previous.continuation.mergeRelaunch;
  return claim?.inputResume ? undefined : claim?.mergeCandidate;
}

// A launch needs fewer running sandboxes than the provider's cap, and its
// provider's usage, read or held, below the threshold that stops it: the drain
// threshold for a new claim, as its reserve raise sets it, and the pause
// threshold for running work. A new claim also waits for its provider's owner
// hold to be lifted.
function gate(
  provider: string,
  running: ReadonlyMap<string, number>,
  snapshot: ProviderFacts,
  stops: Threshold,
): ProviderDenial | null {
  const { settings } = snapshot;
  const cap = settings.caps[provider];
  if (cap === undefined)
    return {
      kind: "missing-cap",
      reason: `the host sets no cap for ${provider}`,
    };
  const control = snapshot.owners[provider] ?? null;
  if (stops === "drain" && control?.hold)
    return {
      kind: "owner-hold",
      reason: `${provider} has an owner hold ${control.hold.used === null ? "since" : `from ${control.hold.used}% at`} ${control.hold.since}; only the owner's resume request lifts it`,
    };
  if ((running.get(provider) ?? 0) >= cap)
    return {
      kind: "provider-capacity",
      reason: `${provider} already runs its cap of ${cap} agent${cap === 1 ? "" : "s"}`,
    };
  const high =
    stops === "drain"
      ? highUsage(provider, snapshot, claimThresholds(settings, control))
      : highUsage(provider, snapshot);
  return high && (stops === "drain" || high.threshold === "pause")
    ? {
        kind: high.hold ? "usage-hold" : "usage-threshold",
        reason: `${provider} ${described(high, settings)}`,
      }
    : null;
}

// The issue's model label as the host resolves it, null without one. Several
// labels, or one the host can't resolve or doesn't allow, are an error that
// holds every continuation.
function labelModel(
  issue: Pick<Issue, "labels">,
  modelLabelPrefix: string,
  models: Models,
): Model | { error: string } | null {
  const named = issue.labels.filter((label) =>
    label.startsWith(modelLabelPrefix),
  );
  if (named.length > 1)
    return { error: `several model labels: ${named.join(", ")}` };
  if (named.length === 1)
    return models.resolveModelLabel(modelLabelPrefix, named[0]);
  return null;
}

// One queue across every repository: priority, work that finishes an open PR
// the factory owns, oldest issue, repository and number.
// Admission still enforces every gate.
function pickupOrder<
  T extends { repository: Repository; issue: Issue; launch: Continuation },
>(continuations: T[]): T[] {
  return [...continuations].sort(
    (left, right) =>
      priority(left.issue.labels, left.repository.configuration.labels) -
        priority(right.issue.labels, right.repository.configuration.labels) ||
      Number(finishes(right)) - Number(finishes(left)) ||
      Date.parse(left.issue.createdAt) - Date.parse(right.issue.createdAt) ||
      (left.repository.name < right.repository.name
        ? -1
        : left.repository.name > right.repository.name
          ? 1
          : 0) ||
      left.issue.number - right.issue.number,
  );
}

// Whether a launch finishes work on an open PR the factory owns: a merge
// relaunch; a review, hand-back or hand-back's retry of its PR; or a first
// attempt whose answered stop names an open PR. A resume carries the facts of
// the run it relaunches, so it keeps that run's group. Only an outside PR's
// review carries both a PR work item and a trigger; it starts work, as every
// other launch does.
function finishes({ issue, launch }: { issue: Issue; launch: Continuation }) {
  if (launch.mergeRelaunch) return true;
  if (launch.target) return !(issue.pullRequest && launch.trigger);
  return (
    !launch.retry &&
    Boolean(
      launch.inputResume?.pullRequests.some(({ state }) => state === "open"),
    )
  );
}

// A ready-labelled issue's exclusion from pickup or its retry, given its
// repository, whose open issues may hold it: its labels, then its readiness,
// then its blockers.
function exclusion(
  issue: Issue,
  repository: Repository,
  continuing: Continuing,
  parents: ParentRepositories,
): { reason: string; key?: HoldKey } | null {
  const labelled = exclusionReason(
    issue.labels,
    repository.configuration.labels,
    continuing,
  );
  if (labelled) return { reason: labelled };
  const held = readinessExclusion(
    issue,
    repository.issues,
    policy(repository),
    parents,
  );
  if (held) return held;
  return blockerExclusion(issue);
}

function blockerExclusion(issue: Issue): { reason: string } | null {
  const blockers = issue.blockedBy.filter(
    (blocker) => blocker.state === "open",
  );
  if (blockers.length > 0)
    return { reason: `blocked by ${references(blockers)}` };
  return null;
}

// The issue facts that still hold released work. A claim's running/paused
// labels are being released, and independent PR reviews have no issue grant.
export function releasedWorkHold(
  issue: Issue,
  repository: Repository,
  parents: ParentRepositories,
  readyRequired = issue.grantVerdict,
): string | undefined {
  const { labels } = repository.configuration;
  return (
    blockerExclusion(issue)?.reason ??
    (issue.pullRequest
      ? undefined
      : issue.labels.includes(labels.ready)
        ? readinessExclusion(
            issue,
            repository.issues,
            policy(repository),
            parents,
          )?.reason
        : readyRequired
          ? `it no longer carries ${labels.ready}`
          : undefined)
  );
}
