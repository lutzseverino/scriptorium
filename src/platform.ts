// One repository's issue, label, comment, role and pull request reads and
// writes, through its hosting platform's Postern connection. Postern reports
// the platform's facts; readiness, the frontier and authorization stay the
// decision core's.
import {
  PlatformError,
  type Account,
  type Comment,
  type ConnectionWithLinkAdditions,
  type IssueReference,
  type PullRequest,
} from "@lutzseverino/postern";
import type { PlatformConventions } from "./factory-configuration.ts";
import {
  issueCommentLimit,
  postResultComment,
  postResultLabels,
  type ResultPost,
} from "./run-result.ts";
import type { Issue, IssueId } from "./factory.ts";
import { filingRun } from "./triggers.ts";
import type { Actor, ReadinessHold } from "./readiness.ts";
import {
  issueComments,
  CommentPublicationHold,
  type CommentPublication,
  passContinuation,
  isRunComment,
  type CommentObservation,
} from "./run-comment.ts";
import {
  publishContract,
  type PublicationProgress,
} from "./contract-publication.ts";
import {
  readContractMode,
  contractEvidence,
  latestCommentDeletion,
  ContractPublicationHold,
} from "./contract-protocol.ts";
import type { PullRequestState } from "./run-ending.ts";
import {
  implementationReviews,
  type ImplementationReviews,
} from "./implementation-attempts.ts";
import {
  contractResultHold,
  readinessVerdict,
  missingReadinessHold,
  triageBacked,
  type ContractReadinessFacts,
  bodyContractFacts,
} from "./contract-result.ts";
import {
  grantObservation,
  grantVerdictReadiness,
} from "./contract-result-v5.ts";
import {
  claimLabels,
  configured,
  gateLabels,
  isStopped,
  provisioned,
  transition as labelTransition,
  type Transition,
} from "./label-roles.ts";

// The body sections a platform without native links reads an issue's parent
// and blockers from. Only Postern's adapter reads them.
export const relationshipSections = {
  parent: "Parent",
  blockedBy: "Blocked by",
} as const;

// Postern can include a response body in its error message. Format the
// diagnostic at the host boundary, after quota and refusal handling see it.
export function platformFailureDetail(
  error: unknown,
  fallback?: string,
): string {
  if (!(error instanceof PlatformError)) return fallback ?? String(error);
  if (error.status === undefined) return error.reason;
  return `${error.reason} (HTTP ${error.status})`;
}

// The branch an issue's runs use.
export function runBranch(issue: number): string {
  return `factory/issue-${issue}`;
}

// Identity needed to recover an open PR. Ownership and uniqueness are decided
// here; the host checks its base and ancestry in the refreshed clone.
export type MergeRelaunch = Pick<
  PullRequest,
  "number" | "headCommit" | "baseBranch" | "createdAt"
> & { headBranch?: string };

// Branches are included when requested, and only for this repository's PRs.
export type LabelledItem = { number: number; headBranch?: string };

// Work the skip role excludes: a PR carrying it, or, naming the open issue
// carrying it, a PR whose closing reference names that issue or the issue's
// run branch, which has no PR number.
export type SkippedWork = {
  number?: number;
  headBranch?: string;
  issue?: number;
};

export type ImplementationHead = Pick<MergeRelaunch, "number"> & {
  headCommit?: string;
  implementedBy?: string;
};

// Work a stop released, which resumes on the same PRs once it is answered. A
// review stopped with its PR ready to merge resumes as review, and one
// stopped at a gate resumes once the gate is cleared.
export type InputResume = {
  since?: string;
  pullRequests: (Pick<PullRequest, "headBranch" | "state" | "createdAt"> &
    ImplementationHead & { crossRepository?: true })[];
  review?: {
    target: MergeRelaunch;
    implementedBy?: string;
    handBacks: number;
    gated: boolean;
  };
};

// An open issue with the title and link the platform returned for it.
export type OpenIssue = Issue & { title: string; url: string };

export function repositoryPlatform(
  connection: ConnectionWithLinkAdditions,
  configuration: PlatformConventions,
  now?: () => Date,
  publication?: Omit<CommentPublication, "tracker">,
) {
  const { labels } = configuration;
  const { issueTracker, pullRequests, access } = connection;
  const path = connection.repository.path;
  // The host constructs one platform per repository pass. Publication uses
  // its own fresh mode comparisons.
  let mode: ReturnType<typeof readContractMode> | undefined;
  const passMode = () => (mode ??= readContractMode(connection));
  const readEvidence = contractEvidence(
    connection,
    configuration.contractResult,
    isRunComment,
  );
  const evidenceIds = (number: number, comments: Comment[], fresh?: true) =>
    readEvidence(number, comments, fresh ? undefined : passMode);
  const continuationObservations = new Map<number, CommentObservation>();
  const reviewObservations = new Map<number, Promise<ImplementationReviews>>();
  let credentialLogin: Promise<string | null> | undefined;
  const comments = issueComments(
    issueTracker,
    configuration,
    evidenceIds,
    now,
    repositoryOwner,
    publication && {
      ...publication,
      tracker: `${connection.repository.host.toLowerCase()}/${path.toLowerCase()}`,
    },
  );
  // An issue as the decision core identifies it: its number in this
  // repository, or `<path>#<n>` in another.
  const id = (linked: IssueReference): IssueId =>
    linked.repository.toLowerCase() === path.toLowerCase()
      ? linked.number
      : `${linked.repository}#${linked.number}`;
  const link = (linked: IssueReference) => ({
    number: id(linked),
    state: linked.state,
  });

  // GitHub's summary can count children hidden from either enumeration.
  // Seam (deferred): sub-issue completeness read through Postern; consumers: 1 (closure); extract at 3.
  async function completeSubIssues(
    number: number,
    children: IssueReference[],
  ): Promise<boolean> {
    const [owner, name] = path.split("/");
    const remaining = new Map(
      children.map(({ repository, number, state }) => [
        `${repository.toLowerCase()}#${number}`,
        state.toUpperCase(),
      ]),
    );
    if (remaining.size !== children.length) return false;

    const cursors = new Set<string>();
    let after: string | null = null;
    for (;;) {
      const { data } = await access.request({
        method: "POST",
        path: "/graphql",
        body: {
          query: `query FactorySubIssueInventory($owner: String!, $name: String!, $number: Int!, $after: String) {
            repository(owner: $owner, name: $name) {
              issue(number: $number) {
                subIssuesSummary { total }
                subIssues(first: 100, after: $after) {
                  totalCount nodes { number state repository { nameWithOwner } }
                  pageInfo { hasNextPage endCursor }
                }
              }
            }
          }`,
          variables: { owner, name, number, after },
        },
      });
      const result = data as {
        errors?: unknown;
        data?: {
          repository?: {
            issue?: {
              subIssuesSummary?: { total?: unknown };
              subIssues?: {
                totalCount?: unknown;
                nodes?: {
                  number?: unknown;
                  state?: unknown;
                  repository?: { nameWithOwner?: unknown };
                }[];
                pageInfo?: { hasNextPage?: unknown; endCursor?: unknown };
              };
            };
          };
        };
      } | null;
      const issue = result?.data?.repository?.issue;
      const page = issue?.subIssues;
      if (
        result?.errors ||
        issue?.subIssuesSummary?.total !== children.length ||
        page?.totalCount !== children.length ||
        !Array.isArray(page.nodes) ||
        page.nodes.length === 0 ||
        typeof page.pageInfo?.hasNextPage !== "boolean"
      )
        return false;

      for (const child of page.nodes) {
        const repository = child?.repository?.nameWithOwner;
        if (typeof repository !== "string" || typeof child.number !== "number")
          return false;
        const key = `${repository.toLowerCase()}#${child.number}`;
        const state = remaining.get(key);
        if (state === undefined || child.state !== state) return false;
        remaining.delete(key);
      }
      if (!page.pageInfo.hasNextPage) return remaining.size === 0;
      const cursor = page.pageInfo.endCursor;
      if (
        remaining.size === 0 ||
        typeof cursor !== "string" ||
        !cursor ||
        cursors.has(cursor)
      )
        return false;
      cursors.add(cursor);
      after = cursor;
    }
  }

  // The login of the repository's owner when that owner is a user, and
  // nothing for an organization or another platform. A read that fails
  // rejects, so nobody is guessed.
  // https://docs.github.com/en/graphql/reference/interfaces#repositoryowner
  let owner: Promise<string | undefined> | undefined;
  function repositoryOwner(): Promise<string | undefined> {
    if (connection.repository.platform !== "github")
      return Promise.resolve(undefined);
    owner ??= (async () => {
      const [login, name] = path.split("/");
      const response = await access.request({
        method: "POST",
        path: "/graphql",
        body: {
          query: `query FactoryRepositoryOwner($owner: String!, $name: String!) {
            repository(owner: $owner, name: $name) { owner { __typename login } }
          }`,
          variables: { owner: login, name },
        },
      });
      const result = response.data as {
        errors?: unknown;
        data?: {
          repository?: { owner?: { __typename?: unknown; login?: unknown } };
        };
      } | null;
      const found = result?.data?.repository?.owner;
      if (
        result?.errors ||
        typeof found?.login !== "string" ||
        !found.login.trim() ||
        (found.__typename !== "User" && found.__typename !== "Organization")
      )
        throw new PlatformError(
          "invalidResponse",
          "The repository's owner could not be read",
        );
      return found.__typename === "User" ? found.login : undefined;
    })().catch((error: unknown) => {
      owner = undefined;
      throw error;
    });
    return owner;
  }

  // The validator's decision on a ready issue, checked against the issue's
  // comments and latest comment deletion, read here, and its other facts, and
  // whether the factory's triage result backs the brief it approved, with the
  // comments when they could be read.
  async function readContractResult(
    issue: Parameters<typeof grantObservation>[1],
    facts: Omit<ContractReadinessFacts, "comments" | "latestDeletion">,
    now: Date,
  ): Promise<{
    unreadable?: true;
    hold: ReadinessHold | null;
    triage: boolean;
    missingReady?: boolean;
    comments?: Comment[];
    grantVerdict?: true;
    readyAt?: string;
  }> {
    const { number } = issue;
    let comments: Comment[] | undefined;
    let grantVerdict: true | undefined;
    let unreadable: true | undefined;
    try {
      comments = await issueTracker.comments(number);
      const posted = readinessVerdict(comments, configuration);
      if (posted.kind === "grant") grantVerdict = true;
      if (posted.kind === "unreadable") unreadable = true;
      if (!issue.labels.includes(labels.ready))
        return {
          grantVerdict,
          unreadable,
          hold: null,
          triage: false,
          comments,
        };
      if (posted.kind === "grant") {
        const verdict = posted.verdict;
        const hold = verdict
          ? grantVerdictReadiness(
              verdict,
              issue,
              facts.labelChanges,
              await grantObservation(
                connection,
                issue,
                comments,
                facts.labelChanges,
                configuration.contractResult.author,
              ),
              labels,
            )
          : {
              reason:
                "is refused: the configured validator's latest v5 verdict is malformed",
              waiting: false,
              retryable: true as const,
            };
        return {
          grantVerdict,
          ...("at" in hold ? { hold: null, readyAt: hold.at } : { hold }),
          triage: false,
          comments,
        };
      }
      const latestDeletion =
        connection.repository.platform === "github"
          ? await latestCommentDeletion(connection, number)
          : undefined;
      const mode = await passMode();
      const snapshot =
        mode.mode === "body"
          ? await bodyContractFacts(
              connection,
              number,
              mode,
              configuration.labels.ready,
              { issue, comments },
            )
          : undefined;
      const sourceFacts = snapshot?.sourceFacts;
      const all = {
        ...facts,
        comments,
        latestDeletion,
        ...(sourceFacts && { body: sourceFacts }),
      };
      const missing = missingReadinessHold(all, configuration, now);
      return {
        unreadable,
        missingReady: missing !== null,
        hold:
          missing ??
          (facts.ready ? contractResultHold(all, configuration) : null),
        triage:
          missing === null &&
          all.ready !== null &&
          triageBacked({ ...all, ready: all.ready }, configuration),
        comments,
      };
    } catch (error) {
      if (
        !(error instanceof PlatformError) &&
        !(error instanceof ContractPublicationHold)
      )
        throw error;
      return {
        grantVerdict,
        unreadable: comments ? unreadable : true,
        hold:
          grantVerdict || facts.ready
            ? {
                reason: `waits: the issue-contract validator's result or trusted history/mode could not be read this pass; restore access and retry${error instanceof ContractPublicationHold ? `: ${error.message}` : ""}`,
                waiting: true,
              }
            : null,
        triage: false,
        comments,
      };
    }
  }

  function tracksContinuation(labels: string[], worked: boolean): boolean {
    const roles = configuration.labels;
    return (
      worked ||
      claimLabels(roles).some((label) => labels.includes(label)) ||
      isStopped(labels, roles)
    );
  }

  // Reuse the pass's comments to recover unfinished work from a released stop.
  async function readContinuation(
    number: number,
    comments?: Comment[],
    readComments = false,
  ): Promise<InputResume | undefined> {
    continuationObservations.delete(number);
    if (!comments && readComments)
      try {
        comments = await issueTracker.comments(number);
      } catch (error) {
        if (!(error instanceof PlatformError)) throw error;
      }
    if (!comments) return;
    try {
      const evidence = await evidenceIds(number, comments);
      continuationObservations.set(number, { comments, evidence });
      return passContinuation(comments, configuration, evidence);
    } catch (error) {
      if (
        !(error instanceof PlatformError) &&
        !(error instanceof ContractPublicationHold)
      )
        throw error;
      return undefined;
    }
  }

  // Whether an open PR is still a draft. Postern's neutral PR port does not
  // report it, so this GitHub fact stays on its authenticated transport.
  async function readDraft(number: number): Promise<boolean> {
    const [owner, name] = path.split("/");
    const response = await access.request({
      method: "POST",
      path: "/graphql",
      body: {
        query: `query FactoryPullRequestDraft($owner: String!, $name: String!, $number: Int!) {
          repository(owner: $owner, name: $name) {
            pullRequest(number: $number) { isDraft }
          }
        }`,
        variables: { owner, name, number },
      },
    });
    const result = response.data as {
      errors?: unknown;
      data?: { repository?: { pullRequest?: { isDraft?: unknown } } };
    } | null;
    const draft = result?.data?.repository?.pullRequest?.isDraft;
    if (result?.errors || typeof draft !== "boolean")
      throw new PlatformError(
        "invalidResponse",
        "Pull request draft state could not be read",
      );
    return draft;
  }

  function actorLookup() {
    const actors = new Map<string, Promise<Actor>>();
    return (account: Account | null): Promise<Actor> => {
      if (account === null) return Promise.resolve({ kind: "unknown" });
      const { login } = account;
      if (account.bot) return Promise.resolve({ kind: "bot", login });
      if (!actors.has(login))
        actors.set(
          login,
          access.role(login).then(
            (role): Actor => ({ kind: "user", login, role }),
            (error) => {
              if (error instanceof PlatformError)
                return { kind: "unreadable", login };
              throw error;
            },
          ),
        );
      return actors.get(login)!;
    };
  }

  // An absent label counts as removed.
  async function remove(issue: number, label: string) {
    try {
      await issueTracker.removeLabel(issue, label);
    } catch (error) {
      if (!(error instanceof PlatformError && error.reason === "notFound"))
        throw error;
    }
  }

  // Adds the new state label before removing the old ones, so a write that
  // fails part way never leaves a claimed issue without a state label for a
  // pass to pick it up again.
  async function transition(
    issue: number,
    step: Transition,
    currentLabels?: string[],
  ) {
    const { add, remove: old } = labelTransition(labels, step);
    if (add !== null) await issueTracker.addLabels(issue, [add]);
    for (const label of old)
      if (step !== "release" || currentLabels?.includes(label) !== false)
        await remove(issue, label);
  }

  async function candidates(
    number: number,
    targets: number[] = [],
  ): Promise<{ found: PullRequest[]; closing: Set<number> }> {
    const closing =
      !targets.includes(number) && pullRequests.capabilities.closingReferences
        ? await pullRequests.closing(number)
        : [];
    const found = new Map(
      [...closing, ...(await pullRequests.byHeadBranch(runBranch(number)))]
        .filter((pr) => targets.includes(pr.number) || !pr.crossRepository)
        .map((pr) => [pr.number, pr]),
    );
    for (const target of targets)
      if (!found.has(target))
        found.set(target, await pullRequests.pullRequest(target));
    return {
      found: [...found.values()],
      closing: new Set(closing.map((pr) => pr.number)),
    };
  }

  async function ownedBy(
    number: number,
    found: PullRequest[],
    targets: number[],
    requireIdentity = false,
  ): Promise<PullRequest[]> {
    const named = (pr: PullRequest) =>
      targets.includes(pr.number) || pr.headBranch === runBranch(number);
    const linked = found.filter((pr) => !named(pr));
    let login: string | null = null;
    if (linked.length) {
      try {
        login = await (credentialLogin ??= readCredentialLogin());
        if (requireIdentity && (!login || linked.some((pr) => !pr.author)))
          throw new Error("the credential or PR author has no readable login");
      } catch (error) {
        if (requireIdentity)
          throw new Error(
            `ownership could not be established for ${linked.map((pr) => `PR #${pr.number}`).join(", ")}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
      }
    }
    return found.filter(
      (pr) =>
        named(pr) ||
        (login !== null &&
          pr.author?.login.toLowerCase() === login.toLowerCase()),
    );
  }

  function state(candidates: PullRequest[]): PullRequestState {
    const states = candidates.map((pr) => pr.state);
    if (states.includes("open")) return "open";
    if (states.includes("merged")) return "merged";
    return states.includes("closed") ? "closed" : "none";
  }

  // The items of one kind carrying `label`. Postern has no
  // label-filtered listing port, so this GitHub fact stays on its
  // authenticated transport, including every page of the labelled set. An
  // incomplete or malformed set never reads as a smaller one. `branches`
  // reads open and closed PRs with their heads; `closedBy` reads open issues
  // with their unmerged closing PRs from this repository, open or closed.
  async function readLabelled(
    operation: string,
    kind: "issues" | "pullRequests",
    label: string,
    subject: string,
    shape: "numbers" | "branches" | "closedBy" = "numbers",
  ): Promise<(LabelledItem & { closedBy?: LabelledItem[] })[]> {
    const [owner, name] = path.split("/");
    const items = new Map<
      number,
      LabelledItem & { closedBy?: LabelledItem[] }
    >();
    const fields = {
      numbers: "",
      branches: "headRefName isCrossRepository",
      closedBy:
        "closedByPullRequestsReferences(first: 100, includeClosedPrs: true) { totalCount nodes { number headRefName isCrossRepository state repository { nameWithOwner } } }",
    }[shape];
    let after: string | null = null;
    const cursors = new Set<string>();
    for (;;) {
      const response = await access.request({
        method: "POST",
        path: "/graphql",
        body: {
          query: `query ${operation}($owner: String!, $name: String!, $label: String!, $after: String) {
              repository(owner: $owner, name: $name) {
                ${kind}(first: 100, after: $after, states: ${shape === "branches" ? "[OPEN, CLOSED]" : "OPEN"}, labels: [$label]) {
                  totalCount
                  nodes { number ${fields} }
                  pageInfo { hasNextPage endCursor }
                }
              }
            }`,
          variables: { owner, name, label, after },
        },
      });
      type PullRequestNode = {
        number?: unknown;
        headRefName?: unknown;
        isCrossRepository?: unknown;
        state?: unknown;
        repository?: { nameWithOwner?: unknown };
      };
      type Page = {
        totalCount?: number;
        nodes?: (PullRequestNode & {
          closedByPullRequestsReferences?: {
            totalCount?: unknown;
            nodes?: PullRequestNode[];
          };
        })[];
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
      };
      const result = response.data as {
        errors?: unknown;
        data?: { repository?: Partial<Record<typeof kind, Page>> };
      } | null;
      const page = result?.data?.repository?.[kind];
      const invalid = () =>
        new PlatformError(
          "invalidResponse",
          `${subject} could not be read completely`,
        );
      const branchItem = (node: PullRequestNode): LabelledItem => {
        const { number, headRefName, isCrossRepository } = node ?? {};
        if (
          !Number.isSafeInteger(number) ||
          (number as number) <= 0 ||
          typeof headRefName !== "string" ||
          headRefName.length === 0 ||
          typeof isCrossRepository !== "boolean"
        )
          throw invalid();
        return {
          number: number as number,
          ...(!isCrossRepository && { headBranch: headRefName }),
        };
      };
      if (
        result?.errors ||
        !page ||
        !Number.isInteger(page.totalCount) ||
        page.totalCount! < 0 ||
        !Array.isArray(page.nodes) ||
        typeof page.pageInfo?.hasNextPage !== "boolean"
      )
        throw invalid();
      for (const node of page.nodes) {
        const number = node?.number;
        if (!Number.isSafeInteger(number) || (number as number) <= 0)
          throw invalid();
        if (shape === "branches") {
          items.set(number as number, branchItem(node));
          continue;
        }
        if (shape === "numbers") {
          items.set(number as number, { number: number as number });
          continue;
        }
        const references = node.closedByPullRequestsReferences;
        if (
          !Array.isArray(references?.nodes) ||
          references.nodes.length !== references.totalCount
        )
          throw invalid();
        items.set(number as number, {
          number: number as number,
          closedBy: references.nodes.flatMap((pr) => {
            const item = branchItem(pr);
            const repository = pr.repository?.nameWithOwner;
            if (typeof repository !== "string" || typeof pr.state !== "string")
              throw invalid();
            return repository.toLowerCase() === path.toLowerCase() &&
              pr.state !== "MERGED"
              ? [item]
              : [];
          }),
        });
      }
      if (!page.pageInfo.hasNextPage) {
        if (items.size !== page.totalCount) throw invalid();
        return [...items.values()].sort((a, b) => a.number - b.number);
      }
      const cursor = page.pageInfo.endCursor;
      if (typeof cursor !== "string" || !cursor || cursors.has(cursor))
        throw invalid();
      cursors.add(cursor);
      after = cursor;
    }
  }

  async function finishResultLabels(issue: number, post: ResultPost) {
    await postResultLabels(issueTracker, issue, post);
    for (const label of post.remove) await remove(issue, label);
  }

  // GraphQL's viewer also identifies an installation token, for which the
  // REST /user endpoint used by Postern's viewer need not be available.
  async function readCredentialLogin(): Promise<string | null> {
    if (connection.repository.platform !== "github")
      return (await access.viewer())?.login ?? null;
    const response = await access.request({
      method: "POST",
      path: "/graphql",
      body: {
        query: "query FactoryFilingAccount { viewer { login __typename } }",
      },
    });
    const result = response.data as {
      errors?: unknown;
      data?: { viewer?: { login?: unknown; __typename?: unknown } };
    } | null;
    const viewer = result?.data?.viewer;
    const login = viewer?.login;
    if (result?.errors || typeof login !== "string" || !login.trim())
      throw new PlatformError(
        "invalidResponse",
        "The GitHub credential's account could not be read",
      );
    // REST pull request authors include the bot suffix omitted by GraphQL.
    return viewer?.__typename === "Bot"
      ? `${login.replace(/\[bot\]$/i, "")}[bot]`
      : login;
  }

  return {
    filingAccount(): Promise<string | null> {
      return (credentialLogin ??= readCredentialLogin());
    },
    // The open PRs carrying the release hold label.
    async readReleaseHold(): Promise<number[]> {
      if (labels.releaseHold === undefined) return [];
      return (
        await readLabelled(
          "FactoryReleaseHold",
          "pullRequests",
          labels.releaseHold,
          "Release hold",
        )
      ).map(({ number }) => number);
    },

    // Include closed unmerged PRs because an answered stop can reopen them.
    // An open skipped issue excludes its run branch and the PRs closing it.
    async readSkippedPullRequests(): Promise<SkippedWork[]> {
      if (labels.skip === undefined) return [];
      const pullRequests = await readLabelled(
        "FactorySkippedPullRequests",
        "pullRequests",
        labels.skip,
        "Skipped pull requests",
        "branches",
      );
      const issues = await readLabelled(
        "FactorySkippedIssues",
        "issues",
        labels.skip,
        "Skipped issues",
        "closedBy",
      );
      return [
        ...pullRequests,
        ...issues.flatMap(({ number: issue, closedBy = [] }) => [
          { headBranch: runBranch(issue), issue },
          ...closedBy.map((pr) => ({ ...pr, issue })),
        ]),
      ];
    },

    // The open issues and PRs carrying the factory hold label. Issues and
    // PRs share one number space.
    async readHold(): Promise<number[]> {
      if (labels.hold === undefined) return [];
      const issues = await readLabelled(
        "FactoryHoldIssues",
        "issues",
        labels.hold,
        "Factory hold",
      );
      const pullRequests = await readLabelled(
        "FactoryHoldPullRequests",
        "pullRequests",
        labels.hold,
        "Factory hold",
      );
      return [
        ...new Set([...issues, ...pullRequests].map(({ number }) => number)),
      ].sort((a, b) => a - b);
    },

    // The open PRs carrying a configured gate label.
    async readGated(): Promise<number[]> {
      const numbers = new Set<number>();
      for (const label of gateLabels(labels))
        for (const { number } of await readLabelled(
          "FactoryGatedPullRequests",
          "pullRequests",
          label,
          "Gated pull requests",
        ))
          numbers.add(number);
      return [...numbers].sort((a, b) => a - b);
    },

    // The labels only the factory writes. An existing label is left as it is.
    async createStateLabels(): Promise<void> {
      const stateLabels = provisioned(labels);
      if (!stateLabels.length) return;
      const existing = new Set(
        (await issueTracker.labels()).map(({ name }) => name.toLowerCase()),
      );
      for (const { role, name, color } of stateLabels) {
        if (existing.has(name.toLowerCase())) continue;
        try {
          await issueTracker.createLabel({
            name,
            color,
            description: `Factory state: ${role}`,
          });
        } catch (error) {
          if (
            !(error instanceof PlatformError && error.reason === "rejected") ||
            !(await issueTracker.labels()).some(
              (label) => label.name.toLowerCase() === name.toLowerCase(),
            )
          )
            throw error;
        }
      }
    },

    // Postern has no PR listing/draft/label port. Read the inventory through
    // its authenticated transport, then each PR and author role through Postern.
    // Include ready PRs too, so an active review survives a draft-state change.
    // A PR a factory run worked on as its own work item may hold a released
    // stop's continuation, which outlives the stop's label.
    async readPullRequests(
      worked: Set<number>,
      number?: number,
    ): Promise<Issue[]> {
      if (connection.repository.platform !== "github") return [];
      const [owner, name] = path.split("/");
      const actor = actorLookup();
      const items: Issue[] = [];
      const cursors = new Set<string>();
      let after: string | null = null;
      const seen = new Set<number>();
      for (;;) {
        const response = await access.request({
          method: "POST",
          path: "/graphql",
          body: {
            query: `query FactoryReviewPullRequests($owner: String!, $name: String!, $after: String) {
            repository(owner: $owner, name: $name) {
              pullRequests(first: 100, after: $after, states: OPEN) {
                totalCount nodes { number isDraft labels(first: 100) { totalCount nodes { name } } }
                pageInfo { hasNextPage endCursor }
              }
            }
          }`,
            variables: { owner, name, after },
          },
        });
        const result = response.data as {
          errors?: unknown;
          data?: {
            repository?: {
              pullRequests?: {
                totalCount: number;
                nodes: {
                  number: number;
                  isDraft: boolean;
                  labels: { totalCount: number; nodes: { name: string }[] };
                }[];
                pageInfo: { hasNextPage: boolean; endCursor: string | null };
              };
            };
          };
        } | null;
        const page = result?.data?.repository?.pullRequests;
        const invalid = () =>
          new PlatformError(
            "invalidResponse",
            "Review PR inventory could not be read completely",
          );
        if (
          result?.errors ||
          !page ||
          !Array.isArray(page.nodes) ||
          !Number.isInteger(page.totalCount) ||
          typeof page.pageInfo?.hasNextPage !== "boolean"
        )
          throw invalid();
        for (const node of page.nodes) {
          if (
            !Number.isSafeInteger(node.number) ||
            node.number <= 0 ||
            typeof node.isDraft !== "boolean" ||
            !Array.isArray(node.labels?.nodes) ||
            node.labels.nodes.length !== node.labels.totalCount ||
            node.labels.nodes.some((label) => typeof label.name !== "string") ||
            seen.has(node.number)
          )
            throw invalid();
          seen.add(node.number);
          if (number !== undefined && node.number !== number) continue;
          const pr = await pullRequests.pullRequest(node.number);
          const prLabels = node.labels.nodes.map((label) => label.name);
          const continuation = await readContinuation(
            pr.number,
            undefined,
            tracksContinuation(prLabels, worked.has(pr.number)),
          );
          items.push({
            number: pr.number,
            createdAt: pr.createdAt,
            labels: prLabels,
            ...(continuation && { continuation }),
            author: await actor(pr.author),
            pullRequest: {
              target: {
                number: pr.number,
                headCommit: pr.headCommit,
                baseBranch: pr.baseBranch,
                createdAt: pr.createdAt,
                ...(!pr.crossRepository && { headBranch: pr.headBranch }),
              },
              draft: node.isDraft,
            },
            ready: null,
            editedAt: null,
            contractHold: null,
            nativeParent: null,
            latestLink: null,
            linkAdditions: null,
            subIssues: [],
            blockedBy: [],
          });
        }
        if (!page.pageInfo.hasNextPage) {
          if (seen.size !== page.totalCount) throw invalid();
          return items;
        }
        const cursor = page.pageInfo.endCursor;
        if (!cursor || cursors.has(cursor)) throw invalid();
        cursors.add(cursor);
        after = cursor;
      }
    },

    // Returns a ready PR to draft through the authenticated transport, since
    // Postern has no draft port. Postern's PR read supplies its node ID.
    // https://docs.github.com/en/graphql/reference/mutations#convertpullrequesttodraft
    async returnToDraft(number: number): Promise<void> {
      const { nodeId } = await pullRequests.pullRequest(number);
      if (!nodeId)
        throw new PlatformError(
          "invalidResponse",
          "Pull request node ID could not be read",
        );
      const response = await access.request({
        method: "POST",
        path: "/graphql",
        body: {
          query: `mutation FactoryPullRequestToDraft($id: ID!) {
            convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } }
          }`,
          variables: { id: nodeId },
        },
      });
      const result = response.data as {
        errors?: unknown;
        data?: {
          convertPullRequestToDraft?: { pullRequest?: { isDraft?: unknown } };
        };
      } | null;
      if (
        result?.errors ||
        result?.data?.convertPullRequestToDraft?.pullRequest?.isDraft !== true
      )
        throw new PlatformError(
          "invalidResponse",
          "Pull request could not be returned to draft",
        );
    },

    // The repository's open issues. The role of each ready label's latest
    // actor is read once per account per call, which a pass makes once. A
    // time the platform doesn't offer is null, never invented.
    async readIssues(
      now = new Date(),
      worked = new Set<number>(),
      number?: number,
    ): Promise<OpenIssue[]> {
      const { capabilities } = issueTracker;
      const actor = actorLookup();
      const issues: OpenIssue[] = [];
      const current =
        number === undefined
          ? await issueTracker.issues()
          : [await issueTracker.issue(number)].filter(
              ({ state }) => state === "open",
            );
      for (const issue of current) {
        const triggers = labels.triage !== undefined;
        // Changes arrive in platform order, so the last match is the latest.
        // Carried history also suppresses old triggers after label removal.
        const changes =
          (triggers && labels.carried) ||
          configured(labels, (role) => role.applied).some((label) =>
            issue.labels.includes(label),
          )
            ? await issueTracker.labelChanges(issue.number)
            : [];
        const latest = (label: string | undefined) =>
          label !== undefined && issue.labels.includes(label)
            ? changes.findLast(
                (change) => change.action === "added" && change.label === label,
              )
            : undefined;
        let ready = latest(labels.ready);
        const triage = latest(labels.triage);
        const reporter = latest(labels.reporter);
        const carried = labels.carried
          ? changes.findLast(
              (change) =>
                change.action === "added" && change.label === labels.carried,
            )
          : undefined;
        const contract =
          issue.labels.includes(labels.ready) ||
          tracksContinuation(issue.labels, worked.has(issue.number))
            ? await readContractResult(
                issue,
                {
                  ready: ready ?? null,
                  labelChanges: changes,
                  bodyEditTime: capabilities.bodyEditTime
                    ? issue.bodyEditTime
                    : undefined,
                },
                now,
              )
            : null;
        // An older application cannot authorize while the approved re-add is
        // missing. Its actor and parent timings do not describe that event.
        if (contract?.missingReady) ready = undefined;
        const author =
          triggers && !contract?.grantVerdict
            ? await actor(issue.author)
            : undefined;
        const replies = reporter
          ? (contract?.comments ?? (await issueTracker.comments(issue.number)))
          : [];
        const authorReply =
          replies
            .filter(
              (comment) =>
                issue.author &&
                comment.author &&
                comment.author.login.toLowerCase() ===
                  issue.author.login.toLowerCase() &&
                !comment.author.bot &&
                Date.parse(comment.createdAt) > Date.parse(reporter!.time),
            )
            .map((comment) => comment.createdAt)
            .sort()
            .at(-1) ?? null;
        const readyActor =
          ready && !contract?.grantVerdict
            ? await actor(ready.actor)
            : undefined;
        const continuation = await readContinuation(
          issue.number,
          contract?.comments ?? (reporter ? replies : undefined),
        );
        const subIssuesComplete =
          connection.repository.platform === "github" &&
          capabilities.nativeParent &&
          issue.labels.includes(labels.ready) &&
          issue.subIssues.length > 0 &&
          (await completeSubIssues(issue.number, issue.subIssues).catch(
            (error) => {
              if (
                !(error instanceof PlatformError) ||
                ["rateLimited", "unauthenticated", "forbidden"].includes(
                  error.reason,
                )
              )
                throw error;
              return false;
            },
          ));
        issues.push({
          number: issue.number,
          title: issue.title,
          url: issue.url,
          createdAt: issue.createdAt,
          ...(carried && { carriedAt: carried.time }),
          ...(author && { author, filingRun: filingRun(issue) }),
          ...(reporter && {
            reporter: {
              at: reporter.time,
              actor: await actor(reporter.actor),
            },
            authorReply,
          }),
          labels: issue.labels,
          ...(continuation && { continuation }),
          ...(contract?.grantVerdict && { grantVerdict: true as const }),
          ...(contract?.unreadable && { contractUnreadable: true as const }),
          ready: contract?.readyAt
            ? { at: contract.readyAt, verdict: true }
            : ready && readyActor
              ? {
                  at: ready.time,
                  actor: readyActor,
                  ...(contract?.triage && { triage: true as const }),
                }
              : null,
          ...(triage && {
            triage: { at: triage.time, actor: await actor(triage.actor) },
          }),
          editedAt: capabilities.bodyEditTime ? issue.bodyEditTime : null,
          contractHold: contract?.hold ?? null,
          nativeParent: issue.parent && id(issue.parent),
          ...(issue.parent && { nativeParentState: issue.parent.state }),
          // The platform reports when the latest sub-issue was linked, not
          // which.
          latestLink:
            capabilities.linkTime && issue.linkTime !== null
              ? { ticket: null, at: issue.linkTime }
              : null,
          linkAdditions:
            (contract?.readyAt || (ready && !contract?.grantVerdict)) &&
            issue.subIssues.length > 0 &&
            capabilities.subIssueLinkAdditions
              ? await Promise.all(
                  (await issueTracker.subIssueLinkAdditions(issue.number)).map(
                    async (addition) => ({
                      ticket:
                        addition.subIssue === null
                          ? null
                          : id(addition.subIssue),
                      at: addition.time,
                      actor: await actor(addition.actor),
                    }),
                  ),
                )
              : null,
          subIssues: issue.subIssues.map(link),
          ...(subIssuesComplete && { subIssuesComplete: true as const }),
          blockedBy: issue.blockedBy.map(link),
        });
      }
      return issues;
    },

    async refreshIssue(issue: Issue, now: Date): Promise<Issue | undefined> {
      if (issue.pullRequest)
        return (await this.readPullRequests(new Set(), issue.number)).find(
          ({ number }) => number === issue.number,
        );
      const worked = new Set(issue.continuation ? [issue.number] : []);
      return (await this.readIssues(now, worked, issue.number))[0];
    },

    // Closed, unmerged PRs remain candidates because implement can reopen
    // them. Review history belongs to the PR even after its branch changes.
    async implementationPullRequests(
      issue: number,
      targets: number[],
    ): Promise<number[]> {
      const { found } = await candidates(issue, targets);
      return (
        await ownedBy(
          issue,
          found.filter(
            (pr) => pr.state !== "merged" && Number.isInteger(pr.number),
          ),
          targets,
          true,
        )
      ).map(({ number }) => number);
    },

    implementationReviews(number: number): Promise<ImplementationReviews> {
      let observation = reviewObservations.get(number);
      if (!observation) {
        observation = pullRequests.reviews(number).then(implementationReviews);
        reviewObservations.set(number, observation);
      }
      return observation;
    },

    // A run's pull request is one from this repository, not a fork, that
    // closes its issue or comes from the run's branch. Owned open PRs count
    // regardless of creation time; `since` still bounds all other candidates
    // except an explicit review target. Issue closure is observed separately. A
    // closing reference is observation, not delivery authorization. Only
    // the run branch or the supplied connection's verified identity owns a PR.
    // With `draft`, the owned open PR also says whether it is a draft.
    async pullRequestObservation(
      number: number,
      since?: string,
      draft = false,
      target?: number,
    ): Promise<{
      state: PullRequestState;
      closesIssue?: true;
      pullRequests: InputResume["pullRequests"];
      ownedPullRequests: number[];
      mergeCandidate?: MergeRelaunch & { draft?: true };
    }> {
      const targets = target === undefined ? [] : [target];
      const { found: all, closing } = await candidates(number, targets);
      const open = all.filter((pr) => pr.state === "open");
      const owned = await ownedBy(number, open, targets);
      const found = all.filter(
        (pr) =>
          pr.number === target ||
          since === undefined ||
          Date.parse(pr.createdAt) >= Date.parse(since) ||
          owned.includes(pr),
      );
      const pr =
        owned.find((pr) => pr.number === target) ??
        (target === undefined && owned.length === 1 ? owned[0] : undefined);
      return {
        state: state(found),
        ownedPullRequests: owned.map((pr) => pr.number),
        pullRequests: found
          .filter((pr) => typeof pr.number === "number")
          .map(
            ({
              number,
              headBranch,
              headCommit,
              state,
              createdAt,
              crossRepository,
            }) => ({
              number,
              headBranch,
              headCommit,
              state,
              createdAt,
              ...(crossRepository && { crossRepository: true as const }),
            }),
          ),
        ...(state(found) === "merged" &&
          found.some(
            (pr) => pr.state === "merged" && closing.has(pr.number),
          ) && { closesIssue: true as const }),
        ...(pr && {
          mergeCandidate: {
            number: pr.number,
            headCommit: pr.headCommit,
            baseBranch: pr.baseBranch,
            createdAt: pr.createdAt,
            ...(!pr.crossRepository && { headBranch: pr.headBranch }),
            ...(draft && (await readDraft(pr.number)) && { draft: true }),
          },
        }),
      };
    },

    // Closed issues carrying any active state label, including questions
    // whose claims were already released.
    async readClosedClaims(): Promise<number[]> {
      const numbers = new Set<number>();
      for (const label of claimLabels(labels))
        for (const { number } of await issueTracker.issues({
          state: "closed",
          label,
        }))
          numbers.add(number);
      return [...numbers].sort((a, b) => a - b);
    },

    // The factory's state label writes. A claim ends without whichever of
    // its running and paused labels it carries, and a closed issue also
    // without a pending question's.
    transition,
    removeIssueLabel: remove,

    async complete(issue: number) {
      // Clear failure before closure: closed-claim reconciliation can finish
      // active-label cleanup after a partial write without a failed-label sweep.
      await transition(issue, "complete");
      await issueTracker.closeIssue(issue);
      await transition(issue, "closed");
    },

    async reconcileHolds(
      issue: number,
      holds: Parameters<typeof comments.reconcileHolds>[1],
      projectStop?: Parameters<typeof comments.reconcileHolds>[2],
      useObservation = true,
    ) {
      try {
        await comments.reconcileHolds(
          issue,
          holds,
          projectStop,
          useObservation ? continuationObservations.get(issue) : undefined,
          useObservation ? undefined : true,
        );
      } finally {
        continuationObservations.delete(issue);
      }
    },

    // The run, action and parent-close comments' one writer.
    comments,
    finishResultLabels,
    postLegacyResult(issue: number, post: ResultPost) {
      if ([...post.comment].length > issueCommentLimit)
        throw new CommentPublicationHold(
          "The contained legacy result exceeds 65,536 characters",
        );
      return postResultComment(issueTracker, issue, post);
    },

    // A run result's comment, then its labels, so readiness a triage result
    // applies finds its brief. Resolves the comment's link.
    async postResult(
      issue: number,
      post: ResultPost,
      progress?: PublicationProgress,
    ): Promise<string | null> {
      if (post.triage) {
        if (!progress)
          throw new Error("Triage publication requires durable host progress");
        const published = await publishContract(
          connection,
          configuration,
          issue,
          post,
          progress,
        );
        if (published !== undefined) return published;
      }
      const link = await postResultComment(issueTracker, issue, post);
      await finishResultLabels(issue, post);
      return link;
    },

    // The platform's default close reason, completed on GitHub.
    async close(issue: number, tickets: IssueId[]) {
      await comments.close(issue, tickets);
      await issueTracker.closeIssue(issue);
    },
  };
}

export type RepositoryPlatform = ReturnType<typeof repositoryPlatform>;
