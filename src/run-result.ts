// The run result: the file a run's agent leaves for the host at exit, holding
// its outcome, the labels it asks for and the text the host posts on the
// issue in the factory's frame. The host, not the agent, posts that comment
// and applies those labels, so the two always agree. Its completion signal
// stays separate loop control.
import { readFileSync } from "node:fs";
import type { IssueTracker } from "@lutzseverino/postern";
import type {
  FactoryConfiguration,
  RunKindName,
} from "./factory-configuration.ts";
import { configured, gateLabels, stopLabels } from "./label-roles.ts";
import { hash, sameLogin } from "./contract-protocol.ts";
import { lastCommentLine } from "./comment-template.ts";
import { object } from "./status.ts";
import { standInReason, type StandIn } from "./factory.ts";
import {
  reviewAttestation,
  type ReviewAttestation,
} from "./review-attestation.ts";

export type ReviewGate = {
  repository: string;
  kind: "issue" | "pullRequest";
  number: number;
  label: string;
};

export type RunResult = {
  outcome: "done" | "stop" | "failed";
  // Triage's readiness when it is done, or the state of a stop.
  state?: string;
  // Other labels, from the families the kind may request.
  labels?: string[];
  // Markdown without filing citation lines, contained so that it holds no HTML
  // comment and so no marker.
  body: string;
  // One line on why the run ended; a failed result always has one.
  reason?: string;
  // The exact `sha256:` revision of a directly authored contract a done
  // triage result accepts instead of carrying a brief; its body is the
  // review's notes.
  revision?: string;
  // An implement or review run's findings, for the host to file.
  findings?: Finding[];
  // The gates that stopped a review. An empty list records a question.
  gates?: ReviewGate[];
};

function isReviewGate(raw: unknown): raw is ReviewGate {
  const value = object(raw);
  if (!value) return false;
  const { repository, kind, number, label } = value;
  return (
    Object.keys(value).length === 4 &&
    typeof repository === "string" &&
    /^[A-Za-z0-9-]{1,39}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(
      repository,
    ) &&
    (kind === "issue" || kind === "pullRequest") &&
    typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0 &&
    typeof label === "string" &&
    label.trim() === label &&
    label !== "" &&
    !/[\r\n]/.test(label)
  );
}

// A finding the run asks the host to file as a new issue in `repository`,
// saying whether the run observed the defect itself or only read of it.
export type NewFinding = {
  repository: string;
  title: string;
  body: string;
  observed: boolean;
};

// New evidence the run asks the host to post on an existing issue.
export type Recurrence = {
  repository: string;
  issue: number;
  comment: string;
};

// An entry the reader refused is reported, never filed.
export type Finding = NewFinding | Recurrence | { invalid: string };

// Stable identity and outcome of a published, accepted run result.
export type TerminalResult = {
  run: string;
  outcome: RunResult["outcome"];
};

function isOutcome(value: unknown): value is RunResult["outcome"] {
  return value === "done" || value === "stop" || value === "failed";
}

// Validate retained and standalone observations with the producer's outcomes.
export function parseTerminalResult(value: unknown): TerminalResult {
  const result = object(value);
  if (
    typeof result?.run !== "string" ||
    result.run.trim() === "" ||
    !isOutcome(result.outcome)
  )
    throw new Error("Invalid published terminal result data");
  return { run: result.run, outcome: result.outcome };
}

// The reader gives the host an original reason for its process log only;
// an invalid result fails a normally exited run.
export type ReadResult =
  (RunResult & { originalReason?: string }) | { invalid: string };

// Where the agent writes its result: a writable directory the host mounts
// into the sandbox, beside the read-only token directory.
export const sandboxResultDirectory = "/run/factory/result";
export const resultFile = "result.json";

// The frame's own marker, unless a triage result names the factory's triage
// result marker, which the issue-contract validator recognises.
export const resultMarker = "scriptorium:run-result";

// Read only the standalone format this module publishes. Custom triage
// markers are observed through the mutable report's retained result facts.
export function resultCommentTerminal(
  body: string,
): TerminalResult | undefined {
  const match = new RegExp(`^<!-- ${resultMarker} (\\{.*\\}) -->$`).exec(
    lastCommentLine(body),
  );
  if (!match) return undefined;
  try {
    return parseTerminalResult(JSON.parse(match[1]));
  } catch {
    throw new Error("Invalid published terminal result data");
  }
}

// GitHub keeps a comment's body within 65,536 characters, frame included.
const bodyLimit = 60_000;
const reasonLimit = 300;
// The run-result comment lists every finding within that limit, and GitHub
// keeps an issue title within 256 characters.
export const findingLimit = 10;
const titleLimit = 256;

// Model text cannot open an HTML comment, so no marker it writes is read as
// the factory's or the validator's.
export const contain = (text: string) => text.replaceAll("<!--", "&lt;!--");

// Model text with its filing citation lines removed, then contained. Only the
// host cites a filing run, so whole citation lines go before containment,
// preserving all other text and line endings.
function cleaned(text: string): string {
  return contain(
    text
      .split(/(?<=\n)|(?<=\r)(?!\n)/)
      .filter((line) => {
        // A citation line is one comment: its first closer ends the line.
        const trimmed = line.trim();
        return !(
          trimmed.startsWith("<!-- scriptorium:filing-run ") &&
          trimmed.indexOf("-->") === trimmed.length - 3
        );
      })
      .join(""),
  );
}

// Whether the kind's results list findings: implement and review in version
// 3, whose sandbox tokens cannot write issues. Version 2's runs still file
// their own.
function findingKind(
  configuration: FactoryConfiguration,
  kind: RunKindName,
): boolean {
  return configuration.version === 3 && kind !== "triage";
}

// One findings entry, or why it is refused. A new finding repeating an
// earlier one's repository and title is refused, so each filed issue is
// found again by its title and citation after an interrupted write.
function parseFinding(value: unknown, earlier: Finding[]): Finding {
  const refused = (problem: string) => ({ invalid: problem });
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return refused("it is not a JSON object");
  const fields = Object.hasOwn(value, "issue")
    ? ["repository", "issue", "comment"]
    : ["repository", "title", "body", "observed"];
  if (Object.keys(value).some((name) => !fields.includes(name)))
    return refused("it has a field the findings interface does not name");
  const entry = value as Record<string, unknown>;
  const { repository } = entry;
  if (
    typeof repository !== "string" ||
    !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repository)
  )
    return refused("it names no <owner>/<name> repository");
  const text = (name: string) => {
    const given = entry[name];
    if (typeof given !== "string") return `it has no ${name}`;
    const kept = cleaned(given);
    if (kept.trim() === "") return `it has no ${name}`;
    if (kept.length > bodyLimit)
      return `it has a ${name} over ${bodyLimit} characters`;
    return { kept };
  };
  if (fields.includes("issue")) {
    const { issue } = entry;
    if (!Number.isSafeInteger(issue) || (issue as number) < 1)
      return refused("it names no issue number");
    const comment = text("comment");
    if (typeof comment === "string") return refused(comment);
    return { repository, issue: issue as number, comment: comment.kept };
  }
  const { title, observed } = entry;
  if (
    typeof title !== "string" ||
    title.trim() === "" ||
    title.trim() !== title ||
    /[\r\n]/.test(title) ||
    title.length > titleLimit
  )
    return refused(
      `it has no trimmed one-line title of at most ${titleLimit} characters`,
    );
  const body = text("body");
  if (typeof body === "string") return refused(body);
  if (typeof observed !== "boolean")
    return refused("it does not say whether the run observed it");
  if (
    earlier.some(
      (finding) =>
        "title" in finding &&
        finding.repository.toLowerCase() === repository.toLowerCase() &&
        finding.title === title,
    )
  )
    return refused("it repeats an earlier finding's repository and title");
  return { repository, title, body: body.kept, observed };
}

// The label families the configuration lists for the kind's results: a
// requested label must start with one of them.
export function resultFamilies(
  configuration: FactoryConfiguration,
  kind: RunKindName,
): string[] {
  return configuration.version === 3
    ? (configuration.runKinds[kind]?.resultLabels ?? [])
    : [];
}

// The states a stop of the kind may ask for: every stop but triage's own, and
// the carried state only for triage, whose dispositions records settle.
function stopStates(
  configuration: FactoryConfiguration,
  kind: RunKindName,
): string[] {
  const { labels } = configuration;
  return stopLabels(labels).filter(
    (label) =>
      label !== labels.triage &&
      (label !== labels.carried || kind === "triage"),
  );
}

// Reads the result the run left at `path`, validated for its kind.
export function readRunResult(
  path: string,
  configuration: FactoryConfiguration,
  kind: RunKindName,
): ReadResult {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return {
      invalid:
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `the run left no run result at ${sandboxResultDirectory}/${resultFile}`
          : "its run result could not be read",
    };
  }
  return parseRunResult(text, configuration, kind);
}

// Validates a result's text for its kind, containing its model text. An
// acceptance needs the installed issue-contract module's review attestation.
export function parseRunResult(
  text: string,
  configuration: FactoryConfiguration,
  kind: RunKindName,
  attestation: ReviewAttestation | null = reviewAttestation(),
): ReadResult {
  const invalid = (problem: string) => ({
    invalid: `its run result ${problem}`,
  });
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid("is not JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return invalid("is not a JSON object");
  if (
    Object.keys(value).some(
      (name) =>
        ![
          "outcome",
          "state",
          "labels",
          "body",
          "reason",
          "revision",
          "findings",
          "gates",
        ].includes(name),
    )
  )
    return invalid("has a field the run-result interface does not name");
  const {
    outcome,
    state,
    labels = [],
    body,
    reason,
    revision,
    findings,
    gates,
  } = value;
  if (!isOutcome(outcome))
    return invalid("has no outcome of done, stop or failed");
  if (typeof body !== "string") return invalid("has no body");
  const cleanedBody = cleaned(body);
  if (cleanedBody.trim() === "") return invalid("has no body");
  if (cleanedBody.length > bodyLimit)
    return invalid(`has a body over ${bodyLimit} characters`);
  if (reason !== undefined && typeof reason !== "string")
    return invalid("has a reason that is not text");
  let keptReason = reason?.replace(/\r\n|[\r\n]/g, " ").trim();
  if (keptReason === "") return invalid("has an empty reason");
  if (keptReason !== undefined && keptReason.length > reasonLimit) {
    let end = reasonLimit - 1;
    // Leave the ellipsis within the limit without bisecting a surrogate pair.
    if (
      /[\uD800-\uDBFF]/.test(keptReason[end - 1]) &&
      /[\uDC00-\uDFFF]/.test(keptReason[end])
    )
      end--;
    keptReason = keptReason.slice(0, end) + "…";
  }
  if (outcome === "failed" && reason === undefined)
    return invalid("fails without a reason");
  if (revision !== undefined) {
    if (kind !== "triage" || outcome !== "done")
      return invalid(
        `accepts a revision, which a ${outcome} ${kind} result has none of`,
      );
    if (!hash(revision))
      return invalid("accepts a revision that is not a sha256: revision");
    if (!attestation)
      return invalid(
        "accepts a revision, but the repository's installed issue-contract module has no review attestation",
      );
  }
  if (findings !== undefined) {
    if (!findingKind(configuration, kind))
      return invalid(
        `lists findings, which a ${configuration.version === 2 ? "version 2" : kind} result has none of`,
      );
    if (!Array.isArray(findings))
      return invalid("has findings that are not a list");
    if (findings.length > findingLimit)
      return invalid(`lists more than ${findingLimit} findings`);
  }
  if (gates !== undefined) {
    if (kind !== "review" || outcome !== "stop")
      return invalid("names gates outside a review stop");
    const configuredGates = gateLabels(configuration.labels);
    if (
      !Array.isArray(gates) ||
      !gates.every(isReviewGate) ||
      gates.some(
        ({ label }) =>
          !label.startsWith("gate:") && !configuredGates.includes(label),
      )
    )
      return invalid("has gates that are not qualified label references");
  }
  const parsedFindings = ((findings ?? []) as unknown[]).reduce<Finding[]>(
    (parsed, entry) => [...parsed, parseFinding(entry, parsed)],
    [],
  );
  const states =
    outcome === "stop"
      ? stopStates(configuration, kind)
      : outcome === "done" && kind === "triage"
        ? [configuration.labels.ready]
        : [];
  if (outcome === "stop" && states.length === 0)
    return invalid("stops, and the configuration names no state to stop in");
  if (states.length ? !states.includes(state) : state !== undefined)
    return invalid(
      states.length
        ? `asks for no state of ${states.join(", ")}`
        : `asks for a state, which a ${outcome} ${kind} result has none of`,
    );
  if (
    !Array.isArray(labels) ||
    labels.some(
      (label) =>
        typeof label !== "string" || label.trim() !== label || label === "",
    ) ||
    new Set(labels.map((label: string) => label.toLowerCase())).size !==
      labels.length
  )
    return invalid("has labels that are not distinct label names");
  if (outcome === "failed" && labels.length)
    return invalid("asks for labels, which a failed result has none of");
  const families = resultFamilies(configuration, kind).map((family) =>
    family.toLowerCase(),
  );
  const mechanics = configured(
    configuration.labels,
    (role) => !role.requestable,
  ).map((label) => label.toLowerCase());
  const refused = (labels as string[]).find(
    (label) =>
      mechanics.includes(label.toLowerCase()) ||
      !families.some((family) => label.toLowerCase().startsWith(family)),
  );
  if (refused !== undefined)
    return invalid(
      `asks for the label ${contain(JSON.stringify(refused))}, outside the families the ${kind} run kind may request`,
    );
  return {
    outcome,
    ...(state !== undefined && { state }),
    ...(labels.length && { labels }),
    body: cleanedBody,
    ...(keptReason !== undefined && {
      reason: contain(keptReason.replace(/\.+$/, "")),
    }),
    ...(revision !== undefined && { revision }),
    ...(parsedFindings.length && { findings: parsedFindings }),
    ...(gates !== undefined && { gates }),
    // Reader metadata for the process log only, never an agent-written field.
    ...(reason !== undefined &&
      (/[\r\n]/.test(reason) || reason.length > reasonLimit) && {
        originalReason: reason,
      }),
  };
}

// The facts of the run that left a result, and the run ID the host issued it.
type RunFacts = {
  id: string;
  kind: RunKindName;
  provider: string;
  model: string;
  effort: string;
  attempt: number;
  standIn?: StandIn;
};

// The comment the host posts for a result, its marker line, and the labels
// it writes with it: the requested ones before the state, and a triage run's
// own triage label removed, or every other stop for a carried result.
export type ResultPost = {
  comment: string;
  marker: string;
  add: string[];
  remove: string[];
  // Resolve replacement against the issue's current labels on every write.
  replaceModel?: { prefix: string; label: string };
  triage?: {
    run: string;
    brief: string;
    footer: string;
    author: string;
    // The revision an acceptance attests instead of publishing the brief.
    revision?: string;
  };
};

// The factory's frame: the body, a footer with the configured disclosure and
// run facts, and a marker naming the run, which a triage result needs exactly
// once to back the readiness it applies.
export function resultPost(
  result: RunResult,
  run: RunFacts,
  configuration: FactoryConfiguration,
): ResultPost {
  const { comments, labels } = configuration;
  const triage = run.kind === "triage";
  const model = triage
    ? result.labels?.find((label) =>
        label
          .toLowerCase()
          .startsWith(configuration.modelLabelPrefix.toLowerCase()),
      )
    : undefined;
  const disclaimer = triage
    ? (comments?.triageDisclaimer ?? "Generated by AI during triage")
    : (comments?.disclaimer ?? "Generated by AI");
  const standIn = run.standIn
    ? `, stand-in for ${run.standIn.chosen}: ${standInReason(run.standIn.reason)}`
    : "";
  const footer = `<sub>${disclaimer} · ${run.kind}, \`${run.provider}/${run.model}@${run.effort}\`${standIn}, attempt ${run.attempt}, ${result.outcome}${result.reason ? `: ${result.reason}` : ""}</sub>`;
  const framed = `${result.body}\n\n${footer}`;
  const name =
    (triage &&
      configuration.version === 3 &&
      configuration.triageResult?.marker) ||
    resultMarker;
  const marker = `<!-- ${name} ${JSON.stringify({
    run: run.id,
    outcome: result.outcome,
  })} -->`;
  return {
    comment: `${framed}\n${marker}`,
    marker,
    add: [...(result.labels ?? []), ...(result.state ? [result.state] : [])],
    ...(model && {
      replaceModel: { prefix: configuration.modelLabelPrefix, label: model },
    }),
    // A carried result settles every stop it answers, such as the reporter
    // state whose reply started it, so none asks for an answer.
    remove: !triage
      ? []
      : labels.carried && result.state === labels.carried
        ? stopLabels(labels).filter((label) => label !== labels.carried)
        : labels.triage
          ? [labels.triage]
          : [],
    ...(triage &&
      result.outcome === "done" && {
        triage: {
          run: run.id,
          brief: framed,
          footer,
          author:
            configuration.version === 3
              ? (configuration.triageResult?.author ?? "")
              : "",
          ...(result.revision !== undefined && { revision: result.revision }),
        },
      }),
  };
}

// An issue's labels once a result's labels are written.
export function postedLabels(labels: string[], post: ResultPost): string[] {
  const changes = resultLabelChanges(labels, post);
  return [
    ...new Set([
      ...labels.filter((label) => !changes.remove.includes(label)),
      ...changes.add,
    ]),
  ];
}

function resultLabelChanges(labels: string[], post: ResultPost) {
  const model = post.replaceModel;
  if (!model) return { add: post.add, remove: post.remove };
  const chosen = model.label.toLowerCase();
  return {
    add: post.add.filter(
      (label) =>
        label.toLowerCase() !== chosen ||
        !labels.some((existing) => existing.toLowerCase() === chosen),
    ),
    remove: [
      ...post.remove,
      ...labels.filter(
        (label) =>
          label.toLowerCase().startsWith(model.prefix.toLowerCase()) &&
          label.toLowerCase() !== chosen,
      ),
    ],
  };
}

// Add requested labels, settling model replacement first. Fixed removals keep
// their caller's publication ordering. Read current model labels on retries.
export async function postResultLabels(
  tracker: IssueTracker,
  issue: number,
  post: ResultPost,
): Promise<void> {
  const labels = post.replaceModel ? (await tracker.issue(issue)).labels : [];
  const changes = resultLabelChanges(labels, { ...post, remove: [] });
  for (const label of changes.remove) await tracker.removeLabel(issue, label);
  if (changes.add.length) await tracker.addLabels(issue, changes.add);
}

// Posts a result's comment once, resolving its link: a retry after a failed
// label write finds the comment by its marker line and leaves it as it is.
export async function postResultComment(
  tracker: IssueTracker,
  issue: number,
  {
    comment,
    marker,
    triage,
  }: Pick<ResultPost, "comment" | "marker" | "triage">,
): Promise<string> {
  const matches = (await tracker.comments(issue)).filter((existing) =>
    existing.body.includes(marker),
  );
  if (
    matches.length > 1 ||
    matches.some(
      (existing) =>
        existing.body !== comment ||
        (triage &&
          ((triage.author &&
            !sameLogin(existing.author?.login, triage.author)) ||
            existing.createdAt !== existing.updatedAt)),
    )
  )
    throw new Error(
      "Result evidence conflicts with its immutable issue/run identity; restore fresh applicable review instead of adopting an edited marker",
    );
  const posted = matches[0];
  return (posted ?? (await tracker.createComment(issue, comment))).url;
}

// The run-result interface as the run's prompt states it.
export function resultGuidance(
  configuration: FactoryConfiguration,
  kind: RunKindName,
): string {
  const { carried, triage } = configuration.labels;
  const stops = stopStates(configuration, kind);
  const answered = stops
    .filter((label) => label !== carried)
    .map((label) => JSON.stringify(label));
  const families = resultFamilies(configuration, kind).map((family) =>
    JSON.stringify(family),
  );
  return [
    `Run result: before you end, write your run result to ${sandboxResultDirectory}/${resultFile} as one JSON object.`,
    `"outcome" is "done", "stop" or "failed".`,
    ...(kind === "triage"
      ? [
          `A done result asks for "state" ${JSON.stringify(configuration.labels.ready)}, the readiness the brief carries.`,
          `A done result that accepts a directly authored specification or implementation ticket you reviewed and did not write names, in "revision", the exact "sha256:" revision you reviewed, which the validator's notice named, and carries no brief: its "body" is the review's notes. The factory posts its review attestation for that revision and applies the readiness and labels you ask for once the validator's notice names it; if the body changed, it applies no readiness and the issue returns to ${triage ? JSON.stringify(triage) : "triage"}.`,
        ]
      : []),
    ...(answered.length
      ? [
          `A stop asks for "state", the label of whoever must answer: ${answered.join(", ")}.`,
        ]
      : []),
    ...(kind === "review"
      ? [
          `A review stop writes "gates": [] for a question. If the merge preflight stopped at gate labels, list each gate it reported as {"repository": "<owner>/<name>", "kind": "issue" or "pullRequest", "number": <positive integer>, "label": "<exact gate label>"}. Use the repository of the PR or closing issue carrying that label, including closing issues in other repositories. A question resumes when its stop label is removed. A gate stop waits for its recorded gates to clear.`,
        ]
      : []),
    ...(carried && stops.includes(carried)
      ? [
          `A stop asks for "state" ${JSON.stringify(carried)} when another record or ticket carries the request's fate, citing that carrier in "body"; it asks nobody for an answer.`,
        ]
      : []),
    families.length
      ? `"labels" lists any other labels to apply, each starting with ${families.join(", ")}.`
      : `Ask for no other labels.`,
    `"body" is the Markdown the factory posts on the issue in its frame, without a disclaimer: ${kind === "triage" ? "the complete Agent Brief with its seven required fields, applicable Seams and triage notes, the review's notes of an accepted revision, or the question that stops it. Do not include Original request: the host preserves the authenticated original separately" : "what the run delivered, or the question or stop note"}.`,
    `"reason" is one line of at most ${reasonLimit} characters on why the run ended, required when it failed.`,
    ...(!findingKind(configuration, kind)
      ? []
      : [
          `"findings" lists, at most ${findingLimit}, each finding the repository's rules have you file as an issue or as new evidence on an existing one. The factory files them: never create or comment on issues yourself. Before listing a new finding, search its target repository's open issues, and list a recurrence instead when one already tracks it.`,
          `A new finding is {"repository": "<owner>/<name>", "title": "<one line>", "body": "<Markdown in the target repository's issue form shape>", "observed": <true when you saw the defect yourself, false when you only read of it>}. A recurrence is {"repository": "<owner>/<name>", "issue": <number>, "comment": "<Markdown>"}.`,
          "Write each title, body and comment in final form: the factory files each new finding in its repository's triage state with this run's filing citation, posts each comment, edits neither, and lists every finding, filed, linked or not filed, in its comment on the issue.",
        ]),
    "The factory posts the body and applies those labels; do not post that comment or apply those labels yourself. Comments on pull requests and review-thread replies stay yours to post.",
  ].join(" ");
}
