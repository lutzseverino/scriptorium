// The factory's pass, action, hold and parent-close comments. A
// run comment covers one pass through the pipeline, from its first launch to
// merge or failure, and is edited in place: its marker line holds each
// phase's facts, so each write merges into what the issue was already told,
// including after a host restart. A write after a final one starts the next
// pass's comment, unless it is final too and so retries that pass's write. An
// action comment tells a person to act, once per occasion, and links the run
// comment. A released stop's continuation lives in the run comment until the
// work resumes on the same PRs. A parent's close comment
// is posted fresh.
import type { Comment, IssueTracker } from "@lutzseverino/postern";
import {
  lastCommentLine,
  lineNames,
  renderComment,
} from "./comment-template.ts";
import type { PlatformConventions } from "./factory-configuration.ts";
import {
  standInReason,
  type IssueId,
  type ModelDecision,
  type StandIn,
} from "./factory.ts";
import {
  declinedModelDetails,
  holdKeys,
  isHoldComment,
  reconcileHolds as reconcileHoldNotices,
  upsert,
  type Hold,
  type HoldKey,
} from "./hold-comments.ts";
import { roleNames, type Labels, type RoleName } from "./label-roles.ts";
import type { InputResume } from "./platform.ts";
import type { Model } from "./providers.ts";
import {
  contain,
  issueCommentLimit,
  literalResult,
  parseTerminalResult,
  type RunResult,
  type TerminalResult,
} from "./run-result.ts";
import { reference } from "./readiness.ts";
import { contractEvidenceIds } from "./contract-protocol.ts";
import type { ActionRequest } from "./action-requests.ts";

const phases = ["triage", "implement", "review", "merge"] as const;
export type Phase = (typeof phases)[number];

// Each phase state, and whether a later phase's start finishes it.
const states = {
  running: { unfinished: true },
  done: {},
  paused: { unfinished: true },
  stopped: { unfinished: true },
  carried: { unfinished: true },
  "awaiting merge": {},
  merged: {},
  failed: {},
};

// Each phase's status words while it runs and once it is done. A merge
// relaunch that is done leaves its pull request awaiting merge.
const words = {
  triage: { running: "Triaging", done: "Triaged" },
  implement: { running: "Implementing", done: "Implemented" },
  review: { running: "Reviewing", done: "Reviewed" },
  merge: { running: "Merging", done: "Awaiting merge" },
};

export type PhaseFacts = {
  state?: keyof typeof states;
  reason?: string;
  pastOutcome?: string;
  reset?: string | null;
  provider?: string;
  model?: string;
  effort?: string;
  standIn?: StandIn;
  modelDecision?: ModelDecision;
  attempt?: number;
  round?: number;
  link?: string;
  evidence?: string;
  notice?: string;
  summary?: string;
  waits?: string;
  unpushable?: string[];
};

function standInText(facts: PhaseFacts): string | undefined {
  if (!facts.standIn) return undefined;
  const { chosen, reason } = facts.standIn;
  return `stand-in for \`${chosen}\`: ${standInReason(reason)}`;
}

const primarySources = {
  "issue-label": "issue label",
  policy: "repository policy",
  "host-default": "host default",
  recorded: "recorded model",
};

const modelAuthority = {
  primary: undefined,
  "repository-host-default": "repository host-default policy",
  "host-alternatives": "host alternatives",
  "host-pace": "host spare-usage rule",
};

// The run record keeps the full decision. The comment marker keeps only what
// the writer needs to reproduce its summary and candidate examples.
type CommentModelDecision = ModelDecision & {
  declinedCount?: number;
};
const candidateExamples = 3;
const modelText = (text: string) =>
  text.length <= 160 ? text : `${text.slice(0, 159)}…`;
const modelIdentity = ({ provider, model, effort }: Model) =>
  `${provider}/${model}@${effort}`;

function commentModelDecision({
  paceDeclined: _paceDeclined,
  declinedCount,
  declined,
  ...decision
}: ModelDecision & { declinedCount?: number }): CommentModelDecision {
  const model = <T extends Model>(value: T): T => ({
    ...value,
    model: modelText(value.model),
  });
  return {
    ...decision,
    primary: model(decision.primary),
    actual: decision.actual && model(decision.actual),
    primaryDenial: decision.primaryDenial && {
      ...decision.primaryDenial,
      reason: modelText(decision.primaryDenial.reason),
    },
    sharedCapacity:
      decision.sharedCapacity && modelText(decision.sharedCapacity),
    declinedCount: declinedCount ?? declined.length,
    declined: declined.slice(0, candidateExamples).map((candidate) => ({
      ...candidate,
      model: model(candidate.model),
      denial: {
        ...candidate.denial,
        reason: modelText(candidate.denial.reason),
      },
    })),
  };
}

// The decision's one-line summary; `brief` keeps only the primary, the
// actual model or wait and the authority, for a crowded run comment.
function describeModelDecision(
  decision: CommentModelDecision,
  waitReason?: string,
  brief = false,
): string {
  const { primary, actual, authorization, primaryDenial, declined, diversity } =
    decision;
  const count = decision.declinedCount ?? declined.length;
  if (brief)
    return [
      `Primary ${modelIdentity(primary)}`,
      actual ? `runs ${modelIdentity(actual)}` : "waits",
      modelAuthority[authorization],
    ]
      .filter(Boolean)
      .join(" · ");
  return [
    `Primary ${modelIdentity(primary)} (${primarySources[primary.source]})`,
    actual ? `runs ${modelIdentity(actual)}` : "waits",
    modelAuthority[authorization],
    decision.reason === "review-diversity" && "requested provider diversity",
    waitReason === undefined ? primaryDenial?.reason : modelText(waitReason),
    decision.sharedCapacity &&
      !waitReason?.endsWith(decision.sharedCapacity) &&
      decision.sharedCapacity,
    count > 0 && `${count} declined candidate${count === 1 ? "" : "s"}`,
    diversity &&
      `diversity ${diversity.outcome} (${diversity.implementedBy ?? "implementing provider unknown"})`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function modelCandidateExamples(decision: CommentModelDecision): string[] {
  const omitted =
    (decision.declinedCount ?? decision.declined.length) -
    decision.declined.length;
  return [
    ...decision.declined.map(({ model, authorization, denial }) =>
      safeLine(
        `Declined ${modelIdentity(model)} (${modelAuthority[authorization]}: ${denial.reason})`,
      )!,
    ),
    ...(omitted > 0
      ? [`${omitted} more candidate${omitted === 1 ? "" : "s"} declined`]
      : []),
  ];
}

export function modelAdmissionHold(
  decision: ModelDecision,
  reason: string,
  key: HoldKey = holdKeys.admission,
): Hold {
  const comment = commentModelDecision(decision);
  const details = decision.diversity
    ? [
        ...(decision.primaryDenial
          ? [
              safeLine(
                `Declined ${modelIdentity(decision.primary)} (primary: ${decision.primaryDenial.reason})`,
              )!,
            ]
          : []),
        ...modelCandidateExamples({
          ...comment,
          declinedCount: decision.declined.length,
          declined: decision.declined,
        }),
        ...(decision.paceDeclined ?? []).map((candidate) => {
          const reason =
            candidate.kind === "no spare usage"
              ? `${candidate.kind} (${candidate.spareUsage.reason})`
              : "reason" in candidate
                ? candidate.reason
                : candidate.kind;
          return safeLine(
            `Declined ${candidate.broader} (host spare-usage rule: ${reason})`,
          )!;
        }),
      ]
    : modelCandidateExamples(comment);
  return {
    key,
    reason: safeLine(describeModelDecision(comment, reason))!,
    details,
    brief: safeLine(reason)!,
    ...(decision.diversity && details.length > 0 && { retainDetails: true }),
  };
}

function codeEnd(characters: string[], start: number): number | undefined {
  let end = start + 1;
  while (characters[end] === "`") end++;
  const count = end - start;
  for (let index = end; index < characters.length;) {
    if (characters[index] !== "`") {
      index++;
      continue;
    }
    let after = index + 1;
    while (characters[after] === "`") after++;
    if (after - index === count) return after;
    index = after;
  }
  return undefined;
}

// Find a balanced label, destination or reference, respecting escapes and
// quoted link titles. Destinations can contain balanced parentheses.
function bracketEnd(characters: string[], start: number): number | undefined {
  const opening = characters[start];
  const closing = opening === "[" ? "]" : ")";
  let depth = 1;
  let quote: string | undefined;
  for (let index = start + 1; index < characters.length; index++) {
    const character = characters[index];
    if (character === "\\") {
      index++;
      continue;
    }
    if (opening === "[" && character === "`") {
      const end = codeEnd(characters, index);
      if (end !== undefined) {
        index = end - 1;
        continue;
      }
    }
    if (quote) {
      if (character === quote) quote = undefined;
    } else if (opening === "(" && character === "<") {
      quote = ">";
    } else if (
      opening === "(" &&
      (character === '"' || character === "'") &&
      /\s/u.test(characters[index - 1]!)
    ) {
      quote = character;
    } else if (character === opening) {
      depth++;
    } else if (character === closing && --depth === 0) {
      return index + 1;
    }
  }
  return undefined;
}

type Delimiter = {
  part: number;
  marker: string;
  count: number;
  opens: boolean;
  closes: boolean;
};

// Match CommonMark delimiter runs in parse order. Only the matched portion
// disappears; leftover markers and crossing, unmatched runs remain literal.
// https://spec.commonmark.org/0.31.2/#phase-2-inline-structure
function removeEmphasis(parts: string[], delimiters: Delimiter[]) {
  for (let current = 0; current < delimiters.length;) {
    const closer = delimiters[current]!;
    if (!closer.closes) {
      current++;
      continue;
    }
    let opening = current - 1;
    for (; opening >= 0; opening--) {
      const opener = delimiters[opening]!;
      if (!opener.opens || opener.marker !== closer.marker) continue;
      if (closer.marker === "~") {
        if (opener.count === closer.count) break;
      } else if (
        !(opener.closes || closer.opens) ||
        (opener.count + closer.count) % 3 !== 0 ||
        (opener.count % 3 === 0 && closer.count % 3 === 0)
      )
        break;
    }
    if (opening < 0) {
      if (closer.opens) current++;
      else delimiters.splice(current, 1);
      continue;
    }
    const opener = delimiters[opening]!;
    const count =
      closer.marker === "~"
        ? closer.count
        : opener.count >= 2 && closer.count >= 2
          ? 2
          : 1;
    opener.count -= count;
    closer.count -= count;
    parts[opener.part] = opener.marker.repeat(opener.count);
    parts[closer.part] = closer.marker.repeat(closer.count);
    delimiters.splice(opening + 1, current - opening - 1);
    current = opening + 1;
    if (opener.count === 0) {
      delimiters.splice(opening, 1);
      current--;
    }
    if (closer.count === 0) delimiters.splice(current, 1);
  }
}

// GFM's bare URL paths may contain emphasis characters. Keep those paths
// opaque, excluding trailing punctuation that belongs to the surrounding text.
function bareLink(text: string): string | undefined {
  const match = /^(?:https?:\/\/|www\.)[\w-]+(?:\.[\w-]+)+(?:[^\s<]*)/iu.exec(
    text,
  );
  if (!match) return undefined;
  let link = match[0];
  while (true) {
    const trimmed = link.replace(/[?!.,:*_~]+$/, "");
    if (trimmed !== link) {
      link = trimmed;
      continue;
    }
    if (
      link.endsWith(")") &&
      (link.match(/\)/g)?.length ?? 0) > (link.match(/\(/g)?.length ?? 0)
    ) {
      link = link.slice(0, -1);
      continue;
    }
    return link;
  }
}

// Inline parts keep code, links, images and escapes whole. Malformed syntax
// is literal except when repairing a plain cut saved by an earlier version.
function summaryParts(
  line: string,
  recoverCut = false,
): { parts: string[]; incomplete: boolean } {
  const parts: string[] = [];
  const delimiters: Delimiter[] = [];
  const markerParts = new Set<number>();
  const finish = (incomplete: boolean) => {
    removeEmphasis(parts, delimiters);
    // A legacy cut may have lost the closer of an opening emphasis run.
    if (recoverCut)
      for (const delimiter of delimiters)
        if (delimiter.opens && !delimiter.closes) parts[delimiter.part] = "";
    return {
      parts: parts.flatMap((part, index) =>
        markerParts.has(index)
          ? [...part].map((marker) => `\\${marker}`)
          : [part],
      ),
      incomplete,
    };
  };
  const characters = [...line];
  for (let index = 0; index < characters.length;) {
    const character = characters[index]!;
    if (character === "\\") {
      parts.push(`\\${characters[index + 1] ?? "\\"}`);
      index += 2;
      continue;
    }
    if (index === 0 || /[\s*_~(]/u.test(characters[index - 1]!)) {
      const link = bareLink(characters.slice(index).join(""));
      if (link) {
        if (
          recoverCut &&
          link.endsWith("…") &&
          index + [...link].length === characters.length
        )
          return finish(true);
        parts.push(link);
        index += [...link].length;
        continue;
      }
    }
    if (character === "<") {
      const autolink =
        /^<(?:[a-z][a-z\d+.-]*:[^<>\s]*|[^<>\s@]+@[^<>\s@]+)>/iu.exec(
          characters.slice(index).join(""),
        );
      if (autolink) {
        parts.push(autolink[0]);
        index += [...autolink[0]].length;
        continue;
      }
      if (
        recoverCut &&
        /^<(?:[a-z][a-z\d+.-]*:|[^<>\s@]+@)/iu.test(
          characters.slice(index).join(""),
        )
      )
        return finish(true);
    }
    const labelStart =
      character === "["
        ? index
        : character === "!" && characters[index + 1] === "["
          ? index + 1
          : undefined;
    if (labelStart !== undefined) {
      const labelEnd = bracketEnd(characters, labelStart);
      if (labelEnd === undefined && recoverCut) return finish(true);
      if (labelEnd !== undefined) {
        let end = labelEnd;
        if (characters[end] === "(" || characters[end] === "[") {
          const destinationEnd = bracketEnd(characters, end);
          if (destinationEnd === undefined && recoverCut) return finish(true);
          end = destinationEnd ?? end;
        }
        const label = summaryParts(
          characters.slice(labelStart + 1, labelEnd - 1).join(""),
          recoverCut,
        );
        if (label.incomplete) return finish(true);
        parts.push(
          `${character === "!" ? "!" : ""}[${label.parts.join("")}]${characters.slice(labelEnd, end).join("")}`,
        );
        index = end;
        continue;
      }
    }
    if ("`*_~".includes(character)) {
      let end = index + 1;
      while (characters[end] === character) end++;
      const count = end - index;
      if (character === "`") {
        const after = codeEnd(characters, index);
        if (after === undefined && recoverCut) return finish(true);
        if (after === undefined)
          parts.push(...characters.slice(index, end).map(() => "\\`"));
        else parts.push(characters.slice(index, after).join(""));
        index = after ?? end;
        continue;
      }
      if (character !== "~" || count <= 2) {
        const before = characters[index - 1] ?? " ";
        const after = characters[end] ?? " ";
        const punctuation = (value: string) => /[\p{P}\p{S}]/u.test(value);
        const left =
          !/\s/u.test(after) &&
          (!punctuation(after) || /\s/u.test(before) || punctuation(before));
        const right =
          !/\s/u.test(before) &&
          (!punctuation(before) || /\s/u.test(after) || punctuation(after));
        const opens =
          left && (character !== "_" || !right || punctuation(before));
        const closes =
          right && (character !== "_" || !left || punctuation(after));
        if (opens || closes) {
          markerParts.add(parts.length);
          delimiters.push({
            part: parts.length,
            marker: character,
            count,
            opens,
            closes,
          });
          parts.push(character.repeat(count));
          index = end;
          continue;
        }
      }
    }
    // Consume literal runs together so a later character cannot turn part
    // of a non-flanking run into a delimiter.
    let end = index + 1;
    if ("*_~".includes(character)) while (characters[end] === character) end++;
    parts.push(
      ...characters
        .slice(index, end)
        .map((literal) => ("*_~".includes(literal) ? `\\${literal}` : literal)),
    );
    index = end;
  }
  return finish(false);
}

function summaryText(line: string, legacy = false): string {
  const { parts, incomplete } = summaryParts(
    line,
    legacy && line.endsWith("…"),
  );
  if (!incomplete && [...parts.join("")].length <= 100) return parts.join("");
  let shortened = "";
  let remaining = 99;
  for (const part of parts) {
    const length = [...part].length;
    if (length > remaining) break;
    shortened += part;
    remaining -= length;
  }
  return `${shortened}…`;
}

// A run result's lead line: the first line with text once a heading's
// markers, opening and closing, are removed, normalized and cut to 100
// characters after escaping unmatched markers, without splitting inline units.
export function summaryLine(body: string): string | undefined {
  const line = contain(body)
    .split(/\r\n?|\n/)
    .map((text) => {
      const trimmed = text.trim();
      const heading = /^#{1,6}(?:\s+|$)/.exec(trimmed);
      return heading
        ? trimmed
            .slice(heading[0].length)
            .replace(/(?:^|\s+)#+$/, "")
            .trim()
        : trimmed;
    })
    .find((text) => text !== "");
  return line === undefined ? undefined : summaryText(line);
}

// A phase's status marker and the pass's status word while that phase is
// the latest written. A stop shows who it waits on: a person, triage, or
// nobody once carried. A phase whose round an earlier phase passed was
// handed back.
function look(
  phase: Phase,
  facts: PhaseFacts | undefined,
  labels: Labels,
  handedBack: boolean,
): { icon: string; status: string } {
  const shown = (icon: string, status: string) => ({
    icon: handedBack && facts?.state !== "running" ? "🔁" : icon,
    status,
  });
  switch (facts?.state) {
    case undefined:
      return shown("⬜", words[phase].running);
    case "running":
      return shown("🔄", words[phase].running);
    case "done":
      return phase === "merge"
        ? shown("👤", words.merge.done)
        : shown("✅", words[phase].done);
    case "paused":
      return shown("⏸️", "Paused");
    case "stopped":
      return facts.waits !== undefined && facts.waits === labels.triage
        ? shown("⬜", "Waiting for triage")
        : facts.waits !== undefined && facts.waits === labels.carried
          ? shown("↗️", "Carried")
          : shown("👤", "Waiting for an answer");
    case "carried":
      return shown("↗️", "Carried");
    case "awaiting merge":
      return shown("👤", "Awaiting merge");
    case "merged":
      return shown("✅", "Merged");
    case "failed":
      return shown("❌", "Failed");
  }
}

// A run result comment's body without the factory's frame: its footer, or
// before footers its leading disclaimer and closing `Run:` line. Either
// disclaimer may span lines, and marker lines, such as an accepted triage
// result's review attestation, follow the frame.
function resultBody(comment: string): string | undefined {
  const lines = comment.split(/\r\n?|\n/);
  let end = lines.length;
  while (end > 0 && /^<!-- .* -->$/.test(lines[end - 1]!)) end--;
  if (end === lines.length || end === 0) return undefined;
  if (lines[end - 1]!.endsWith("</sub>")) {
    const footer = lines.findLastIndex(
      (line, index) => index < end && line.startsWith("<sub>"),
    );
    return footer > 0 && lines[footer - 1] === ""
      ? lines.slice(0, footer - 1).join("\n")
      : undefined;
  }
  const disclaimer = lines.indexOf("");
  if (
    lines[end - 1]!.startsWith("Run: ") &&
    lines[end - 2] === "" &&
    disclaimer > 0 &&
    disclaimer < end - 2
  )
    return lines.slice(disclaimer + 1, end - 2).join("\n");
  return undefined;
}

// The time of day a write shows, in UTC.
const timeOfDay = (date: Date) => `${date.toISOString().slice(11, 16)}Z`;

// One write: facts merged into one phase's, whose run facts and link stay
// until replaced or cleared by an undefined fact, while its reason, reset and
// unpushable paths and the stop label it waits in describe only its new
// state; a run result just posted, whose lead line the comment shows and
// whose body a template may insert; whether the pass ends; a released
// stop's continuation; and who must act now, if anyone: the issue's author,
// or the repository's configured logins, by default its user owner.
export type RunUpdate = {
  phase: Phase;
  facts: PhaseFacts;
  mention?: "author" | "maintainers";
  result?: Pick<RunResult, "body"> & {
    terminal?: TerminalResult;
    withdrawn?: string;
  };
  placement?: {
    selected?: ResultPlacement;
    save(placement: ResultPlacement): void;
    legacy(): Promise<string>;
  };
  holds?: Hold[];
  holdDetailsLink?: string;
  final?: true;
  resume?: InputResume;
};

export type StopProjection = {
  facts: Pick<PhaseFacts, "state" | "reason" | "waits">;
  mention?: RunUpdate["mention"];
  action?: Action;
};

type ProjectStop = (
  resume: InputResume | undefined,
  observed?: true,
) => Promise<StopProjection>;

export type CommentObservation = { comments: Comment[]; evidence: Set<string> };

export type ResultPlacement = "inline" | "linked";

type PassEntry = { run: string; phase: Phase; link?: string };

export type CommentPublication = {
  tracker: string;
  journalConsumed: boolean;
  appendActionRequest(request: ActionRequest): void;
};

export class CommentPublicationHold extends Error {}
class RunCommentCapacityHold extends CommentPublicationHold {}

// An occasion a person must act on: its key, unique within its pass, the
// label that names it, for a stop the labels of its asked and answering
// roles under their role names and the work readiness resumes, and for a
// failure why, which paths a person with permission must push and, for a
// triage run, the triage label that triggers it again. A permanent
// implementation refusal suppresses retry instructions. A triage-state stop
// no trusted trigger answers yet gives why as its reason.
export type Action = {
  key: string;
  failed?: string;
  retry?: null;
  stopped?: string;
  gate?: string;
  reason?: string;
  unpushable?: string;
  resume?: "implement" | "review";
  removeStop?: string;
} & Partial<Record<RoleName, string>>;

function renderAction(
  template: string | undefined,
  values: Omit<Action, "key"> & {
    mention?: string;
    summary?: string;
    link?: string;
  },
): string {
  let { summary } = values;
  if (template === undefined && values.stopped && values.mention && summary) {
    const recipients = values.mention.toLowerCase().split(", ");
    function addressedText(text: string): string | undefined {
      let remainder = text;
      for (;;) {
        const address = /^(@[\w-]+)(?:,\s+|,?$)/.exec(remainder);
        if (!address || !recipients.includes(address[1]!.toLowerCase())) break;
        remainder = remainder.slice(address[0].length);
      }
      return remainder === text ? undefined : remainder;
    }
    summary = summary.replace(/^👤(?:\s+|$)/u, "");
    summary = addressedText(summary) ?? summary;
    // A middle dot in a code span or link is part of the question.
    const { parts } = summaryParts(summary);
    const separator = parts.findLastIndex(
      (part, index) =>
        part === "·" && parts[index - 1] === " " && parts[index + 1] === " ",
    );
    if (separator !== -1) {
      const ending = parts.slice(separator + 2).join("");
      // The summary limit can cut the address or its instruction short.
      const shortened = ending.endsWith("…");
      const instruction = addressedText(
        shortened ? ending.slice(0, -1) : ending,
      );
      if (instruction !== undefined) {
        const question = parts.slice(0, separator).join("").trimEnd();
        const wording = instruction
          .toLowerCase()
          .trimEnd()
          .replace(/[.!]$/, "");
        const generic = ["answer here", "answer on this issue"].some(
          (phrase) =>
            shortened ? phrase.startsWith(wording) : phrase === wording,
        );
        summary =
          instruction && !generic
            ? `${question} · ${instruction}${shortened ? "…" : ""}`
            : question;
      }
    }
  }
  return renderComment("action", template, { ...values, summary });
}

// A stop's action, which names the role it asks and each label that answers
// it. A person answers by applying the issue's next state or closing it:
// readiness resumes the stopped implement or review work, and the triage
// state answers only where a triage run picks it up.
export function stopAction(
  key: string,
  stopped: string,
  labels: Labels,
  {
    triage,
    resume,
    reason,
    keptGrant,
  }: {
    triage: boolean;
    resume?: "implement" | "review";
    reason?: string;
    keptGrant?: boolean;
  },
): Action {
  return {
    key,
    stopped,
    ...Object.fromEntries(
      roleNames((role) => role.asks).flatMap((name) =>
        labels[name] === stopped ? [[name, stopped]] : [],
      ),
    ),
    ...Object.fromEntries(
      roleNames((role) => role.answers).flatMap((name) => {
        const label = labels[name];
        return label !== undefined && (name !== "triage" || triage)
          ? [[name, label]]
          : [];
      }),
    ),
    ...(keptGrant ? { removeStop: stopped } : resume && { resume }),
    ...(reason && { reason }),
  };
}

type CommentPhaseFacts = PhaseFacts & { modelSummary?: string };

type State = {
  // Version 2 escapes unmatched markers; keep normalized summaries stable.
  summaryVersion?: 1 | 2;
  phases: Partial<Record<Phase, CommentPhaseFacts>>;
  updated?: string;
  mention?: string;
  results?: TerminalResult[];
  withdrawnResults?: string[];
  final?: true;
  resume?: InputResume;
  entries?: PassEntry[];
  holds?: string[];
  holdDetails?: string[];
  holdDetailsLink?: string;
  retainHoldDetails?: true;
  holdHistory?: {
    phase: Phase;
    reason: string;
    key?: typeof holdKeys.admission;
  }[];
  phase?: Phase;
  action?: true;
  questionRun?: string;
};

const runMarker = /^<!-- scriptorium:run (\{.*\}) -->$/;
const actionMarker = /^<!-- scriptorium:action \{.*\} -->$/;
// Run result bodies are contained, so no body closes these.
const bodyStart = "<!-- scriptorium:run-body -->\n";
const bodyEnd = "\n<!-- /scriptorium:run-body -->";
const lastLine = (comment: Comment) => lastCommentLine(comment.body);
// JSON whose text cannot close the HTML comment holding it.
const encode = (value: unknown) =>
  JSON.stringify(value).replace(/[<>]/g, (character) =>
    character === "<" ? "\\u003c" : "\\u003e",
  );

const safeLine = (text: string | undefined) =>
  text?.replaceAll("<", "&lt;").replace(/\r\n?|\n/g, " ");
const entryBlock = (body: string) =>
  `<!-- scriptorium:phase-body -->\n${literalResult(body)}`;
const displayPhase = (phase: Phase) => phase[0]!.toUpperCase() + phase.slice(1);
const actionStart = "<!-- scriptorium:answer -->\n";
const actionEnd = "\n<!-- /scriptorium:answer -->";

function inlineBodies(comment?: Comment): string[] {
  return [
    ...(comment?.body.matchAll(
      /^<!-- scriptorium:phase-body -->\n(`{3,}|~{3,})\n([\s\S]*?)\n\1$/gm,
    ) ?? []),
  ].map((match) => match[2]!);
}

function retainedAction(comment?: Comment): string | undefined {
  const body = comment?.body;
  const start = body?.indexOf(actionStart) ?? -1;
  const end = body?.indexOf(actionEnd, start) ?? -1;
  if (start >= 0 && end >= 0)
    return body!.slice(start + actionStart.length, end);
}

// The run comment's owned state, independent of transport author selection.
function readState(body: string): State | null {
  if (body.includes("<!-- repo-canon:triage-attestation ")) return null;
  const match = runMarker.exec(lastCommentLine(body));
  if (!match) return null;
  try {
    const state = JSON.parse(match[1]);
    return typeof state?.phases === "object" &&
      state.phases !== null &&
      !Object.hasOwn(state, "run") &&
      !Object.hasOwn(state, "outcome")
      ? state
      : null;
  } catch {
    return null;
  }
}

function runState(comment: Comment): State | null {
  return comment.author?.bot ? readState(comment.body) : null;
}

// Internal access for the supported reader: it validates the retained facts
// after selecting the caller's trusted author, independently of bot marking.
export function runCommentResults(
  body: string,
): { results: TerminalResult[]; withdrawn: string[] } | undefined {
  const state = readState(body);
  if (!state) return undefined;
  const { results = [], withdrawnResults = [] } = state;
  if (
    !Array.isArray(results) ||
    !Array.isArray(withdrawnResults) ||
    withdrawnResults.some((run) => typeof run !== "string" || run.trim() === "")
  )
    throw new Error("Invalid published terminal result data");
  return {
    results: results.map(parseTerminalResult),
    withdrawn: withdrawnResults,
  };
}

// The mutable report role, without exposing its encoded state to the platform.
export function isRunComment(comment: Comment): boolean {
  return runState(comment) !== null;
}

// The latest run comment of the issue's comments, with its state.
function latestPass(comments: Comment[]) {
  return comments
    .flatMap((comment) => {
      const state = runState(comment);
      return state ? [{ comment, state }] : [];
    })
    .sort((left, right) => left.comment.id - right.comment.id)
    .at(-1);
}

// The continuation of a stop the issue's unfinished pass released.
export function passContinuation(
  comments: Comment[],
  configuration?: Pick<PlatformConventions, "contractResult">,
  retainedEvidence?: Set<string>,
): InputResume | undefined {
  const evidence =
    retainedEvidence ??
    (configuration &&
      contractEvidenceIds(comments, configuration.contractResult));
  const pass = latestPass(
    evidence ? comments.filter((c) => !evidence.has(String(c.id))) : comments,
  );
  return pass?.state.final ? undefined : pass?.state.resume;
}

// Whether the comment is one of the factory's hold, run or action comments,
// none of which the issue-contract validator's decision reads.
export function isFactoryComment(comment: Comment): boolean {
  return (
    isHoldComment(comment.body) ||
    isRunComment(comment) ||
    (comment.author?.bot === true && actionMarker.test(lastLine(comment)))
  );
}

// The one writer of an issue's run, action and close comments, worded by the
// repository's comment templates. `repositoryOwner` reads the login of the
// repository's owner when that owner is a user, and nothing otherwise.
export function issueComments(
  tracker: IssueTracker,
  configuration: PlatformConventions,
  evidenceIds?: (
    issue: number,
    comments: Comment[],
    fresh?: true,
  ) => Promise<Set<string>>,
  now: () => Date = () => new Date(),
  repositoryOwner?: () => Promise<string | undefined>,
  publication?: CommentPublication,
) {
  const templates = configuration.comments;
  const consolidates =
    publication?.journalConsumed === true &&
    templates?.run === undefined &&
    templates?.action === undefined;
  // The `@login`s on one line, or nothing when nobody can be named: a bot
  // author, an organization owner, or a read that failed.
  async function mention(
    issue: number,
    who: RunUpdate["mention"],
  ): Promise<string | undefined> {
    if (!who) return undefined;
    let logins: (string | undefined)[];
    try {
      if (who === "author") {
        const { author } = await tracker.issue(issue);
        logins = [author?.bot === false ? author.login : undefined];
      } else logins = templates?.mention ?? [await repositoryOwner?.()];
    } catch (error) {
      if (consolidates && who === "author") throw error;
      return undefined;
    }
    const named = logins.flatMap((login) =>
      login ? [`@${login.replace(/^@/, "")}`] : [],
    );
    return named.length ? named.join(", ") : undefined;
  }
  // Quota pauses can write the current run notice without another platform
  // read. These facts came from this writer's last successful observation.
  const remembered = new Map<number, CommentObservation>();
  // Implement and merge always show, review once it is on, and triage once
  // it ran in the pass. Outside a phase, the facts are the written phase's.
  function render(
    state: State,
    phase: Phase,
    result: string | undefined,
    updated: string,
  ) {
    const shown = phases.filter(
      (name) =>
        state.phases[name] ||
        name === "implement" ||
        name === "merge" ||
        (name === "review" && configuration.runKinds?.review),
    );
    // A phase's section names all its facts, so none it lacks is read from
    // the written phase's outside it.
    const unset = Object.fromEntries(
      lineNames.map((name) => [name, undefined]),
    );
    const awaitingMerge = state.phases.merge?.state === "awaiting merge";
    const pastOutcome = (text: string | undefined) =>
      text ? `past run outcome: ${text}` : undefined;
    const values = (name: Phase) => {
      const {
        modelDecision,
        modelSummary,
        pastOutcome: pastEnding,
        ...facts
      } = state.phases[name] ?? {};
      const done = facts?.state === "done" || facts?.state === "merged";
      const round = facts?.round;
      const handedBack =
        round !== undefined &&
        phases
          .slice(0, phases.indexOf(name))
          .some((earlier) => (state.phases[earlier]?.round ?? 0) > round);
      const summary = state.entries ? safeLine(facts?.summary) : facts?.summary;
      const reason = state.entries ? safeLine(facts?.reason) : facts?.reason;
      const ending = state.entries ? safeLine(pastEnding) : pastEnding;
      const outcome = (
        facts.state === "awaiting merge"
          ? [reason, pastOutcome(ending), pastOutcome(summary)]
          : [summary, awaitingMerge && done ? pastOutcome(reason) : reason]
      )
        .filter(Boolean)
        .join(" · ");
      return {
        ...unset,
        ...facts,
        summary,
        reason,
        icon: look(name, facts, configuration.labels, handedBack).icon,
        standIn: standInText(facts),
        modelDecision: modelDecision
          ? safeLine(describeModelDecision(modelDecision))
          : modelSummary,
        outcome:
          (name === "merge" && facts.state === "done"
            ? pastOutcome(outcome)
            : outcome) || undefined,
        check: done ? "x" : " ",
      };
    };
    const current = state.phases[phase];
    return renderComment("run", templates?.run, {
      ...values(phase),
      ...look(phase, current, configuration.labels, false),
      mention: state.mention,
      failure: current?.state === "failed" ? values(phase).reason : undefined,
      pause:
        current?.state === "paused"
          ? [current.reason, current.reset && `resumes at ${current.reset}`]
              .filter(Boolean)
              .join(", ") || undefined
          : undefined,
      updated,
      ...Object.fromEntries(shown.map((name) => [name, values(name)])),
      result: result && `${bodyStart}${result}${bodyEnd}`,
    });
  }

  async function write(
    issue: number,
    update: RunUpdate,
    action?: Action,
    options?: { cached?: true; projectStop?: ProjectStop },
  ): Promise<void> {
    const cached = options?.cached ? remembered.get(issue) : undefined;
    if (options?.cached && !cached)
      throw new Error("the run comment has no cached observation");
    const comments = cached?.comments ?? (await tracker.comments(issue));
    const evidence =
      cached?.evidence ??
      (evidenceIds
        ? await evidenceIds(issue, comments, true)
        : contractEvidenceIds(comments, configuration.contractResult));
    const latest = latestPass(
      comments.filter((comment) => !evidence.has(String(comment.id))),
    );
    const pass =
      latest && (!latest.state.final || update.final) ? latest : undefined;
    const original = update;
    const projectStop = options?.projectStop;
    if (projectStop) {
      const {
        facts,
        mention,
        action: projectedAction,
      } = await projectStop(update.resume);
      update = {
        ...update,
        facts: {
          ...update.facts,
          state: facts.state,
          reason: facts.reason,
          waits: facts.waits,
        },
        mention,
      };
      action = projectedAction;
    }
    const results = [...(pass?.state.results ?? [])];
    const withdrawn = new Set(pass?.state.withdrawnResults ?? []);
    if (update.result?.withdrawn) withdrawn.add(update.result.withdrawn);
    // A phase whose result was linked before summaries were kept reads its
    // summary from that result's comment.
    const phasesBefore = Object.fromEntries(
      Object.entries(pass?.state.phases ?? {}).map(([name, facts]) => {
        if (facts.summary !== undefined)
          return [
            name,
            {
              ...facts,
              summary:
                pass?.state.summaryVersion === 2
                  ? facts.summary
                  : summaryText(facts.summary, true),
            },
          ];
        if (facts.link === undefined) return [name, facts];
        const linked = comments.find((comment) => comment.url === facts.link);
        const body = linked && resultBody(linked.body);
        return [name, { ...facts, summary: body && summaryLine(body) }];
      }),
    );
    const terminal = update.result?.terminal;
    if (terminal && !results.some((entry) => entry.run === terminal.run))
      results.push(terminal);
    const holdHistory = [...(pass?.state.holdHistory ?? [])];
    for (const { key, reason } of update.holds ?? []) {
      const admission = key === holdKeys.admission;
      const index = holdHistory.findIndex(
        (hold) =>
          hold.phase === update.phase &&
          (admission ? hold.key === key : hold.reason === reason),
      );
      if (index === -1)
        holdHistory.push({
          phase: update.phase,
          reason,
          ...(admission && { key }),
        });
      else if (admission)
        // Keep the latest admission explanation per phase as denials change.
        holdHistory[index] = { phase: update.phase, reason, key };
    }
    const holds = update.holds?.map((hold) => hold.reason) ?? pass?.state.holds;
    const holdDetails =
      update.holds?.flatMap((hold) => hold.details ?? []) ??
      pass?.state.holdDetails;
    const retainHoldDetails =
      update.holds === undefined
        ? pass?.state.retainHoldDetails
        : update.holds.some((hold) => hold.retainDetails);
    const holdDetailsLink =
      update.holds === undefined
        ? pass?.state.holdDetailsLink
        : update.holdDetailsLink;
    const state: State = {
      phases: {
        ...phasesBefore,
        [update.phase]: {
          ...phasesBefore[update.phase],
          reason: undefined,
          pastOutcome: undefined,
          reset: undefined,
          waits: undefined,
          unpushable: undefined,
          ...(Object.hasOwn(update.facts, "modelDecision") && {
            modelSummary: undefined,
          }),
          ...(update.result && { summary: summaryLine(update.result.body) }),
          ...update.facts,
        },
      },
      summaryVersion: 2,
      ...(results.length && {
        results: results.filter((entry) => !withdrawn.has(entry.run)),
      }),
      ...(withdrawn.size && { withdrawnResults: [...withdrawn] }),
      ...(update.final && { final: true }),
      ...(update.resume && { resume: update.resume }),
      ...(pass?.state.entries && { entries: [...pass.state.entries] }),
      ...(holds?.length && { holds }),
      ...(holdDetails?.length && { holdDetails }),
      ...(holdDetailsLink && { holdDetailsLink }),
      ...(retainHoldDetails && { retainHoldDetails: true }),
      ...(holdHistory.length && { holdHistory }),
      ...((consolidates || pass?.state.entries || update.placement) && {
        phase: update.phase,
      }),
    };
    for (const facts of Object.values(state.phases))
      if (facts.modelDecision)
        facts.modelDecision = commentModelDecision(facts.modelDecision);
    const addressed = await mention(issue, update.mention);
    if (update.holds !== undefined && !projectStop)
      state.mention = pass?.state.mention;
    if (addressed) state.mention = addressed;
    // A phase that starts, or a merge, finishes the earlier phases.
    if (update.facts.state === "running" || update.facts.state === "merged")
      for (const name of phases.slice(0, phases.indexOf(update.phase))) {
        const facts = state.phases[name];
        if (facts?.state && "unfinished" in states[facts.state])
          state.phases[name] = {
            ...facts,
            state: "done",
            reason: undefined,
            reset: undefined,
            waits: undefined,
          };
      }
    const previous = pass?.comment.body;
    const start = previous?.indexOf(bodyStart) ?? -1;
    const end = previous?.indexOf(bodyEnd, start) ?? -1;
    const result =
      update.result?.body ??
      (start !== -1 && end !== -1
        ? previous!.slice(start + bodyStart.length, end)
        : undefined);
    const entries = (state.entries ??=
      consolidates || update.placement ? [] : undefined);
    const previousBodies = pass?.state.entries
      ? inlineBodies(pass.comment)
      : [];
    const previousQuestion = pass?.state.questionRun;
    const previousInline = entries?.filter((entry) => !entry.link) ?? [];
    const inlineOrder = [
      ...previousInline.filter((entry) => entry.run === previousQuestion),
      ...previousInline.filter((entry) => entry.run !== previousQuestion),
    ];
    if (previousBodies.length !== inlineOrder.length)
      throw new CommentPublicationHold(
        "The previous inline phase records could not be recovered",
      );
    const bodies = new Map(
      inlineOrder.map((entry, index) => [entry.run, previousBodies[index]!]),
    );
    let activeAction: string | undefined;
    if (entries && action) {
      activeAction = contain(
        renderAction(undefined, {
          ...action,
          mention:
            addressed ??
            (update.mention === "author"
              ? "The issue author"
              : action.owner || action.grill
                ? "The owner"
                : "A maintainer"),
          summary: safeLine(state.phases[update.phase]?.summary),
        }).trim(),
      );
      if (action.stopped || action.failed)
        state.questionRun = entries.findLast(
          (entry) => entry.phase === update.phase,
        )?.run;
    } else if (
      entries &&
      pass?.state.action &&
      !update.result &&
      !projectStop &&
      (update.holds !== undefined ||
        (update.facts.state !== "running" && update.facts.state !== "merged"))
    ) {
      activeAction = retainedAction(pass.comment);
      if (!activeAction)
        throw new CommentPublicationHold(
          "The previous answer path could not be recovered",
        );
      state.questionRun = previousQuestion;
    }
    if (activeAction) state.action = true;

    const entryText = (entry: PassEntry) =>
      entry.link
        ? `[Result](${entry.link})`
        : entryBlock(bodies.get(entry.run)!);
    function phaseEvidence() {
      return phases
        .flatMap((phase) => {
          const items = (entries ?? []).filter(
            (entry) => entry.phase === phase,
          );
          const facts = state.phases[phase];
          const evidence =
            facts?.evidence &&
            !items.some((entry) => entry.link === facts.evidence)
              ? `[Contract evidence](${facts.evidence})`
              : undefined;
          const notice = facts?.notice && `[Validator notice](${facts.notice})`;
          const content = [
            evidence,
            notice,
            ...holdHistory
              .filter((hold) => hold.phase === phase)
              .map((hold) => `- Hold observed: ${safeLine(hold.reason)}`),
            ...items.map((entry) =>
              entry.run === state.questionRun
                ? "See the current request above."
                : entryText(entry),
            ),
          ].filter(Boolean);
          if (!content.length) return [];
          return [
            `<details>\n<summary>${displayPhase(phase)} results</summary>\n\n${content.join("\n\n")}\n\n</details>`,
          ];
        })
        .join("\n\n");
    }
    // A write that changes nothing keeps the time the comment was updated.
    const body = (updated: string) => {
      const question = entries?.find(
        (entry) => entry.run === state.questionRun,
      );
      const detail =
        entries &&
        [
          activeAction && `${actionStart}${activeAction}${actionEnd}`,
          question && entryText(question),
          state.holds?.map((reason) => `- ${contain(reason)}`).join("\n"),
          declinedModelDetails(state.holdDetails ?? []),
          state.holdDetailsLink &&
            `[Declined model candidates](${state.holdDetailsLink})`,
          phaseEvidence(),
        ]
          .filter(Boolean)
          .join("\n\n");
      const candidates =
        templates?.run === undefined
          ? phases.map((phase) => {
              const model = state.phases[phase]?.modelDecision;
              return (
                model &&
                declinedModelDetails(
                  modelCandidateExamples(model),
                  `${displayPhase(phase)} model candidate denials`,
                )
              );
            })
          : [];
      return (
        [render(state, update.phase, result, updated), detail, ...candidates]
          .filter(Boolean)
          .join("\n\n") +
        `\n<!-- scriptorium:run ${encode({ ...state, updated })} -->`
      );
    };
    const updated = timeOfDay(now());
    const fits = () => [...body(updated)].length <= issueCommentLimit;
    // The durable run record keeps the full decision. A crowded pass keeps
    // its results and the richest model text that fits: the full decision,
    // its summary, its brief summary, then none, as without a decision.
    const recorded = {
      holdDetails: state.holdDetails,
      phases: Object.entries(state.phases).map(
        ([phase, { modelDecision, modelSummary }]) =>
          [phase as Phase, modelDecision, modelSummary] as const,
      ),
    };
    const modelForms = [0, 1, 2, 3] as const;
    const modelForm = (form: (typeof modelForms)[number]) => {
      state.holdDetails =
        form && !state.retainHoldDetails ? undefined : recorded.holdDetails;
      for (const [phase, decision, summary] of recorded.phases) {
        const facts = state.phases[phase]!;
        facts.modelDecision = form ? undefined : decision;
        facts.modelSummary =
          form === 3
            ? undefined
            : form === 0 || !decision
              ? summary
              : safeLine(
                  describeModelDecision(decision, undefined, form === 2),
                );
      }
    };
    const fitsWithModel = (last: number) => {
      for (const form of modelForms.filter((form) => form <= last)) {
        modelForm(form);
        if (fits()) return true;
      }
      return false;
    };
    const retained =
      entries &&
      terminal &&
      entries.find((entry) => entry.run === terminal.run);
    if (retained) {
      state.phases[update.phase]!.link = retained.link;
    } else if (entries && terminal) {
      const entry: PassEntry = {
        run: terminal.run,
        phase: update.phase,
        link: update.facts.link,
      };
      entries.push(entry);
      entries.sort((a, b) => phases.indexOf(a.phase) - phases.indexOf(b.phase));
      if (!entry.link) {
        const placement = update.placement;
        if (!placement)
          throw new Error(
            "Consolidated result requires a legacy publication path",
          );
        bodies.set(entry.run, update.result!.body);
        // Model text never forces a link: the result stays inline whenever
        // it fits beside the brief model summary.
        const selected =
          placement.selected ?? (fitsWithModel(2) ? "inline" : "linked");
        placement.save(selected);
        if (selected === "linked") {
          bodies.delete(entry.run);
          entry.link = await placement.legacy();
          state.phases[update.phase]!.link = entry.link;
        }
      }
    }
    if (entries && !fitsWithModel(modelForms.length - 1))
      throw new RunCommentCapacityHold(
        "The complete run comment exceeds 65,536 characters; recover capacity and retry the retained publication",
      );
    const kept = pass?.state.updated && body(pass.state.updated);
    const run = await upsert(
      tracker,
      issue,
      pass?.comment,
      kept && kept === pass.comment.body ? kept : body(updated),
    );
    remembered.set(issue, {
      comments: [...comments.filter((comment) => comment.id !== run.id), run],
      evidence,
    });
    if (!action) return;
    // The run-comment write can itself be delayed. Confirm that its action
    // still applies before sending a pointer or recording a request.
    if (projectStop) {
      const current = await projectStop(update.resume);
      if (
        current.action?.stopped !== action.stopped ||
        current.action?.gate !== action.gate
      ) {
        await write(issue, original, undefined, {
          cached: true,
          projectStop: async () => ({ ...current, action: undefined }),
        });
        return;
      }
    }
    const { key, ...values } = action;
    const recipient = action.reporter
      ? "reporter"
      : action.owner || action.grill
        ? "owner"
        : "maintainers";
    const requestKey =
      publication &&
      encode([publication.tracker, issue, run.id, key, recipient]);
    const recordRequest = () => {
      if (!publication || !requestKey || recipient === "reporter") return;
      publication.appendActionRequest({
        version: 1,
        key: requestKey,
        recipient,
        permalink: run.url,
        time: run.updatedAt,
      });
    };
    if (consolidates && recipient !== "reporter") {
      recordRequest();
      return;
    }
    if (consolidates && !addressed) return;
    const marker = `<!-- scriptorium:action ${encode({ run: run.id, occasion: key })} -->`;
    const keyedMarker =
      requestKey &&
      `<!-- scriptorium:action ${encode({ key: requestKey })} -->`;
    if (
      comments.some(
        (comment) =>
          comment.author?.bot &&
          (lastLine(comment) === marker || lastLine(comment) === keyedMarker),
      )
    ) {
      recordRequest();
      return;
    }
    await tracker.createComment(
      issue,
      consolidates
        ? `${addressed}, please reply to this issue after reading [the factory's question](${run.url}).\n${keyedMarker}`
        : `${renderAction(templates?.action, {
            ...values,
            mention: state.mention,
            summary: state.phases[update.phase]?.summary,
            link: run.url,
          })}\n${marker}`,
    );
    recordRequest();
  }

  const writer = {
    consolidates,
    write,
    async reconcileHolds(
      issue: number,
      holds: Hold[],
      projectStop?: ProjectStop,
      observation?: CommentObservation,
      fresh?: true,
      unverified?: readonly HoldKey[],
    ): Promise<void> {
      const observed = observation && true;
      if (!consolidates && !projectStop) {
        await reconcileHoldNotices(
          tracker,
          issue,
          holds,
          false,
          observation?.comments,
          observed,
          unverified,
        );
        return;
      }
      const comments = observation?.comments ?? (await tracker.comments(issue));
      const evidence =
        observation?.evidence ??
        (evidenceIds
          ? await evidenceIds(issue, comments, fresh)
          : contractEvidenceIds(comments, configuration.contractResult));
      const pass = latestPass(
        comments.filter((comment) => !evidence.has(String(comment.id))),
      );
      if (!pass || pass.state.final) {
        await reconcileHoldNotices(
          tracker,
          issue,
          holds,
          consolidates,
          comments,
          observed,
          unverified,
        );
        return;
      }
      const phase =
        pass.state.phase ??
        phases.findLast((name) => pass.state.phases[name]) ??
        "implement";
      const facts = pass.state.phases[phase] ?? {};
      const projected =
        projectStop &&
        pass.state.resume &&
        (await projectStop(pass.state.resume, observed));
      const changed =
        projected &&
        (projected.facts.state !== facts.state ||
          projected.facts.waits !== facts.waits ||
          (!projected.facts.waits && projected.facts.reason !== facts.reason));
      const needsWrite = (projectedHolds: Hold[], link?: string) => {
        const reasons = projectedHolds.map((hold) => hold.reason);
        const details = projectedHolds.flatMap((hold) => hold.details ?? []);
        return (
          changed ||
          (consolidates &&
            (link !== pass.state.holdDetailsLink ||
              JSON.stringify(reasons) !==
                JSON.stringify(pass.state.holds ?? []) ||
              JSON.stringify(details) !==
                JSON.stringify(pass.state.holdDetails ?? [])))
        );
      };
      // Inventory is sufficient to detect a no-op. Confirm the comment's
      // current role and the stop before editing a report.
      if (needsWrite(holds) && !fresh && (observation || evidenceIds))
        return writer.reconcileHolds(
          issue,
          holds,
          projectStop,
          undefined,
          true,
          unverified,
        );
      const writeHolds = async (projectedHolds: Hold[], link?: string) => {
        if (!needsWrite(projectedHolds, link)) return;
        remembered.set(issue, { comments, evidence });
        await write(
          issue,
          {
            phase,
            facts,
            resume: pass.state.resume,
            ...(consolidates && {
              holds: projectedHolds,
              holdDetailsLink: link,
            }),
          },
          undefined,
          {
            cached: true,
            ...(changed && { projectStop: async () => projected }),
          },
        );
      };
      let linkedHolds: Hold[] = [];
      try {
        await writeHolds(holds);
      } catch (error) {
        // Keep the wait inline. Reuse the compact hold notice when the
        // diversity decision's candidate denials exceed the remaining room.
        if (
          !(error instanceof RunCommentCapacityHold) ||
          !holds.some((hold) => hold.brief !== undefined)
        )
          throw error;
        linkedHolds = holds.filter((hold) => hold.retainDetails);
        const link = linkedHolds.length
          ? await reconcileHoldNotices(
              tracker,
              issue,
              linkedHolds,
              true,
              comments,
              observed,
              unverified,
            )
          : undefined;
        await writeHolds(
          holds.map(({ key, reason, brief }) => ({
            key,
            reason: brief ?? reason,
          })),
          link,
        );
      }
      if (linkedHolds.length) return;
      await reconcileHoldNotices(
        tracker,
        issue,
        consolidates ? [] : holds,
        consolidates,
        comments,
        observed,
        unverified,
      );
    },

    async close(issue: number, tickets: IssueId[]): Promise<void> {
      await tracker.createComment(
        issue,
        renderComment("close", templates?.close, {
          tickets: tickets.map(reference),
        }),
      );
    },
  };
  return writer;
}
