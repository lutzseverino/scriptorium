// Canon owns the grant judgment and the pinned wire schema. This reader
// authenticates the verdict's factual associations with the live issue.
import type { Comment, Issue, LabelChange } from "@lutzseverino/postern";
import {
  contractObservationFacts,
  digest,
  hold,
  observationComments,
  same,
  sameLogin,
  sourceEdits,
  type Edit,
} from "./contract-protocol.ts";
import type { PlatformConventions } from "./factory-configuration.ts";
import { stopLabels } from "./label-roles.ts";
import type { ReadinessHold } from "./readiness.ts";
import schema from "./protocol/issue-contract-v5.schema.json" with { type: "json" };

export const grantResultFormat = "repo-canon/issue-contract-state/v5";
const readyLabel = "state:ready";

type Source = { type: "comment" | "issue-body"; id: string; edit: Edit };
type Application = {
  id: string;
  label: typeof readyLabel;
  actor: string;
  at: string;
};
export type GrantVerdict = {
  format: typeof grantResultFormat;
  contract: {
    kind: string;
    status: "valid" | "invalid" | "absent";
    revision: string | null;
    source: Source | null;
    publishedAt: string | null;
  };
  grant: {
    status: "current" | "absent" | "refused" | "stale" | "withdrawn";
    grantor: string | null;
    revision: string | null;
    source: Source | null;
    application: Application | null;
    reason: string | null;
  };
  observation: {
    digest: string;
    bodyEdit: Edit;
    commentEdits: { id: string; edit: Edit }[];
  };
  selection: {
    state: "eligible" | "migrated" | "held" | "native";
    cutoff: { id: string } | null;
  } | null;
  evaluation: { evaluatedAt: string; observedEventId: string | null };
  factoryTriage: unknown;
  factoryReview: unknown;
};

type JsonType = "object" | "array" | "string" | "null";
type Schema = {
  $ref?: string;
  type?: JsonType | JsonType[];
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: false;
  items?: Schema;
  uniqueItems?: true;
  pattern?: string;
  minLength?: number;
  allOf?: Schema[];
  oneOf?: Schema[];
  if?: Schema;
  then?: Schema;
  not?: Schema;
};

const jsonType = (value: unknown) =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

// This is the vocabulary of the pinned schema. A schema update must keep
// the reader and the fixture tests in step with any new keywords.
function matches(value: unknown, rule: Schema): boolean {
  if (rule.$ref && !matches(value, definitions[rule.$ref])) return false;
  if (rule.type && !([rule.type].flat() as string[]).includes(jsonType(value)))
    return false;
  if (Object.hasOwn(rule, "const") && !same(value, rule.const)) return false;
  if (rule.enum && !rule.enum.some((choice) => same(choice, value)))
    return false;
  if (rule.not && matches(value, rule.not)) return false;
  if (rule.allOf && !rule.allOf.every((part) => matches(value, part)))
    return false;
  if (
    rule.oneOf &&
    rule.oneOf.filter((part) => matches(value, part)).length !== 1
  )
    return false;
  if (
    rule.if &&
    rule.then &&
    matches(value, rule.if) &&
    !matches(value, rule.then)
  )
    return false;
  if (typeof value === "string")
    return (
      (!rule.pattern || new RegExp(rule.pattern, "u").test(value)) &&
      (rule.minLength === undefined || [...value].length >= rule.minLength)
    );
  if (Array.isArray(value))
    return (
      (!rule.items || value.every((item) => matches(item, rule.items!))) &&
      (!rule.uniqueItems || new Set(value).size === value.length)
    );
  if (jsonType(value) !== "object") return true;
  const object = value as Record<string, unknown>;
  return (
    (!rule.required ||
      rule.required.every((name) => Object.hasOwn(object, name))) &&
    Object.keys(object).every((name) => {
      const field =
        rule.properties && Object.hasOwn(rule.properties, name)
          ? rule.properties[name]
          : undefined;
      return field
        ? matches(object[name], field)
        : rule.additionalProperties !== false;
    })
  );
}

const wireSchema = schema as Schema;
const definitions: Record<string, Schema> = Object.fromEntries(
  Object.entries(schema.$defs).map(([name, rule]) => [
    `#/$defs/${name}`,
    rule as Schema,
  ]),
);

export const isGrantVerdict = (value: unknown): value is GrantVerdict =>
  matches(value, wireSchema);

export async function grantObservation(
  connection: Parameters<typeof sourceEdits>[0],
  issue: Issue,
  comments: Comment[],
  changes: LabelChange[],
  author: string,
) {
  const relevant = observationComments(comments, author);
  if (relevant.some((comment) => !comment.author || !comment.updatedAt))
    return hold(
      "The v5 observation needs complete comment authors and timestamps",
    );
  const edits = await sourceEdits(connection, [
    issue.nodeId,
    ...relevant.map((comment) => comment.nodeId),
  ]);
  const observed = changes.findLast(
    (change) =>
      change.label === readyLabel &&
      !(change.action === "removed" && sameLogin(change.actor?.login, author)),
  );
  const facts = contractObservationFacts(
    issue,
    relevant,
    edits,
    observed ? String(observed.id) : null,
  );
  return {
    facts,
    observation: {
      digest: digest(JSON.stringify(facts)),
      bodyEdit: facts.bodyEdit,
      commentEdits: facts.comments.map(({ id, edit }) => ({ id, edit })),
    },
  };
}

export function currentGrantObservation(
  verdict: GrantVerdict,
  live: Awaited<ReturnType<typeof grantObservation>>,
) {
  return (
    verdict.evaluation.observedEventId === live.facts.observedEventId &&
    same(verdict.observation, live.observation)
  );
}

export function currentGrantSource(
  source: Source | null,
  live: Awaited<ReturnType<typeof grantObservation>>,
): boolean {
  if (!source) return false;
  const { facts } = live;
  return source.type === "issue-body"
    ? source.id === facts.issue && same(source.edit, facts.bodyEdit)
    : same(
        source.edit,
        facts.comments.find((comment) => comment.id === source.id)?.edit,
      );
}

// Canon's creation application identifies the opening itself when GitHub
// hasn't recorded a label event. Require the exact issue, opener and time.
function liveApplication(
  issue: Issue,
  changes: LabelChange[],
): Application | null {
  const latest = changes.findLast((change) => change.label === readyLabel);
  if (latest) {
    return latest.action === "added" && latest.actor
      ? {
          id: String(latest.id),
          label: readyLabel,
          actor: latest.actor.login,
          at: latest.time,
        }
      : null;
  }
  return issue.nodeId && issue.author
    ? {
        id: `opened:${issue.nodeId}:${issue.createdAt}`,
        label: readyLabel,
        actor: issue.author.login,
        at: issue.createdAt,
      }
    : null;
}

// Stops affect execution, but publication can keep this same application
// while answering its triage stop.
export function matchingGrantApplication(
  verdict: GrantVerdict,
  issue: Issue,
  changes: LabelChange[],
  live: Awaited<ReturnType<typeof grantObservation>>,
  ready: string,
): Application | null {
  const { grant, contract } = verdict;
  const application = liveApplication(issue, changes);
  const seen = grant.application;
  if (
    contract.status !== "valid" ||
    grant.status !== "current" ||
    !issue.labels.includes(ready) ||
    ready !== readyLabel ||
    !seen ||
    !application ||
    seen.id !== application.id ||
    !sameLogin(seen.actor, application.actor) ||
    Date.parse(seen.at) !== Date.parse(application.at) ||
    !sameLogin(grant.grantor, seen.actor) ||
    grant.revision !== contract.revision ||
    !same(grant.source, contract.source) ||
    !currentGrantSource(contract.source, live) ||
    !currentGrantObservation(verdict, live)
  )
    return null;
  return application;
}

export function grantVerdictReadiness(
  verdict: GrantVerdict,
  issue: Issue,
  changes: LabelChange[],
  live: Awaited<ReturnType<typeof grantObservation>>,
  labels: PlatformConventions["labels"],
): { at: string } | ReadinessHold {
  const { contract, grant } = verdict;
  if (labels.ready !== readyLabel)
    return {
      reason: `is held: v5 grant verdicts name ${readyLabel}; map labels.ready to it`,
      waiting: false,
    };
  // A ready application the verdict hasn't seen waits for its evaluation.
  // Other facts can't end this hold, so the hold comment itself can't flip it.
  if (grant.status !== "current")
    return verdict.evaluation.observedEventId === live.facts.observedEventId
      ? {
          reason: `is held: the validator's readiness grant is ${grant.status}; obtain a current grant for ${labels.ready}`,
          waiting: false,
        }
      : {
          reason:
            "waits: the v5 verdict predates the latest ready application; automatic evaluation must refresh its decision",
          waiting: true,
        };
  const stopped = stopLabels(labels).find((label) =>
    issue.labels.includes(label),
  );
  if (stopped) return { reason: `is held by ${stopped}`, waiting: false };
  if (contract.status !== "valid")
    return {
      reason: `is held: the validator reports its contract as ${contract.status}`,
      waiting: false,
      ...(contract.status === "invalid" && { retainedGrant: true }),
    };
  const application = matchingGrantApplication(
    verdict,
    issue,
    changes,
    live,
    labels.ready,
  );
  return application
    ? { at: application.at }
    : {
        reason:
          "waits: the v5 grant, ready application or source observation differs from live facts; automatic evaluation must refresh its decision",
        waiting: true,
      };
}
