// The repository's issue-contract validator decides whether readiness is bound
// to an issue's implementation contract, and posts that decision on the issue.
// This module reads the posted result and checks it against platform facts.
// Before prepared publication it delegates candidate assessment to Canon.
// Exact observation reads arrive through Postern.
// Repo Canon installs JavaScript without TypeScript declarations.
// prettier-ignore
// @ts-expect-error The installed reader owns v3 and v4 validation.
import { decideIssueContract, issueContractResult, resolveSeamsBoundary, reviewResultFormat, seamsResultFormat } from "../vendor/repo-canon/validate-issue-contract.mjs";
// prettier-ignore
// @ts-expect-error Canon's installed Markdown reader has no TypeScript declarations.
import { markdownInlineText, markdownTokenSpans } from "../operations/lib/rendered-markdown.mjs";
import type {
  Comment,
  LabelChange,
  ConnectionWithLinkAdditions,
  Issue,
} from "@lutzseverino/postern";
import {
  bodyResultFormat,
  bodyRevision,
  ContractPublicationHold,
  ContractPublicationStop,
  hold,
  contractObservation,
  latestCommentDeletion,
  digest,
  hash,
  markedRun,
  observationComments,
  readAttestation,
  readContractMode,
  same,
  sameLogin,
  sourceEdits,
  text,
  validBodySource,
  validEdit,
  type Association,
  type BodySource,
  type ContractMode,
  type Edit,
} from "./contract-protocol.ts";
import {
  grantResultFormat,
  grantObservation,
  currentGrantObservation,
  currentGrantSource,
  matchingGrantApplication,
  isGrantVerdict,
  type GrantVerdict,
} from "./contract-result-v5.ts";
import type {
  FactoryConfiguration,
  PlatformConventions,
} from "./factory-configuration.ts";
import { configured } from "./label-roles.ts";
import type { ReadinessHold } from "./readiness.ts";
import { isFactoryComment } from "./run-comment.ts";
import { silentWaitMilliseconds, silentWaitMinutes } from "./wait.ts";

// The legacy result format; bodyResultFormat names the supported v2 wire.
// V3 and v4 are validated by Canon, then read under their base format below.
// Any other format, including a line without one, holds the issue.
export const resultFormat = "repo-canon/issue-contract-state/v1";

// One issue's platform facts. A time the platform does not report is
// undefined, which differs from null: never edited, or never deleted.
export type ContractFacts = {
  comments: Comment[];
  labelChanges: LabelChange[];
  // The latest event that applied the ready label.
  ready: LabelChange;
  bodyEditTime: string | null | undefined;
  latestDeletion: string | null | undefined;
  body?: {
    issue: Issue;
    mode: ContractMode;
    observation: string;
    edits: Record<string, Edit>;
  };
};

export type ContractReadinessFacts = Omit<ContractFacts, "ready"> & {
  ready: LabelChange | null;
};

// A result's fields the factory reads; any may be missing or malformed.
type Result = {
  format?: unknown;
  status?: unknown;
  source?: unknown;
  label?: unknown;
  reviewEventId?: unknown;
  revision?: unknown;
};

export type BodyResult = {
  format: typeof bodyResultFormat;
  status: "approved" | "awaiting-review" | "needs-attention" | "no-contract";
  kind: string;
  revision: string | null;
  source:
    | BodySource
    | { type: "issue-body"; editedAt: string | null }
    | { type: "comment"; id: string; editedAt: string | null }
    | null;
  label: string | null;
  reviewEventId: string | null;
  publishedAt: string | null;
  selection: {
    mode: "body";
    cutoff: { id: string; release: string; sha: string; epoch: string } | null;
    state: "eligible" | "migrated" | "held" | "native";
    reason: string | null;
  };
  factoryTriage: Association | null;
  observation: string;
};

const nullableText = (value: unknown) =>
  value === null || typeof value === "string";

// Supply the factory lead on a bare heading. Canon's Markdown reader handles
// the opening block and Canon still validates the exact framed candidate.
export function preparedBriefFrame(comment: string): string {
  const opening = markdownTokenSpans(comment).find(
    ({ token }: { token: { type: string } }) => token.type !== "space",
  )?.token;
  return opening?.type === "heading" &&
    markdownInlineText(opening.tokens)
      .replace(/[*_`]/g, "")
      .replace(/[ \t]+/g, " ")
      .trim()
      .toLowerCase() === "agent brief"
    ? `✅ **Brief ready**\n\n${comment}`
    : comment;
}

// The hypothetical comment's edit identity is local to this structural check.
// The posted notice must still authenticate the real comment after publication.
export async function assessPreparedCandidate(
  connection: ConnectionWithLinkAdditions,
  configuration: PlatformConventions,
  number: number,
  body: string,
  comments: Comment[],
): Promise<void> {
  const tracker = connection.issueTracker;
  const [issue, changes, labels, seamsBoundary] = await Promise.all([
    tracker.issue(number),
    tracker.labelChanges(number),
    tracker.labels(),
    preparedSeamsBoundary(connection),
  ]);
  const candidateId = String(
    comments.reduce((last, comment) => Math.max(last, comment.id), 0) + 1,
  );
  const validatorLogin = configuration.contractResult.author;
  const actor = configuration.triageResult
    ? { login: configuration.triageResult.author, bot: null }
    : null;
  const decision = decideIssueContract({
    repository: connection.repository.path,
    validatorLogin,
    issue: {
      ...issue,
      node_id: issue.nodeId,
      user: issue.author,
      created_at: issue.createdAt,
    },
    comments: [
      ...comments.map((comment) => ({
        ...comment,
        node_id: comment.nodeId,
        user: comment.author,
        created_at: comment.createdAt,
        updated_at: comment.updatedAt,
      })),
      { id: candidateId, body, user: actor },
    ],
    event: { kind: "commentCreated", actor },
    parent: issue.parent,
    blockedBy: issue.blockedBy,
    sourceEdits: {
      [candidateId]: { id: `created:${candidateId}`, editedAt: null },
    },
    bodyRevision: {
      id: issue.nodeId ?? issue.id,
      lastEditedAt: issue.bodyEditTime,
    },
    issueEvents: changes.map((change) => ({
      id: change.id,
      event: change.action === "added" ? "labeled" : "unlabeled",
      label: { name: change.label },
      actor: change.actor,
      created_at: change.time,
    })),
    repositoryLabels: labels.map(({ name }) => name),
    permissions: {},
    triageResult: configuration.triageResult,
    seamsBoundary,
  });
  if (!candidateSelected(decision.feedback?.body, validatorLogin, candidateId))
    hold(
      `Prepared Agent Brief did not pass Canon's candidate check: ${decision.message}`,
    );
}

function candidateSelected(
  feedback: string | undefined,
  validatorLogin: string,
  candidateId: string,
): boolean {
  if (!feedback) return false;
  const line = resultLine(feedback, "repo-canon:issue-contract-state");
  if (!line) return false;
  let state: unknown;
  try {
    state = JSON.parse(line);
  } catch {
    return false;
  }
  // This notice is produced in process from the hypothetical snapshot.
  // Only selection and structure are meaningful without a live observation.
  if (record(state) && state.format === grantResultFormat) {
    const { contract } = state;
    return (
      record(contract) &&
      contract.status === "valid" &&
      record(contract.source) &&
      contract.source.type === "comment" &&
      contract.source.id === candidateId
    );
  }
  const { state: legacy } = issueContractResult(
    [{ body: feedback, user: { login: validatorLogin } }],
    validatorLogin,
  );
  return (
    ["awaiting-review", "approved"].includes(legacy?.status) &&
    legacy.source?.type === "comment" &&
    legacy.source.id === candidateId
  );
}

async function preparedSeamsBoundary(
  connection: ConnectionWithLinkAdditions,
): Promise<unknown> {
  // Canon wraps lookup failures in its release diagnostic. Keep the original
  // transport failure available to the host's repository-wide error policy.
  let transportFailure: { error: unknown } | undefined;
  try {
    return await resolveSeamsBoundary({
      ...connection,
      access: {
        ...connection.access,
        async request(input: Parameters<typeof connection.access.request>[0]) {
          try {
            return await connection.access.request(input);
          } catch (error) {
            transportFailure = { error };
            throw error;
          }
        },
      },
    });
  } catch (error) {
    if (transportFailure) throw transportFailure.error;
    return hold(error instanceof Error ? error.message : String(error));
  }
}

export function requirePreparedProtocol(
  comments: Comment[],
  configuration: PlatformConventions,
) {
  const posted = latestResult(comments, configuration.contractResult);
  // Prepared intake deliberately has no result until a contract is published.
  if (!posted) return null;
  let result;
  try {
    result = readResult(posted, comments);
  } catch {
    return hold("Prepared validator protocol evidence is unreadable");
  }
  if (isGrantVerdict(result) && result.selection === null)
    return {
      result: grantNotice(result),
      comment: posted.comment,
      verdict: result,
    };
  if (!record(result) || result.format !== resultFormat)
    return hold(
      "Prepared publication requires a supported prepared validator protocol; unknown or body-mode results must be resolved before publishing",
    );
  return { result, comment: posted.comment };
}

// Authenticate the validator's selected revision against the immutable comment,
// without selecting a contract or interpreting its Markdown. Only a notice
// evaluated in a later second than the brief decides, by its source first and
// then its status: another source stops publication, no source or a status
// that grants no review holds it visibly, and anything earlier still waits.
export function preparedContractNotice(
  comments: Comment[],
  configuration: PlatformConventions,
  evidence: Comment,
  freshGrant?: GrantVerdict,
) {
  const posted = requirePreparedProtocol(comments, configuration);
  if (!posted || (posted.verdict && !same(posted.verdict, freshGrant)))
    return null;
  return preparedNoticeForEvidence(posted, evidence);
}

// The replacement must have a valid notice of its own. For posted evidence,
// authenticate its edit and check the replacement against the current issue.
export async function preparedReplacementNotice(
  connection: ConnectionWithLinkAdditions,
  configuration: PlatformConventions,
  number: number,
  comments: Comment[],
  prior:
    | { after: number }
    | { editedEvidence: (replacement: Comment) => Promise<string | null> },
) {
  const posted = requirePreparedProtocol(comments, configuration);
  const source = posted?.result.source;
  if (
    !posted ||
    !record(source) ||
    source.type !== "comment" ||
    typeof source.id !== "string" ||
    ("editedEvidence" in prior &&
      posted.result.kind !== "triaged Agent Brief") ||
    (posted.result.status !== "awaiting-review" &&
      posted.result.status !== "approved")
  )
    return null;
  const replacement = comments.find(
    (comment) =>
      (!("after" in prior) || comment.id > prior.after) &&
      String(comment.id) === source.id,
  );
  if (!replacement) return null;
  const notice = preparedNoticeForEvidence(posted, replacement);
  if (!notice) return null;
  const evaluatedAt = Date.parse(String(posted.result.evaluatedAt));
  if ("editedEvidence" in prior) {
    const editedAt = await prior.editedEvidence(replacement);
    if (!editedAt || !(evaluatedAt > Date.parse(editedAt))) return null;
  }
  if (posted.verdict) {
    const grant = await currentGrantNotice(
      connection,
      configuration,
      number,
      comments,
    );
    if (!grant?.current) return null;
  } else if ("editedEvidence" in prior) {
    const tracker = connection.issueTracker;
    const [issue, labelChanges, latestDeletion, edits] = await Promise.all([
      tracker.issue(number),
      tracker.labelChanges(number),
      latestCommentDeletion(connection, number),
      sourceEdits(connection, [replacement.nodeId]),
    ]);
    const updatedAt =
      edits[replacement.nodeId!].editedAt ?? replacement.createdAt;
    if (
      updatedAt !== replacement.updatedAt ||
      !(evaluatedAt > Date.parse(updatedAt)) ||
      !legacyNoticeCurrent(
        {
          comments,
          bodyEditTime: issue.bodyEditTime,
          latestDeletion,
          // Canon can remove a superseded grant while writing this notice.
          labelChanges: labelChanges.filter(
            (change) =>
              !(
                change.label === configuration.labels.ready &&
                change.action === "removed" &&
                sameLogin(
                  change.actor?.login,
                  configuration.contractResult.author,
                )
              ),
          ),
        },
        configuration.labels,
        posted.comment,
        source.id,
        evaluatedAt,
        { includeEvaluationSecond: true },
      )
    )
      return null;
  }
  // Both protocol checks rely on the same discussion used to find the notice.
  if (
    "editedEvidence" in prior &&
    !same(comments, await connection.issueTracker.comments(number))
  )
    return null;
  return notice;
}

function preparedNoticeForEvidence(
  posted: NonNullable<ReturnType<typeof requirePreparedProtocol>>,
  evidence: Comment,
) {
  const { result } = posted;
  const second = (time: unknown) =>
    typeof time === "string" ? Math.floor(Date.parse(time) / 1000) : NaN;
  if (!(second(result.evaluatedAt) > second(evidence.createdAt))) return null;
  const status = String(result.status);
  const notice = `[the configured validator's notice](${posted.comment.url})`;
  if (result.source === null)
    throw new ContractPublicationHold(
      `${notice}, evaluated after the published brief, is ${status} and selects no contract source${repair(status)}`,
    );
  if (!record(result.source))
    return hold("The configured validator's notice names an unreadable source");
  if (
    result.source.type !== "comment" ||
    result.source.id !== String(evidence.id)
  )
    throw new ContractPublicationStop(
      `${notice}, evaluated after the published brief, is ${status} and selects another contract source; publication requests no readiness`,
    );
  // Canon cannot know its first notice's own write time in advance.
  const publishedAt = result.publishedAt ?? posted.comment.updatedAt;
  if (
    !posted.verdict &&
    (!text(result.kind) ||
      !same(result.source, {
        type: "comment",
        id: String(evidence.id),
        editedAt: evidence.updatedAt,
      }) ||
      result.revision !== commentRevision(evidence, result.kind))
  )
    return null;
  // A completed evaluation of this exact brief that grants no review holds
  // until a later notice selecting the brief permits readiness.
  if (!["awaiting-review", "approved"].includes(status))
    throw new ContractPublicationHold(
      `${notice} for the published brief is ${status} and permits no readiness request${repair(status)}`,
    );
  if (
    typeof publishedAt !== "string" ||
    !Number.isFinite(Date.parse(publishedAt))
  )
    return null;
  return { ...posted, publishedAt };
}

// What a person does about a held notice; the factory never reads its repair.
const repair = (status: string) =>
  status === "needs-attention"
    ? "; make the repair the linked notice lists, and a later notice selecting the brief publishes the retained result"
    : "; a later notice selecting the brief publishes the retained result";

function commentRevision(comment: Comment, kind: unknown): string {
  return digest(
    JSON.stringify({
      format: "repo-canon/issue-contract-revision/v1",
      kind,
      source: {
        type: "comment",
        id: comment.nodeId,
        editedAt: comment.updatedAt,
      },
      body: comment.body,
    }),
  );
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const fields = (
  value: unknown,
  required: string[],
  optional: string[] = [],
): value is Record<string, unknown> =>
  record(value) &&
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => [...required, ...optional].includes(key));
function validSource(value: unknown): boolean {
  if (value === null) return true;
  if (!record(value) || !nullableText(value.editedAt)) return false;
  return value.type === "comment"
    ? fields(value, ["type", "id", "editedAt"]) &&
        typeof value.id === "string" &&
        /^\d+$/.test(value.id)
    : value.type === "issue-body" &&
        fields(value, ["type", "editedAt"], ["editId"]) &&
        (value.editId === undefined || text(value.editId));
}
function validAssociation(
  value: unknown,
  result: Record<string, unknown>,
): boolean {
  if (value === null) return true;
  return (
    fields(value, ["run", "revision", "source", "attestation", "intake"]) &&
    text(value.run) &&
    value.revision === result.revision &&
    same(value.source, result.source) &&
    validBodySource(value.source) &&
    fields(value.attestation, ["id", "revision", "edit"]) &&
    text(value.attestation.id) &&
    hash(value.attestation.revision) &&
    validEdit(value.attestation.edit) &&
    fields(value.intake, ["author", "writerRun"]) &&
    text(value.intake.author) &&
    (value.intake.writerRun === null || text(value.intake.writerRun))
  );
}
function validBodyResult(value: unknown): value is BodyResult {
  const nullable = [
    "label",
    "reviewer",
    "reviewEventId",
    "evaluatedAt",
    "observedEventId",
    "sourceInvalidation",
    "publishedAt",
    "rejectionReason",
    "rejectedCreationLabel",
  ];
  if (
    !fields(value, [
      "format",
      "status",
      "kind",
      "revision",
      "source",
      "event",
      "selection",
      "factoryTriage",
      "observation",
      ...nullable,
    ])
  )
    return false;
  if (
    value.format !== bodyResultFormat ||
    typeof value.status !== "string" ||
    !["approved", "awaiting-review", "needs-attention", "no-contract"].includes(
      value.status,
    ) ||
    typeof value.kind !== "string" ||
    !(value.revision === null || hash(value.revision)) ||
    !validSource(value.source) ||
    !nullable.every((key) => nullableText(value[key])) ||
    !hash(value.observation)
  )
    return false;
  if (
    !fields(value.event, ["kind", "actor", "label", "commentId"]) ||
    !Object.values(value.event).every(nullableText)
  )
    return false;
  const selection = value.selection;
  if (
    !fields(selection, ["mode", "cutoff", "state", "reason"]) ||
    selection.mode !== "body" ||
    typeof selection.state !== "string" ||
    !["eligible", "migrated", "held", "native"].includes(selection.state) ||
    !nullableText(selection.reason)
  )
    return false;
  const cutoff = selection.cutoff;
  if (cutoff === null) {
    if (selection.state !== "held") return false;
  } else if (
    !fields(cutoff, ["id", "release", "sha", "epoch"]) ||
    typeof cutoff.id !== "string" ||
    !/^[a-f0-9]{40}$/.test(cutoff.id) ||
    typeof cutoff.sha !== "string" ||
    !/^[a-f0-9]{40}$/.test(cutoff.sha) ||
    !text(cutoff.release) ||
    typeof cutoff.epoch !== "string" ||
    !Number.isFinite(Date.parse(cutoff.epoch))
  )
    return false;
  if (selection.state === "migrated" && !validBodySource(value.source))
    return false;
  if (
    value.status === "approved" &&
    (!hash(value.revision) ||
      !value.source ||
      !text(value.label) ||
      !text(value.reviewer) ||
      !text(value.reviewEventId))
  )
    return false;
  return validAssociation(value.factoryTriage, value);
}

// Re-read a coherent platform snapshot. No Markdown selection takes place here.
export async function bodyContractFacts(
  connection: ConnectionWithLinkAdditions,
  number: number,
  mode: ContractMode,
  readyLabel = "state:ready",
  snapshot?: { issue: Issue; comments: Comment[] },
) {
  const issue =
    snapshot?.issue ?? (await connection.issueTracker.issue(number));
  const comments =
    snapshot?.comments ?? (await connection.issueTracker.comments(number));
  const changes = await connection.issueTracker.labelChanges(number);
  const edits = await sourceEdits(connection, [
    issue.nodeId,
    ...observationComments(comments).map((c) => c.nodeId),
  ]);
  return {
    comments,
    changes,
    sourceFacts: {
      issue,
      mode,
      edits,
      observation: contractObservation(
        issue,
        comments,
        changes,
        edits,
        readyLabel,
      ),
    },
  };
}

export async function currentBodyDecision(
  connection: ConnectionWithLinkAdditions,
  configuration: PlatformConventions,
  number: number,
  mode: ContractMode,
  allowHeld = false,
) {
  if (mode.mode !== "body" || !same(await readContractMode(connection), mode))
    return null;
  const issue = await connection.issueTracker.issue(number);
  const comments = await connection.issueTracker.comments(number);
  const v5 = await currentGrantNotice(
    connection,
    configuration,
    number,
    comments,
    issue,
  );
  if (v5) {
    const { verdict, comment, current, application } = v5;
    if (
      !current ||
      !verdict.selection ||
      verdict.selection.cutoff?.id !== mode.cutoff ||
      (!allowHeld && verdict.selection.state === "held")
    )
      return null;
    const notice = grantNotice(verdict, application !== null);
    return {
      comment,
      grantVerdict: true as const,
      result: {
        ...notice,
        factoryTriage: verdict.factoryTriage as Association | null,
      },
    };
  }
  const facts = await bodyContractFacts(
    connection,
    number,
    mode,
    configuration.labels.ready,
    { issue, comments },
  );
  const posted = latestResult(facts.comments, configuration.contractResult);
  if (!posted) return null;
  let result: Result;
  try {
    result = readResult(posted, facts.comments);
  } catch {
    return hold("The body-mode validator result is unreadable");
  }
  if (!result || result.format !== bodyResultFormat || !validBodyResult(result))
    return hold(
      "Body mode requires a supported well-formed v2 validator result; update/re-evaluate the compatible validator",
    );
  if (
    result.observation !== facts.sourceFacts.observation ||
    result.selection.cutoff?.id !== mode.cutoff ||
    (!allowHeld && result.selection.state === "held")
  )
    return null;
  return { result, comment: posted.comment, facts };
}

// Why the validator's latest result does not let the ready label count, or
// null when it does. A result older than any change to the issue waits for the
// validator's next result, since the validator evaluates every comment, edit
// and label event. The factory's own hold, run and action comments and its
// writes of the labels its configuration names, other than the ready label,
// are not changes the validator's decision on an open issue reads.
export function contractResultHold(
  facts: ContractReadinessFacts,
  configuration: Pick<FactoryConfiguration, "labels" | "contractResult">,
): ReadinessHold | null {
  const { labels, contractResult } = configuration;
  const { ready } = facts;
  const author = `@${contractResult.author}`;
  const refuse = (detail: string, action: string): ReadinessHold => ({
    reason: `is refused: ${detail}; ${action}`,
    waiting: false,
  });
  const reapply = `remove and re-apply ${labels.ready} once the issue-contract validator has evaluated the issue`;
  const unreadable = refuse(
    `the latest contract result from ${author} is unreadable`,
    reapply,
  );

  const posted = latestResult(facts.comments, contractResult);
  if (!posted)
    return refuse(
      `no contract result from ${author} was found on the issue`,
      reapply,
    );
  let result: Result;
  try {
    result = readResult(posted, facts.comments);
  } catch {
    return unreadable;
  }
  if (typeof result !== "object" || result === null || Array.isArray(result))
    return unreadable;
  if (result.format !== resultFormat && result.format !== bodyResultFormat)
    return refuse(
      `the latest contract result from ${author} has ${typeof result.format === "string" ? `format ${result.format}` : "no format version"}, and this factory reads only ${resultFormat}, ${bodyResultFormat}, ${seamsResultFormat}, ${reviewResultFormat} and ${grantResultFormat}`,
      "update the factory or the repository's issue-contract validator so they share a result format",
    );

  if (result.format === bodyResultFormat) {
    if (!validBodyResult(result)) return unreadable;
    const body = facts.body;
    if (
      !body ||
      body.mode.mode !== "body" ||
      result.selection.cutoff?.id !== body.mode.cutoff ||
      result.selection.state === "held"
    )
      return refuse(
        "the repository mode/cutoff and validator selection do not agree",
        "restore the recorded cutoff and re-evaluate with a compatible validator",
      );
    if (result.observation !== body.observation)
      return {
        reason:
          "waits: platform facts changed after the validator's v2 observation; automatic evaluation must refresh its decision",
        waiting: true,
      };
    if (
      result.status !== "approved" ||
      result.label !== labels.ready ||
      (ready
        ? result.reviewEventId !== String(ready.id)
        : !text(result.reviewEventId))
    )
      return refuse(
        "the validator does not approve the current readiness event",
        reapply,
      );
    const source = result.source;
    if (source?.type === "issue-body") {
      if (
        source.editedAt !== body.issue.bodyEditTime ||
        ("editId" in source &&
          source.editId !== body.edits[body.issue.nodeId!]?.id)
      )
        return refuse("the selected body edit identity changed", reapply);
      if (
        result.selection.state === "migrated" &&
        result.revision !==
          bodyRevision(body.issue, body.edits[body.issue.nodeId!]).revision
      )
        return refuse(
          "the selected body revision does not match its exact platform source",
          reapply,
        );
      return null;
    }
    if (source?.type === "comment" && result.selection.state === "eligible") {
      const brief = facts.comments.find((c) => String(c.id) === source.id);
      const legacy = body.mode.receipt.issues.find(
        (e) => e.issue === body.issue.nodeId,
      )?.legacy;
      if (
        brief &&
        legacy &&
        same(source, legacy.source) &&
        result.revision === legacy.revision &&
        same(body.edits[brief.nodeId!], legacy.edit) &&
        brief.updatedAt === source.editedAt &&
        legacy.revision === commentRevision(brief, result.kind)
      )
        return null;
    }
    return refuse(
      "the eligible exact legacy source cannot be verified",
      reapply,
    );
  }
  if (facts.body?.mode.mode === "body")
    return refuse(
      "body mode has a legacy v1 validator result",
      "re-evaluate with the compatible v2 validator; never resume legacy publication after cutoff",
    );

  if (facts.bodyEditTime === undefined || facts.latestDeletion === undefined)
    return refuse(
      "the platform reports no body edit or comment deletion times, so the validator's latest contract result cannot be shown current",
      "serve the repository from a platform that reports both",
    );
  const waits: ReadinessHold = {
    reason: `waits: the issue changed after the validator's latest contract result at ${posted.comment.updatedAt}; the validator's next result decides it`,
    waiting: true,
  };
  if (
    !legacyNoticeCurrent(
      facts,
      labels,
      posted.comment,
      (result.source as { id?: string } | null)?.id,
      Date.parse(posted.comment.updatedAt),
    )
  )
    return waits;

  if (
    result.status !== "approved" ||
    result.label !== labels.ready ||
    (ready
      ? result.reviewEventId !== String(ready.id)
      : !text(result.reviewEventId))
  )
    return refuse(
      `the validator's latest contract result${typeof result.status === "string" ? `, ${result.status},` : ""} does not approve the current ${labels.ready} event`,
      `review the current contract, then ${reapply}`,
    );

  // The contract source the result names must be as the validator read it.
  const source = result.source as {
    type?: unknown;
    id?: unknown;
    editedAt?: unknown;
  } | null;
  const unreadableSource = refuse(
    "the validator's latest contract result names no readable contract source",
    reapply,
  );
  const editedAt = source?.editedAt;
  if (typeof editedAt !== "string" && editedAt !== null)
    return unreadableSource;
  const sameTime = (time: string | null) =>
    time === null || editedAt === null
      ? time === editedAt
      : Date.parse(time) === Date.parse(editedAt);
  if (source?.type === "issue-body")
    return sameTime(facts.bodyEditTime) ? null : waits;
  if (source?.type === "comment" && typeof source.id === "string") {
    const comment = facts.comments.find(
      (comment) => String(comment.id) === source.id,
    );
    return comment && sameTime(comment.updatedAt) ? null : waits;
  }
  return unreadableSource;
}

function legacyNoticeCurrent(
  facts: Pick<
    ContractReadinessFacts,
    "comments" | "bodyEditTime" | "latestDeletion" | "labelChanges"
  >,
  labels: PlatformConventions["labels"],
  notice: Comment,
  sourceId: string | undefined,
  at: number,
  { includeEvaluationSecond = false } = {},
): boolean {
  if (facts.bodyEditTime === undefined || facts.latestDeletion === undefined)
    return false;
  const newer = (time: string | null) => {
    if (time === null) return false;
    const changedAt = Date.parse(time);
    // Platform timestamps in the same second cannot prove event order.
    return changedAt > at || (includeEvaluationSecond && changedAt === at);
  };
  const factoryLabels = new Set(
    configured(labels, (role) => !role.readiness).map((label) =>
      label.toLowerCase(),
    ),
  );
  return !(
    newer(facts.bodyEditTime) ||
    newer(facts.latestDeletion) ||
    facts.comments.some(
      (comment) =>
        comment.id !== notice.id &&
        (String(comment.id) === sourceId || !isFactoryComment(comment)) &&
        newer(comment.updatedAt),
    ) ||
    facts.labelChanges.some(
      (change) =>
        !factoryLabels.has(change.label.toLowerCase()) && newer(change.time),
    )
  );
}

// A missing event grants no launch authority. Only a current authenticated
// approval for a readable source can replace the ordinary missing-event hold
// with a bounded wait. Use the platform comment time, never payload timestamps.
export function missingReadinessHold(
  facts: ContractReadinessFacts,
  configuration: Pick<FactoryConfiguration, "labels" | "contractResult">,
  now: Date,
): ReadinessHold | null {
  if (contractResultHold({ ...facts, ready: null }, configuration) !== null)
    return null;
  const posted = latestResult(facts.comments, configuration.contractResult)!;
  const result = readResult(posted, facts.comments);
  // A pseudo-ID, such as an `opened:` creation snapshot, names no event the
  // read can show, so it keeps the ordinary refusal.
  const event = String(result.reviewEventId);
  if (
    !/^\d+$/.test(event) ||
    facts.labelChanges.some((change) => String(change.id) === event)
  )
    return null;
  const at = Date.parse(posted.comment.updatedAt);
  if (!Number.isFinite(at)) return null;
  const detail = `the validator approved event \`${result.reviewEventId}\`, but the factory's read of the issue's events doesn't show it`;
  return now.getTime() - at < silentWaitMilliseconds
    ? { reason: `waits: ${detail} yet`, waiting: true }
    : {
        reason: `is held: ${detail} after ${silentWaitMinutes} minutes; check the platform's event history before re-applying readiness`,
        waiting: false,
      };
}

// Whether the factory's triage run applied the ready label for the brief the
// validator approved: the label's latest event is by the configured triage
// result's author, and the validator's latest result names as its contract
// source a comment by that author with exactly one line naming its run, or,
// for a direct contract, names that author's review attestation of the
// approved revision. Approval and freshness stay `contractResultHold`'s.
export function triageBacked(
  facts: ContractFacts,
  configuration: PlatformConventions,
): boolean {
  // Without triage, readiness comes only from a person.
  if (!configuration.triageResult || !configuration.runKinds?.triage)
    return false;
  const { marker, author } = configuration.triageResult;
  const by = (login: string | undefined) =>
    login?.toLowerCase() === author.toLowerCase();
  if (!by(facts.ready.actor?.login)) return false;
  const posted = latestResult(facts.comments, configuration.contractResult);
  let source;
  let result;
  let review;
  try {
    result = posted && readResult(posted, facts.comments);
    source = result?.source;
    review = posted && postedReview(posted, facts.comments);
  } catch {
    return false;
  }
  // A direct contract's readiness, backed by the factory's review attestation
  // of the approved revision, which the validator observed unedited.
  if (review) {
    if (contractResultHold(facts, configuration) !== null) return false;
    const attestation = facts.comments.find(
      (c) => String(c.id) === review.attestation.id,
    );
    return Boolean(
      review.refusal === null &&
      review.run &&
      review.revision === result.revision &&
      attestation &&
      by(attestation.author?.login) &&
      digest(attestation.body) === review.attestation.revision &&
      markedRun(attestation.body, marker) === review.run,
    );
  }
  if (result?.format === bodyResultFormat) {
    if (
      !validBodyResult(result) ||
      contractResultHold(facts, configuration) !== null
    )
      return false;
    if (result.selection.state === "migrated") {
      const association = result.factoryTriage;
      const body = facts.body;
      if (
        !association ||
        !body ||
        body.mode.mode !== "body" ||
        !validBodySource(source)
      )
        return false;
      const evidence = facts.comments.find(
        (c) => String(c.id) === association.attestation.id,
      );
      const payload = evidence && readAttestation(evidence);
      return Boolean(
        evidence &&
        by(evidence.author?.login) &&
        payload &&
        payload.repository === body.mode.receipt?.repository &&
        payload.issue === body.issue.nodeId &&
        payload.run === association.run &&
        markedRun(evidence.body, marker) === association.run &&
        payload.revision === result.revision &&
        same(payload.source, source) &&
        same(payload.intake, association.intake) &&
        sameLogin(payload.intake.author, body.issue.author?.login) &&
        digest(evidence.body) === association.attestation.revision &&
        same(body.edits[evidence.nodeId!], association.attestation.edit) &&
        (association.intake.author.toLowerCase() !== author.toLowerCase() ||
          (association.intake.writerRun &&
            association.intake.writerRun !== association.run)),
      );
    }
    if (result.selection.state !== "eligible") return false;
  } else if (result?.format !== resultFormat) return false;
  if (source?.type !== "comment" || typeof source.id !== "string") return false;
  const brief = facts.comments.find(
    (comment) => String(comment.id) === source.id,
  );
  if (!brief || !by(brief.author?.login)) return false;
  const prefix = `<!-- ${marker} `;
  const runs = brief.body
    .split(/\r\n?|\n/)
    .filter((line) => line.startsWith(prefix) && line.endsWith(" -->"));
  if (runs.length !== 1) return false;
  try {
    const { run } = JSON.parse(runs[0].slice(prefix.length, -4)) ?? {};
    return typeof run === "string" && run.trim() !== "";
  } catch {
    return false;
  }
}

// Publication reads the selected source and its verdict at the same seam as
// readiness. The grant can name an existing application even while triage is
// still a live stop.
export async function currentGrantNotice(
  connection: ConnectionWithLinkAdditions,
  configuration: PlatformConventions,
  number: number,
  comments: Comment[],
  observedIssue?: Issue,
) {
  const posted = readinessVerdict(comments, configuration);
  if (posted.kind !== "grant") return null;
  const { verdict, comment } = posted;
  if (!verdict)
    return hold("The configured validator's latest v5 verdict is malformed");
  const issue = observedIssue ?? (await connection.issueTracker.issue(number));
  const changes = await connection.issueTracker.labelChanges(number);
  const live = await grantObservation(
    connection,
    issue,
    comments,
    changes,
    configuration.contractResult.author,
  );
  const current =
    currentGrantObservation(verdict, live) &&
    (verdict.contract.source === null ||
      currentGrantSource(verdict.contract.source, live));
  const application = current
    ? matchingGrantApplication(
        verdict,
        issue,
        changes,
        live,
        configuration.labels.ready,
      )
    : null;
  return { verdict, comment, current, application };
}

function grantNotice(verdict: GrantVerdict, approved = false) {
  const { contract } = verdict;
  const source = contract.source;
  return {
    revision: contract.revision,
    kind: contract.kind,
    status:
      contract.status === "invalid"
        ? "needs-attention"
        : contract.status === "absent"
          ? "no-contract"
          : approved
            ? "approved"
            : "awaiting-review",
    source:
      source &&
      (source.type === "issue-body"
        ? {
            type: source.type,
            editedAt: source.edit.editedAt,
            editId: source.edit.id,
          }
        : { type: source.type, id: source.id, editedAt: source.edit.editedAt }),
    publishedAt: contract.publishedAt,
    evaluatedAt: verdict.evaluation.evaluatedAt,
    label: approved ? verdict.grant.application?.label : null,
    reviewEventId: approved ? verdict.grant.application?.id : null,
  };
}

// A known v5 envelope stays a v5 result even when schema validation fails.
export function readinessVerdict(
  comments: Comment[],
  configuration: PlatformConventions,
) {
  const posted = latestResult(comments, configuration.contractResult);
  if (!posted) return { kind: "unreadable" } as const;
  let value: unknown;
  try {
    value = JSON.parse(posted.line);
  } catch {
    return { kind: "unreadable" } as const;
  }
  if (record(value)) {
    if (value.format === grantResultFormat)
      return {
        kind: "grant",
        comment: posted.comment,
        verdict: isGrantVerdict(value) ? value : null,
      } as const;
    if (
      typeof value.format === "string" &&
      [
        resultFormat,
        bodyResultFormat,
        seamsResultFormat,
        reviewResultFormat,
      ].includes(value.format)
    )
      return { kind: "legacy" } as const;
  }
  return { kind: "unreadable" } as const;
}

// The latest comment by the configured author carrying the configured marker's
// state line, with that line's JSON text. Platform logins ignore case.
function latestResult(
  comments: Comment[],
  { marker, author }: FactoryConfiguration["contractResult"],
): { comment: Comment; line: string } | null {
  let latest: { comment: Comment; line: string } | null = null;
  for (const comment of comments) {
    if (comment.author?.login.toLowerCase() !== author.toLowerCase()) continue;
    const line = resultLine(comment.body, marker);
    if (line !== null && (latest === null || comment.id > latest.comment.id))
      latest = { comment, line };
  }
  return latest;
}

function resultLine(body: string, marker: string): string | null {
  const prefix = `<!-- ${marker} `;
  const suffix = " -->";
  const lines = body
    .split(/\r\n?|\n/)
    .filter((line) => line.startsWith(prefix));
  if (!lines.length) return null;
  return lines.length === 1 && lines[0].endsWith(suffix)
    ? lines[0].slice(prefix.length, -suffix.length)
    : "ambiguous result lines";
}

// Keep comment selection repository-owned. Only Canon validates the v3 and v4
// wrappers; its selected comment and state must be the ones our configuration
// selected. Normalize a validated wrapper so every caller applies the existing
// base checks to the top-level decision, never to the historical exemption or
// the review attestation, which `postedReview` reads.
function readResult(
  posted: { comment: Comment; line: string },
  comments: Comment[],
) {
  const result = JSON.parse(posted.line);
  const state = wrappedState(posted, comments, result);
  if (!state) return result;
  const { baseFormat, seamsExemption: _, factoryReview: __, ...base } = state;
  return { ...base, format: baseFormat };
}

// A v3 or v4 result as Canon's installed reader validates it, or null for any
// other format.
function wrappedState(
  posted: { comment: Comment; line: string },
  comments: Comment[],
  result: { format?: unknown } | null,
) {
  if (![seamsResultFormat, reviewResultFormat].includes(result?.format))
    return null;
  const { comment, state } = issueContractResult(comments);
  if (
    comment !== posted.comment ||
    state?.format !== result!.format ||
    !same(state, result)
  )
    throw new Error(
      `The configured ${result!.format} validator result is unreadable`,
    );
  return state;
}

// The factory review attestation a v4 result names, as Canon validated it.
export type FactoryReview = {
  run: string | null;
  revision: string | null;
  attestation: {
    id: string;
    revision: string;
    edit: { id: string; editedAt: string | null } | null;
  };
  refusal: string | null;
  publishedAt: string | null;
};

// The review attestation the posted result names, or null when it is not v4.
function postedReview(
  posted: { comment: Comment; line: string },
  comments: Comment[],
): FactoryReview | null {
  const state = wrappedState(posted, comments, JSON.parse(posted.line));
  return state?.format === reviewResultFormat ? state.factoryReview : null;
}

// The validator's latest notice, for accepting an existing revision: its
// comment, its base decision and the review attestation it names. Null
// without a notice; an unreadable or unknown one holds.
export function acceptanceNotice(
  comments: Comment[],
  configuration: PlatformConventions,
): {
  comment: Comment;
  result: Record<string, unknown>;
  review: FactoryReview | null;
} | null {
  const posted = latestResult(comments, configuration.contractResult);
  if (!posted) return null;
  let result;
  let review;
  try {
    result = readResult(posted, comments);
    review = postedReview(posted, comments);
  } catch {
    return hold("The configured validator's notice is unreadable");
  }
  if (isGrantVerdict(result))
    return {
      comment: posted.comment,
      result: grantNotice(result),
      review: result.factoryReview as FactoryReview | null,
    };
  if (
    !record(result) ||
    !(
      result.format === resultFormat ||
      (result.format === bodyResultFormat && validBodyResult(result))
    )
  )
    return hold(
      `Acceptance reads only ${resultFormat}, ${bodyResultFormat}, ${seamsResultFormat}, ${reviewResultFormat} and ${grantResultFormat} validator results; update the factory or the repository's issue-contract validator so they share a result format`,
    );
  return { comment: posted.comment, result, review };
}
