#!/usr/bin/env node

import { setTimeout as wait } from "node:timers/promises";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import verdictSchema from "../../test/fixtures/issue-contract-v5.schema.json" with { type: "json" };
import { connect, PlatformError } from "../postern/postern.mjs";
import { lexer } from "../marked/marked.esm.js";
import { matchesResultAccount } from "../../.agents/skills/babysit/trusted-result-account.mjs";
import { pinnedFiles } from "../../.agents/skills/babysit/platform.mjs";
import {
  checkLocation,
  parseRequiredChecks,
  requiredChecksTarget,
} from "../../.agents/skills/babysit/required-checks.mjs";
import { canonicalLabelName } from "../../operations/lib/canonical-labels.mjs";
import {
  interpretMarkdown,
  markdownInlineText,
  markdownTokenSpans,
} from "../../operations/lib/rendered-markdown.mjs";

import {
  bodyResultFormat,
  sourceSelection,
  originalMatches,
  bodyTriageAssociation,
  same,
  intakeOriginal,
  digest,
  isFactoryTriageAuthor,
  attestationPayload,
  canonWriterRun,
  reviewAttestationMarker,
  verifyReviewAttestation,
} from "../../scripts/issue-contract-sources.mjs";

import {
  loadContractSources,
  saveContractSourceRecord,
  sourceEditIdentities,
  sourceContentHistories,
  captureContractIntake,
  contractSourceConfiguration,
} from "../../scripts/issue-contract-store.mjs";

// The on-Actions acting login and the sole fallback for result readers.
export const actionsValidatorLogin = "github-actions[bot]";
export const sourceReadCredentialName = "REPO_CANON_SOURCE_READ_TOKEN";
export const issueContractAccountSelection = ".repo-standards/selection.yaml";
export const issueContractAccountFiles = {
  selection: issueContractAccountSelection,
  requiredChecks: requiredChecksTarget,
};

/**
 * @param {ReturnType<typeof connect>} connection
 * @param {(path: string) => ReturnType<typeof connect>} [actingConnectionFor]
 * @param {{ credential?: string, fetch?: typeof globalThis.fetch, timeoutMs?: number }} [options]
 */
export function specificationSourceConnections(
  connection,
  actingConnectionFor,
  { credential, fetch, timeoutMs } = {},
) {
  return (path) => {
    if (credential)
      return connect(
        { ...connection.repository, path },
        { credential, fetch, timeoutMs },
      );
    return path.toLowerCase() === connection.repository.path.toLowerCase()
      ? connection
      : actingConnectionFor?.(path);
  };
}

// /user excludes App installation tokens. GraphQL's Bot login omits the
// suffix that REST authors and events carry.
export async function actingLogin(connection) {
  const { data: identity } = await connection.access.request({
    method: "POST",
    path: "/graphql",
    body: {
      query: "query TriageActingAccount { viewer { __typename login } }",
    },
  });
  const viewer = identity?.data?.viewer;
  if (
    identity?.errors?.length ||
    !["User", "Bot"].includes(viewer?.__typename) ||
    typeof viewer.login !== "string" ||
    !viewer.login.trim()
  )
    throw new Error("Could not identify the acting account.");
  return viewer.__typename === "Bot" && !viewer.login.endsWith("[bot]")
    ? `${viewer.login}[bot]`
    : viewer.login;
}

// The first stable release with Seams. Never change it: its annotated tag and
// GitHub release are the immutable public identity.
export const seamsReleaseTag = "v0.26.0";
export const seamsResultFormat = "repo-canon/issue-contract-state/v3";
// The result that names a factory review attestation a direct contract's
// notice observed, around its v1 or v2 base. Every other result keeps its base.
export const reviewResultFormat = "repo-canon/issue-contract-state/v4";
const seamsSource = "/repos/lutzseverino/repo-canon";
const utcTime = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
  Number.isFinite(Date.parse(value));

export function validSeamsBoundary(identity) {
  return Boolean(
    identity &&
    /^v\d+\.\d+\.\d+$/.test(identity.tag ?? "") &&
    /^[a-f0-9]{40}$/.test(identity.commit ?? "") &&
    utcTime(identity.publishedAt),
  );
}

// Uses the same authenticated GitHub transport as issue evidence, against the
// standard's repository, never the adopter's tags or installation timestamp.
export async function resolveSeamsBoundary(connection, tag = seamsReleaseTag) {
  const unresolved = (reason) =>
    new Error(
      `Unresolved Seams release boundary ${tag ?? "(none)"}: ${reason}`,
    );
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? ""))
    throw unresolved("a stable release tag such as v1.2.3 is required.");
  const read = async (path) => (await connection.access.request({ path })).data;
  try {
    const release = await read(`${seamsSource}/releases/tags/${tag}`);
    const ref = await read(`${seamsSource}/git/ref/tags/${tag}`);
    if (
      release.tag_name !== tag ||
      release.draft !== false ||
      release.prerelease !== false ||
      !utcTime(release.published_at) ||
      ref.ref !== `refs/tags/${tag}` ||
      ref.object?.type !== "tag" ||
      !/^[a-f0-9]{40}$/.test(ref.object.sha ?? "")
    )
      throw new Error(
        "a matching stable release and annotated tag are required.",
      );
    const annotated = await read(`${seamsSource}/git/tags/${ref.object.sha}`);
    const identity = {
      tag,
      commit: annotated.object?.sha,
      publishedAt: release.published_at,
    };
    if (
      annotated.tag !== tag ||
      annotated.sha !== ref.object.sha ||
      annotated.object?.type !== "commit" ||
      !validSeamsBoundary(identity)
    )
      throw new Error(
        "the annotated tag does not resolve to its source commit.",
      );
    return identity;
  } catch (error) {
    throw unresolved(error instanceof Error ? error.message : String(error));
  }
}

// How the validator identifies an issue's contract kind and the parent its
// `Parent` section names, with the issue Markdown parsing they rest on.
// A triaged request's category, which its Agent Brief names and its one
// `type:` label carries.
const categories = new Set(["bug", "enhancement"]);
const categoryLabel = (category) => `type:${category}`;
// Read-only compatibility for existing planning issues. Keep their original
// kinds, label precedence and validation outside the readiness workflow.
const legacyMapLabel = "wayfinder:map";
const legacyChildLabels = new Set([
  "wayfinder:research",
  "wayfinder:prototype",
  "wayfinder:grilling",
  "wayfinder:task",
]);
const issueNonRenderedElements = ["head", "title"];
const contractSectionNames = new Set([
  "acceptance criteria",
  "actual behavior",
  "additional context",
  "blocked by",
  "decisions so far",
  "destination",
  "desired outcome",
  "environment",
  "expected behavior",
  "further notes",
  "implementation decisions",
  "not yet specified",
  "notes",
  "out of scope",
  "parent",
  "problem",
  "problem statement",
  "proposed approach",
  "question",
  "solution",
  "steps to reproduce",
  "testing decisions",
  "user stories",
  "what to build",
]);

// Whether an issue's contract is a directly authored specification: it carries
// no legacy planning label, and its body's recognized contract
// headings identify a specification. Labels are names or GitHub label objects.
export function isSpecification({ labels, body }) {
  const names = (labels ?? []).map((label) =>
    typeof label === "string" ? label : label.name,
  );
  return (
    !names.some(
      (name) => name === legacyMapLabel || legacyChildLabels.has(name),
    ) && identifyContractContent(body) === "specification"
  );
}

function identifyContractContent(body) {
  return identifyContract(parseSections(body ?? ""));
}

function identifyContract(sections) {
  const headings = new Map([
    ["problem statement", "specification"],
    ["solution", "specification"],
    ["user stories", "specification"],
    ["what to build", "implementation ticket"],
    ["blocked by", "implementation ticket"],
    ["steps to reproduce", "bug report"],
    ["expected behavior", "bug report"],
    ["actual behavior", "bug report"],
    ["problem", "feature request"],
    ["desired outcome", "feature request"],
  ]);
  for (const heading of sections.keys()) {
    if (headings.has(heading)) return headings.get(heading);
  }
  return null;
}

function parseSections(markdown, acceptedNames = contractSectionNames) {
  markdown = normalizeMarkdown(markdown);
  const occurrences = issueMarkdown(markdown).sections(acceptedNames, {
    hierarchy: "outermost",
    nameSource: "markdown",
  });
  const sections = new Map();
  for (const [name, matches] of occurrences) {
    sections.set(name, matches.at(-1).source);
  }
  return sections;
}

function issueMarkdown(markdown) {
  return interpretMarkdown(markdown, {
    additionalNonRenderedElements: issueNonRenderedElements,
  });
}

function normalizeMarkdown(value) {
  return value.replace(/\r\n?/g, "\n");
}

// A direct contract's footprint (ADR 0045): its `Supersedes:` line names the
// ADRs and issues it replaces, and its `Adds:` and `Deletes:` lines name
// durable surfaces, never file paths. A field is a line of rendered prose that
// starts with its plain or bold name; code, HTML and quotations are example
// content.
const footprintFields = ["Supersedes", "Adds", "Deletes"];
const fileExtensions =
  /\.(?:md|mdx|mjs|cjs|js|jsx|ts|tsx|json|jsonc|ya?ml|sh|toml|txt|lock|html|css|py)$/i;

// The rendered prose lines of a Markdown document and its link targets,
// without code blocks, HTML or blockquotes. Inline code keeps its backticks.
function proseLines(markdown) {
  const lines = [""];
  const links = [];
  const inline = (tokens) => {
    for (const token of tokens ?? []) {
      if (token.type === "html") continue;
      if (token.type === "br") lines.push("");
      else if (token.type === "codespan")
        lines[lines.length - 1] += `\`${token.text}\``;
      else if (token.tokens) {
        if (token.type === "link") links.push(token.href);
        inline(token.tokens);
      } else if (typeof token.text === "string") {
        const [first, ...rest] = token.text.split("\n");
        lines[lines.length - 1] += first;
        lines.push(...rest);
      }
    }
  };
  const blocks = (tokens) => {
    for (const token of tokens ?? []) {
      if (token.type === "paragraph" || token.type === "text") {
        if (token.tokens) inline(token.tokens);
        else lines[lines.length - 1] += token.text;
        lines.push("");
      } else if (token.type === "heading") {
        inline(token.tokens);
        lines.push("");
      } else if (token.type === "list")
        for (const item of token.items) blocks(item.tokens);
    }
  };
  blocks(lexer(normalizeMarkdown(markdown)));
  return { lines: lines.map((line) => line.trim()).filter(Boolean), links };
}

const repositoryPart = String.raw`[\w.-]+`;
const repositoryPattern = String.raw`${repositoryPart}\/${repositoryPart}`;

function referenceText({ repository, number }, from) {
  return repository.toLowerCase() === from.toLowerCase()
    ? `#${number}`
    : `${repository}#${number}`;
}

function* supersessionMatches(value) {
  const adrStart = String.raw`\bADR(s?)[ -]?`;
  const reference = (qualifier) =>
    new RegExp(
      String.raw`https:\/\/github\.com\/(${repositoryPattern})\/issues\/(\d+)|(?<![\w/#])(${qualifier})?#(\d+)|(?:(${qualifier})\s+)?${adrStart}(\d+)((?:(?:\s*,\s*|\s+and\s+|\s*,\s*and\s+)\d+\b)*)`,
      "iy",
    );
  const qualified = reference(repositoryPattern);
  // An impossible qualifier keeps the capture positions the same.
  const unqualified = reference("(?!)");
  const owner = new RegExp(repositoryPart, "y");
  const repositorySuffix = new RegExp(
    String.raw`\/${repositoryPart}(?:(#)|\s+${adrStart})(?=\d)`,
    "iy",
  );
  let ownerEnd = 0;
  let suffix = null;
  for (let index = 0; index < value.length;) {
    if (index >= ownerEnd) {
      owner.lastIndex = index;
      const hasOwner = owner.test(value);
      ownerEnd = hasOwner ? owner.lastIndex : index + 1;
      repositorySuffix.lastIndex = ownerEnd;
      suffix = hasOwner ? repositorySuffix.exec(value) : null;
    }

    // Test the qualifier's suffix once per owner run. Even without a
    // qualifier, a bare reference can start inside that run.
    // The issue lookbehind can also admit a later start after '.' or '-'.
    const canQualify =
      suffix && (!suffix[1] || !/[\w/#]/.test(value[index - 1] ?? ""));
    const id = canQualify ? qualified : unqualified;
    id.lastIndex = index;
    const match = id.exec(value);
    index = match ? id.lastIndex : index + 1;
    if (match) yield match;
  }
}

// The ADR and issue ids a `Supersedes:` value names in its prose. A value
// starting with `none` names none, whatever its explanation cites.
function supersededIds(value, repository) {
  const ids = { issues: [], adrs: [] };
  if (/^none\b/i.test(value)) return ids;
  for (const match of supersessionMatches(value)) {
    const [, urlRepository, urlNumber, issueRepository, issueNumber] = match;
    const [adrRepository, plural, adrNumber, more] = match.slice(5);
    if (urlNumber || issueNumber)
      ids.issues.push({
        repository: urlRepository ?? issueRepository ?? repository,
        number: Number(urlNumber ?? issueNumber),
      });
    else
      for (const number of [
        adrNumber,
        ...(plural ? (more.match(/\d+/g) ?? []) : []),
      ])
        ids.adrs.push({
          repository: adrRepository ?? repository,
          number: Number(number),
        });
  }
  return ids;
}

function isFilePath(item) {
  return item.split(/\s+/).some((word) => {
    const unwrapped = word.replace(/^[`"'([<]+/, "");
    let end = unwrapped.length;
    // Walk backward to inspect each trailing punctuation character once.
    while (end > 0 && /[`"')\]>,;:.!?]/.test(unwrapped[end - 1])) end--;
    const path = unwrapped.slice(0, end);
    return (
      /^(?:\.{1,2}|~)?\/[\w.@-]+\//.test(path) ||
      (/^[\w.@-]+(?:\/[\w.@-]+)*\/?$/.test(path) &&
        ((path.includes("/") && path.endsWith("/")) ||
          fileExtensions.test(path)))
    );
  });
}

// The footprint a direct contract body states. `known` is false while any of
// the three fields is missing; that footprint is unknown, never empty. A
// repeated field adds its items. `errors` names file paths and empty fields,
// which refuse a new readiness grant but never structure or an approval.
// `repository` resolves unqualified ADR and issue ids.
export function contractFootprint(body, repository) {
  const found = new Map();
  for (const line of proseLines(body ?? "").lines) {
    const match = /^(Supersedes|Adds|Deletes)\s*:\s*(.*)$/i.exec(line);
    if (!match) continue;
    const name = footprintFields.find(
      (field) => field.toLowerCase() === match[1].toLowerCase(),
    );
    found.set(name, [...(found.get(name) ?? []), match[2].trim()]);
  }
  const errors = [];
  const items = (name, separator) =>
    (found.get(name) ?? [])
      .filter((value) => !/^none\b/i.test(value))
      .flatMap((value) => value.replace(/`/g, "").split(separator))
      .map((item) => item.trim().replace(/\.$/, "").trim())
      .filter(Boolean);
  const supersedes = { issues: [], adrs: [] };
  for (const value of found.get("Supersedes") ?? []) {
    const ids = supersededIds(value.replace(/`/g, ""), repository);
    supersedes.issues.push(...ids.issues);
    supersedes.adrs.push(...ids.adrs);
  }
  const surfaces = {};
  for (const name of footprintFields) {
    surfaces[name] = items(name, name === "Supersedes" ? /[,;]/ : ";");
    for (const item of surfaces[name].filter(isFilePath))
      errors.push(
        name === "Supersedes"
          ? `Name ADRs and issues in \`Supersedes:\` by id, never by file path: \`${item}\`.`
          : `Name durable surfaces in \`${name}:\`, never file paths: \`${item}\`.`,
      );
  }
  for (const name of footprintFields)
    if (found.get(name)?.every((value) => !value))
      errors.push(`Complete \`${name}:\`, or write \`none\`.`);
  const missing = footprintFields.filter((name) => !found.has(name));
  return {
    known: missing.length === 0,
    missing,
    supersedes,
    adds: surfaces.Adds,
    deletes: surfaces.Deletes,
    errors,
  };
}

// Whether an issue body cites the ADR. In the ADR's own repository a bare
// `ADR 0045` cites it unless another known repository qualifies it.
function citesAdr(body, issueRepository, adr, knownRepositories) {
  const { lines, links } = proseLines(body ?? "");
  const adrRepository = adr.repository.toLowerCase();
  const own = issueRepository.toLowerCase() === adrRepository;
  const padded = String(adr.number).padStart(4, "0");
  const linked = links.some((href) => {
    const target = href.toLowerCase();
    const inRepository =
      target.includes(`github.com/${adrRepository}/`) ||
      (own && !/^[a-z][a-z0-9+.-]*:/.test(target));
    return (
      inRepository &&
      new RegExp(String.raw`(?:^|\/)adr\/${padded}-`).test(target)
    );
  });
  if (linked) return true;
  const adrName = adrRepository.split("/")[1];
  const others = knownRepositories
    .filter((path) => path.toLowerCase() !== adrRepository)
    .flatMap((path) => [path.toLowerCase(), path.split("/")[1].toLowerCase()]);
  const reference = String.raw`\bADR[ -]?0*${adr.number}(?!\d)`;
  const qualified = new RegExp(reference, "iy");
  const standalone = new RegExp(String.raw`\S*?${reference}`, "iy");
  for (const line of lines) {
    let consumed = 0;
    for (const { 0: span, 1: token, index } of line.matchAll(/(\S+)\s*/g)) {
      const start = Math.max(index, consumed);
      const end = index + token.length;
      if (start >= end) continue;

      // Try the whole remaining token as a qualifier before looking for a
      // standalone reference inside it. Each match consumes its reference,
      // even when its qualifier points to a different repository.
      qualified.lastIndex = index + span.length;
      if (qualified.lastIndex > end && qualified.test(line)) {
        consumed = qualified.lastIndex;
        const qualifier = line
          .slice(start, end)
          .replace(/[^\w./-]/g, "")
          .toLowerCase();
        if (
          qualifier === adrRepository ||
          qualifier === adrName ||
          (own && !qualifier.includes("/") && !others.includes(qualifier))
        )
          return true;
        continue;
      }

      standalone.lastIndex = start;
      while (standalone.lastIndex < end && standalone.test(line)) {
        if (own) return true;
        consumed = standalone.lastIndex;
      }
    }
  }
  return false;
}

// Whether a comment records the issue's fate under the specification: a
// `Fate:` line that closes it as superseded, rescopes it or keeps it with a
// reason, in a comment linking the specification. A closed issue needs no
// fate.
function recordsFate(body, issueRepository, specification) {
  const { lines, links } = proseLines(body ?? "");
  const [owner, name] = specification.repository
    .toLowerCase()
    .split("/")
    .map((part) => part.replace(/[.-]/g, "\\$&"));
  const same =
    issueRepository.toLowerCase() === specification.repository.toLowerCase();
  const reference = new RegExp(
    String.raw`(?:github\.com\/${owner}\/${name}\/issues\/${specification.number}(?!\d)|(?:^|[^\w/#])${owner}\/${name}#${specification.number}(?!\d)${same ? String.raw`|(?:^|[^\w/#])#${specification.number}(?!\d)` : ""})`,
    "i",
  );
  if (![...lines, ...links].some((text) => reference.test(text))) return false;
  return lines.some((line) => {
    const fate = /^Fate\s*:\s*(.*)$/i.exec(line)?.[1] ?? "";
    if (/^(?:rescoped|closed as superseded)\b/i.test(fate)) return true;
    const reason = /^kept\b(.*)$/i
      .exec(fate)?.[1]
      ?.replace(new RegExp(reference.source, "gi"), "");
    return /\p{L}/u.test(reason ?? "");
  });
}

// The open issues a specification supersedes that have no fate yet: those its
// `Supersedes:` names, and those in its repositories whose body cites an ADR
// it supersedes. Its repositories are its own and its tickets'. `trackerFor`
// returns the issue tracker of a repository. Read failures propagate.
export async function supersededWithoutFate({
  specification,
  footprint,
  tickets = [],
  trackerFor,
}) {
  const key = ({ repository, number }) =>
    `${repository.toLowerCase()}#${number}`;
  const excluded = new Set([specification, ...tickets].map(key));
  const candidates = new Map();
  for (const reference of footprint.supersedes.issues) {
    const issue = await trackerFor(reference.repository).issue(
      reference.number,
    );
    if (issue.state === "open") candidates.set(key(reference), reference);
  }
  if (footprint.supersedes.adrs.length) {
    const repositories = [
      ...new Map(
        [specification, ...tickets].map(({ repository }) => [
          repository.toLowerCase(),
          repository,
        ]),
      ).values(),
    ];
    const known = [
      ...repositories,
      ...footprint.supersedes.adrs.map(({ repository }) => repository),
    ];
    for (const repository of repositories)
      for (const issue of await trackerFor(repository).issues({
        state: "open",
      })) {
        const reference = { repository, number: issue.number };
        if (
          !excluded.has(key(reference)) &&
          footprint.supersedes.adrs.some((adr) =>
            citesAdr(issue.body, repository, adr, known),
          )
        )
          candidates.set(key(reference), reference);
      }
  }
  const unfated = [];
  for (const reference of candidates.values()) {
    if (excluded.has(key(reference))) continue;
    const comments = await trackerFor(reference.repository).comments(
      reference.number,
    );
    if (
      !comments.some((comment) =>
        recordsFate(comment.body, reference.repository, specification),
      )
    )
      unfated.push(reference);
  }
  return unfated;
}

// The result's footprint line shows the adds and deletes tally over a direct
// contract and its tickets, any unknown footprints, and any refusal of a new
// readiness grant for the contract itself.
function footprintTally(snapshot, result) {
  if (!directContractKinds.includes(result.kind)) return null;
  const { repository } = snapshot;
  const contracts = [
    {
      name: `this ${result.kind}`,
      footprint: contractFootprint(result.contract.body, repository),
    },
    ...(snapshot.tickets ?? []).map((ticket) => ({
      name: referenceText(ticket, repository),
      footprint: contractFootprint(ticket.body, ticket.repository),
    })),
  ];
  const known = contracts.filter(({ footprint }) => footprint.known);
  const unknown = contracts.filter(({ footprint }) => !footprint.known);
  const fields = "`Supersedes:`, `Adds:` and `Deletes:`";
  const refusal = footprintRefusal(
    result.kind,
    result.contract.body,
    repository,
  );
  const errorNote = refusal ? ` ${refusal}` : "";
  if (contracts.length === 1 && !known.length)
    return `Footprint: unknown, without ${fields} lines.${errorNote}`;
  const count = (number, noun) => `${number} ${noun}${number === 1 ? "" : "s"}`;
  const adds = known.flatMap(({ footprint }) => footprint.adds).length;
  const deletes = known.flatMap(({ footprint }) => footprint.deletes).length;
  const tickets = contracts.length - 1;
  const knownTickets = known.filter(({ name }) => name !== contracts[0].name);
  const scope = !tickets
    ? ""
    : ` over ${known[0] === contracts[0] ? "this specification and " : ""}${knownTickets.length === tickets ? "its" : `${knownTickets.length} of its`} ${count(tickets, "ticket")}`;
  const unknownNote = unknown.length
    ? ` Unknown footprint, without ${fields} lines: ${unknown.map(({ name }) => name).join(", ")}.`
    : "";
  return `Footprint: ${count(adds, "add")} against ${count(deletes, "delete")}${scope}, shown and never gated.${unknownNote}${errorNote}`;
}

const directContractKinds = ["specification", "implementation ticket"];

// The refusal of a new readiness grant to a direct contract whose footprint
// names a file path or leaves a field empty, or null.
export function footprintRefusal(kind, body, repository) {
  if (!directContractKinds.includes(kind)) return null;
  const { errors } = contractFootprint(body, repository);
  return errors.length
    ? `A new readiness grant waits for a well-formed footprint. ${errors.join(" ")}`
    : null;
}

// GitHub's summary counts native links even when the credential cannot see
// every child. Read it alongside each page and fail closed on partial data.
async function specificationChildren(connection, number) {
  const [owner, name] = connection.repository.path.split("/");
  const children = new Map();
  const cursors = new Set();
  let total;
  let after = null;
  for (;;) {
    const { data: response } = await connection.access.request({
      method: "POST",
      path: "/graphql",
      body: {
        query: `query SpecificationChildren($owner: String!, $name: String!, $number: Int!, $after: String) {
          repository(owner: $owner, name: $name) { issue(number: $number) {
            subIssuesSummary { total }
            subIssues(first: 100, after: $after) {
              nodes { number repository { nameWithOwner } }
              pageInfo { hasNextPage endCursor }
            }
          } }
        }`,
        variables: { owner, name, number, after },
      },
    });
    const issue = response?.data?.repository?.issue;
    const count = issue?.subIssuesSummary?.total;
    const page = issue?.subIssues;
    if (response?.errors?.length || !issue)
      throw new Error("Native sub-issues are unavailable.");
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      (total !== undefined && count !== total) ||
      !Array.isArray(page?.nodes) ||
      typeof page.pageInfo?.hasNextPage !== "boolean"
    )
      return null;
    total = count;
    for (const child of page.nodes) {
      const repository = child?.repository?.nameWithOwner;
      const number = child?.number;
      if (
        typeof repository !== "string" ||
        !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
        !Number.isSafeInteger(number) ||
        number < 1
      )
        return null;
      const key = `${repository.toLowerCase()}#${number}`;
      if (children.has(key)) return null;
      children.set(key, { repository, number });
    }
    if (!page.pageInfo.hasNextPage)
      return children.size === total ? [...children.values()] : null;
    after = page.pageInfo.endCursor;
    if (typeof after !== "string" || !after || cursors.has(after)) return null;
    cursors.add(after);
  }
}

export async function readSpecificationFates({
  specification,
  footprint,
  sourceConnectionFor,
}) {
  let tickets;
  try {
    tickets = await specificationChildren(
      sourceConnectionFor(specification.repository),
      specification.number,
    );
  } catch {
    return { error: "children" };
  }
  if (!tickets) return { error: "incomplete" };
  try {
    return {
      unfated: await supersededWithoutFate({
        specification,
        footprint,
        tickets,
        trackerFor: (path) => sourceConnectionFor(path).issueTracker,
      }),
    };
  } catch {
    return { error: "sources" };
  }
}

// Only known diagnostics and the established unfated references reach results.
export function supersessionRefusal(supersession, repository) {
  if (!supersession)
    return "The fates of the issues this specification supersedes were not read.";
  const { unfated, error } = supersession;
  if (error) {
    const problem =
      error === "children"
        ? "Could not read the specification's native sub-issues."
        : error === "incomplete"
          ? "The specification's native sub-issue listing is incomplete or could not be verified."
          : "Could not read the source issues or fates this specification requires.";
    return `${problem} Check Issues: read access to all required repositories using the credential for source reads. Set or replace ${sourceReadCredentialName} if needed, then apply readiness again.`;
  }
  return unfated.length
    ? `Readiness waits for a fate on each open issue this specification supersedes; post one on ${unfated.map((reference) => referenceText(reference, repository)).join(", ")}. Each comment links this specification and has a line \`Fate: closed as superseded\`, \`Fate: rescoped\` or \`Fate: kept, <reason>\`.`
    : null;
}

const feedbackMarker = "<!-- repo-canon:issue-contract-feedback -->";
const feedbackStatePrefix = "<!-- repo-canon:issue-contract-state ";
// The published result format. Any change to the state line's fields or their
// meaning is a new version.
export const resultFormat = "repo-canon/issue-contract-state/v1";
// Headings of the notices posted before the feedback led with its outcome,
// still read from those notices.
const needsAttentionHeading = "## Issue contract needs attention";
const structureCorrectedHeading = "## Issue contract structure corrected";
export const verdictFormat = "repo-canon/issue-contract-state/v5";
export const readyLabels = new Set(["state:ready"]);
const [readyLabel] = readyLabels;
export const stopLabels = [
  "state:triage",
  "state:owner",
  "state:grill",
  "state:reporter",
  "state:carried",
  "wontfix",
];
const missingLabelEventError =
  "The authoritative issue timeline does not contain the current readiness label event.";
const agentBriefHeadingNames = new Set(["agent brief"]);
const contractFields = new Map([
  [
    "bug report",
    new Set([
      "steps to reproduce",
      "expected behavior",
      "actual behavior",
      "environment",
      "additional context",
    ]),
  ],
  [
    "feature request",
    new Set([
      "problem",
      "desired outcome",
      "proposed approach",
      "additional context",
    ]),
  ],
  [
    "specification",
    new Set([
      "problem statement",
      "solution",
      "user stories",
      "implementation decisions",
      "testing decisions",
      "out of scope",
      "further notes",
    ]),
  ],
  [
    "implementation ticket",
    new Set(["parent", "what to build", "acceptance criteria", "blocked by"]),
  ],
]);
const legacyMapFields = new Set([
  "destination",
  "notes",
  "decisions so far",
  "not yet specified",
  "out of scope",
]);
const legacyChildFields = new Set(["parent", "question"]);

// The decision reads one snapshot, which the adapter below fetches in full
// before deciding:
// - `repository`: the `owner/name` that `#123` references resolve against;
// - `event`: Postern neutral IssueEvent facts;
// - `issue`, `comments`: the re-fetched issue and its complete discussion,
//   which also holds the previous feedback comment;
// - `blockedBy`, `parent`: the port relationships and the resolved parent;
// - `bodyRevision`: the direct body's `{ id, lastEditedAt }` edit revision;
// - `issueEvents`: the complete authoritative issue-event timeline;
// - `permissions`: each looked-up login's repository `{ role }`, `null` when
//   GitHub reports none, with an `error` when the lookup failed;
// - `evaluatedAt`: the second the adapter decided in, which the result
//   records;
// - `triageResult`: the factory's triage result as `readFactoryAccount`
//   reads it, `null` when only people grant readiness.
// The timeline is read whenever the issue uses workflow state, permissions for
// a structurally complete contract or Seams migration evidence, and
// `bodyRevision` only for a direct-body contract. Permissions cover every actor on a readiness-label
// event, the recorded reviewer, and an opening sender.

// Decides one issue from its snapshot without network or file access. The
// decision reads the issue's current state; the triggering event supplies only
// what that state cannot show: a deleted Agent Brief, the creation review's
// facts (the labels the issue was opened with, and whether a `labeled` run's
// sender is the opener), and a readiness label the timeline has not recorded.
// The result it writes records that event as the one it evaluated.
// Returns the feedback comment write (`null` for none, a `null`
// `commentId` to create it), and the exit code with its message.
// An open issue's evaluation always writes its result, unless the issue carries
// no implementation contract and has never had a result.
export function decideIssueContract(snapshot) {
  if (
    snapshot.issue.state === "closed" ||
    !snapshot.contractSources ||
    snapshot.contractSources.mode === "prepared"
  )
    return decideCurrentContract(snapshot);
  const selected = selectedSource(snapshot);
  // The receipt/ledger retains notice and acceptance when replaceable feedback
  // is deleted. It never overrides a newer live feedback record.
  const saved = selected.record?.notice ?? selected.legacy?.notice;
  const effective = {
    ...snapshot,
    contractSources: { ...snapshot.contractSources, record: selected.record },
    selectedSource: selected,
    comments:
      !findFeedback(snapshot.comments, snapshot.validatorLogin) && saved
        ? [...snapshot.comments, saved]
        : snapshot.comments,
  };
  const assessed = assessStructure(effective);
  const association =
    assessed.valid && assessed.contract?.type === "issue-body"
      ? bodyTriageAssociation(effective, contractRevision(effective, assessed))
      : null;
  const previous = findFeedback(effective.comments, effective.validatorLogin);
  if (
    association &&
    same(feedbackState(previous?.body)?.factoryTriage, association) &&
    selected.record?.publication &&
    !selected.record.publication.noticedAt
  )
    selected.record.publication.noticedAt =
      previous.updated_at ?? previous.updatedAt ?? null;
  const decision = decideCurrentContract(effective);
  if (decision.feedback)
    // A restored durable notice must recreate the platform comment.
    decision.feedback.commentId =
      findFeedback(snapshot.comments, snapshot.validatorLogin)?.id ?? null;
  return {
    ...decision,
    sourceRecord: selected.record,
    selection: selected.selection,
  };
}

function selectedSource(snapshot) {
  return sourceSelection(
    {
      ...snapshot,
      bodyBrief: Boolean(agentBriefHeading(snapshot.issue.body ?? "")),
      bodyKind: identifyContractContent(snapshot.issue.body),
      deletedBrief:
        snapshot.event?.kind === "commentDeleted" &&
        agentBriefHeading(snapshot.event.comment?.body ?? "")
          ? snapshot.event.comment
          : null,
    },
    snapshot.comments.filter((comment) =>
      agentBriefHeading(comment.body ?? ""),
    ),
    (comment) =>
      contractRevision(snapshot, {
        kind: "triaged Agent Brief",
        contract: { type: "comment", comment, body: comment.body },
      }),
  );
}

function decideCurrentContract(snapshot) {
  if (snapshot.issue.state === "closed")
    return issueDecision({
      exitCode: 0,
      message:
        "Skipped closed issue; issue contract validation handles open issues only.",
    });

  const { comments } = snapshot;
  let result = assessStructure(snapshot);
  const previousFeedback = findFeedback(comments, snapshot.validatorLogin);
  const recorded = previousState(previousFeedback?.body);
  const timeline = snapshot.issueEvents ? issueTimeline(snapshot) : null;
  let retainedEvidence = recorded?.seamsExemption ?? null;
  // Planning can retain past proof without selecting or authorizing a Brief.
  if (
    result.usesWorkflowState &&
    (result.kind === "triaged Agent Brief" ||
      (result.kind === "triaged wontfix request" &&
        latestAgentBrief(comments)) ||
      retainedEvidence)
  ) {
    if (!validSeamsBoundary(snapshot.seamsBoundary))
      return issueDecision({
        exitCode: 1,
        message:
          "Unresolved Seams release boundary; no labels or feedback changed.",
      });
    if (
      retainedEvidence &&
      !same(retainedEvidence.boundary, snapshot.seamsBoundary)
    )
      return issueDecision({
        exitCode: 1,
        message:
          "Unresolved Seams release boundary: public identity disagrees with the retained immutable boundary; no labels or feedback changed.",
      });
    retainedEvidence = historicalSeamsApproval(snapshot, recorded);
    if (result.contract && result.kind === "triaged Agent Brief") {
      const contract = contractRevision(snapshot, result);
      const exemption =
        retainedEvidence?.revision === contract.revision &&
        same(retainedEvidence.source, contract.source)
          ? retainedEvidence
          : null;
      result = assessStructure(snapshot, !exemption);
    }
  }
  const contract = result.contract && contractRevision(snapshot, result);
  const source = result.contract && publicSource(snapshot, result.contract);
  const review =
    result.valid && contract ? factoryReview(snapshot, result, contract) : null;
  const readiness = assessReadiness({
    snapshot,
    result,
    timeline,
    previousFeedback,
    contract,
    source,
    review,
  });
  if (readiness.error)
    return issueDecision({ exitCode: 1, message: readiness.error });
  const published = {
    kind: result.kind,
    revision: contract?.revision ?? null,
    source,
    publishedAt:
      result.valid && contract
        ? revisionPublishedAt(
            recorded,
            previousFeedback,
            contract.revision,
            source,
          )
        : null,
    grant: readiness.grant,
    selection: snapshot.selectedSource?.selection ?? null,
    observation: verdictObservation(snapshot),
    observedStops: stopLabels.filter((label) => result.labels.has(label)),
    factoryTriage:
      result.valid && contract?.source.type === "issue-body"
        ? bodyTriageAssociation(snapshot, contract)
        : null,
    factoryReview: publishedReview(review, recorded, previousFeedback),
    seamsExemption: retainedEvidence,
    event: evaluatedEvent(snapshot.event),
    evaluatedAt: snapshot.evaluatedAt,
    observedEventId: eventId(timeline?.latestObservedTransition()),
    sourceInvalidation: readiness.sourceInvalidation,
    footprint:
      result.valid && contract ? footprintTally(snapshot, result) : null,
    rejectionReason: readiness.rejectedCreationLabel
      ? readiness.grant.reason
      : null,
    rejectedCreationLabel: readiness.rejectedCreationLabel ?? null,
  };

  if (!result.valid) {
    return issueDecision({
      exitCode: 1,
      message: result.errors.join("\n"),
      feedback: feedbackChange(
        snapshot,
        invalidFeedback(result.errors, published),
      ),
    });
  }
  if (!contract && !previousFeedback && !result.labels.has(readyLabel)) {
    const classification = classificationDiscrepancy(snapshot, result);
    return issueDecision({
      exitCode: 0,
      message: `Valid ${result.kind}.${classification ? ` Classification discrepancy: ${classification}` : ""}`,
    });
  }
  const status = contract ? "valid" : "absent";
  return issueDecision({
    exitCode: readiness.grant.status === "refused" ? 1 : 0,
    message: readiness.grant.reason ?? `Valid ${result.kind}.`,
    feedback: feedbackChange(snapshot, grantFeedback(published, status)),
  });
}

// Eligibility is about the exact revision's historical approval, not today's
// readiness. A trusted v3 result carries that original evidence through label
// removals and re-reviews; the existing readiness engine still decides authority.
function historicalSeamsApproval(snapshot, recorded) {
  const boundary = snapshot.seamsBoundary;
  if (!recorded) return null;
  if (recorded.seamsExemption) {
    const evidence = recorded.seamsExemption;
    return same(evidence.boundary, boundary) ? evidence : null;
  }
  if (
    ![resultFormat, bodyResultFormat].includes(recorded.format) ||
    recorded.status !== "approved" ||
    !readyLabels.has(recorded.label) ||
    !recorded.reviewer ||
    !recorded.reviewEventId
  )
    return null;
  const review = snapshot.issueEvents?.find(
    (event) =>
      String(event.id) === recorded.reviewEventId &&
      event.event === "labeled" &&
      canonicalLabelName(event.label?.name) === recorded.label &&
      event.actor?.login === recorded.reviewer,
  );
  let authority = reviewerAuthority(snapshot.permissions, recorded.reviewer);
  if (isFactoryTriageAuthor(recorded.reviewer, snapshot.triageResult)) {
    // Authenticate historical proof without selecting it as today's contract.
    // Only the source selector and the exact match above can grant eligibility.
    if (recorded.source?.type === "issue-body")
      authority = {
        authorized: Boolean(bodyTriageAssociation(snapshot, recorded)),
      };
    else {
      const comment = snapshot.comments.find(
        (candidate) => String(candidate.id) === recorded.source?.id,
      );
      const historical = {
        kind: "triaged Agent Brief",
        contract: { type: "comment", comment, body: comment?.body ?? "" },
      };
      const contract = comment && contractRevision(snapshot, historical);
      authority =
        contract?.revision === recorded.revision &&
        same(contract.source, recorded.source)
          ? triageAuthority(snapshot, historical, recorded.reviewer)
          : { authorized: false };
    }
  }
  const evidence = {
    boundary,
    revision: recorded.revision,
    source: recorded.source,
    evaluatedAt: recorded.evaluatedAt,
    publishedAt: recorded.publishedAt,
    reviewedAt: review?.created_at,
    reviewer: recorded.reviewer,
    reviewEventId: recorded.reviewEventId,
    label: recorded.label,
  };
  return authority.authorized && validSeamsExemption(evidence)
    ? evidence
    : null;
}

function validSeamsExemption(evidence) {
  if (
    !validSeamsBoundary(evidence?.boundary) ||
    !/^sha256:[a-f0-9]{64}$/.test(evidence.revision ?? "") ||
    !evidence.source ||
    !evidence.reviewer ||
    !evidence.reviewEventId ||
    !readyLabels.has(evidence.label)
  )
    return false;
  const before = (time) =>
    utcTime(time) &&
    Date.parse(time) < Date.parse(evidence.boundary.publishedAt);
  return (
    [evidence.evaluatedAt, evidence.publishedAt, evidence.reviewedAt].every(
      before,
    ) &&
    (evidence.source.editedAt === null || before(evidence.source.editedAt)) &&
    Date.parse(evidence.publishedAt) < Date.parse(evidence.reviewedAt) &&
    Date.parse(evidence.reviewedAt) <= Date.parse(evidence.evaluatedAt)
  );
}

// The event this evaluation decided, as far as its facts identify it.
function evaluatedEvent(event) {
  return {
    kind: event?.kind ?? null,
    actor: event?.actor?.login ?? null,
    label: event?.label ?? null,
    commentId: event?.comment?.id == null ? null : String(event.comment.id),
  };
}

// A timeline event's ID as the result records it.
function eventId(event) {
  return event?.id == null ? null : String(event.id);
}

// When the validator first published this revision: carried from a previous
// result for the same complete revision, or that result's own write time when
// it was the first. A result that first publishes its revision records `null`,
// since its own write time is not known before it is written.
function revisionPublishedAt(recorded, previousFeedback, revision, source) {
  if (recorded?.format === verdictFormat)
    return recorded.contract.status === "valid" &&
      recorded.revision === revision &&
      same(recorded.contract.source, source)
      ? firstPublication(recorded, previousFeedback)
      : null;
  if (
    !["approved", "awaiting-review"].includes(recorded?.status) ||
    recorded.revision !== revision
  )
    return null;
  const evidence = attestationPayload(
    previousFeedback.body,
    sourceEvidenceMarker,
  );
  if (source && evidence && !same(source.edit, evidence.edit)) return null;
  const publishedAt = firstPublication(recorded, previousFeedback);
  if (
    source?.edit.editedAt &&
    publishedAt &&
    source.edit.editedAt >= publishedAt
  )
    return null;
  return publishedAt;
}

// When the previous result's revision was first published. Comments carry
// their write time as `updated_at`, as GitHub's REST API names it, or as
// `updatedAt`, as Postern's port does.
function firstPublication(recorded, previousFeedback) {
  return (
    recorded.publishedAt ??
    previousFeedback?.updated_at ??
    previousFeedback?.updatedAt ??
    null
  );
}

// Whether readiness applied at `time`, an ISO time to the second, follows the
// revision notice of the result `{ comment, state }` that `issueContractResult`
// reads: the notice was first published in a strictly earlier second. The
// `triage` readiness command waits for the same barrier.
export function noticePrecedes({ comment, state }, time) {
  const notice = state?.format === verdictFormat ? state.contract : state;
  const publishedAt = notice ? firstPublication(notice, comment) : null;
  return Boolean(publishedAt && time && publishedAt < time);
}

// Whether the snapshot's run is a human readiness trigger the timeline has not
// recorded yet: a `labeled` event for `state:ready` by a sender other than
// the validator, while its re-fetched issue still carries the label and
// the label's latest recorded application, by anyone, is not the sender's or a
// removal is the label's latest recorded change. While the latest feedback
// awaits review, that application must also follow its observed event: the run
// that wrote it already observed every one at or before it. A trigger whose
// issue carries no readiness label awaits no timeline application. The adapter
// re-reads the timeline while this holds, within its bound, and the decision
// fails closed while it does.
export function readinessTriggerUnrecorded(snapshot) {
  const {
    event,
    issue,
    comments,
    validatorLogin = actionsValidatorLogin,
  } = snapshot;
  const trigger = readinessTransitionLabel(event);
  const sender = event.actor?.login;
  if (
    event.kind !== "labeled" ||
    !trigger ||
    !sender ||
    matchesResultAccount(sender, validatorLogin)
  ) {
    return false;
  }
  if (!(issue.labels ?? []).map(labelName).includes(trigger)) return false;
  const recorded = previousState(findFeedback(comments, validatorLogin)?.body);
  const barrier =
    recorded?.format !== verdictFormat && recorded?.status === "awaiting-review"
      ? recorded.observedEventId
      : null;
  return !issueTimeline(snapshot).recordsApplication(trigger, sender, barrier);
}

function issueDecision({ exitCode, message, feedback = null }) {
  return { exitCode, message, removeLabels: [], addLabels: [], feedback };
}

function assessStructure(snapshot, seamsRequired = false) {
  const { issue, comments } = snapshot;
  const relationships = resolveRelationships(snapshot);
  return validate({
    issue,
    seamsRequired,
    comments,
    blockedBy: relationships.blockedBy,
    parent: relationships.parent,
    relationshipErrors: relationships.errors,
    selected:
      snapshot.selectedSource ??
      (snapshot.contractSources?.mode !== "prepared" && snapshot.contractSources
        ? selectedSource(snapshot)
        : null),
  });
}

function readinessTransitionLabel(event) {
  return readyLabels.has(event.label) ? event.label : null;
}

// What the decision reads beyond the issue and its discussion: the timeline
// whenever the issue uses workflow state, and, for a structurally complete
// contract, that contract's revision and reviewer permissions.
function snapshotNeeds(snapshot) {
  const result = assessStructure(snapshot);
  return {
    contract: result.valid && result.contract ? result.contract : null,
    timeline:
      result.usesWorkflowState ||
      result.labels.has(readyLabel) ||
      Boolean(findFeedback(snapshot.comments, snapshot.validatorLogin)),
  };
}

// Relationships are supplied by the port. GitHub's native capabilities make
// named body sections content requirements rather than relationship fallbacks.
function resolveRelationships(snapshot) {
  return { parent: snapshot.parent, blockedBy: snapshot.blockedBy, errors: [] };
}

function markdownVisibleText(markdown) {
  return issueMarkdown(markdown).content.text().text;
}

function validate({
  issue,
  comments,
  blockedBy,
  parent,
  relationshipErrors,
  selected,
  seamsRequired,
}) {
  const labels = new Set((issue.labels ?? []).map(labelName));
  const body = issue.body ?? "";
  let sections = parseSections(body);
  const errors = [];

  if (labels.has(legacyMapLabel)) {
    sections = parseSections(body, legacyMapFields);
    validateLegacyMap(sections, labels, errors);
    return outcome("Wayfinder map", errors, labels, false);
  }

  const legacyChildren = [...labels].filter((label) =>
    legacyChildLabels.has(label),
  );
  if (legacyChildren.length > 0) {
    sections = parseSections(body, legacyChildFields);
    errors.push(...relationshipErrors);
    validateLegacyChild(sections, labels, legacyChildren, parent, errors);
    return outcome("Wayfinder child", errors, labels, false);
  }

  if (selected?.error) {
    errors.push(selected.error);
    return outcome("triaged Agent Brief", errors, labels, true);
  }
  if (selected?.type === "issue-body") {
    validateAgentBrief(body, errors, seamsRequired);
    if (!originalMatches(body, selected.record?.intake))
      errors.push(
        "Keep the authenticated Original request verbatim exactly once at the end of the body.",
      );
    return outcome("triaged Agent Brief", errors, labels, true, {
      type: "issue-body",
      body,
    });
  }
  const brief = selected
    ? (selected.comment ?? null)
    : latestAgentBrief(comments);
  const nativeBody = !selected || selected.type === "native";
  const contractKind = identifyContract(sections);
  sections = parseSections(body, contractFields.get(contractKind));
  if (nativeBody && isSpecification(issue)) {
    requireSections(
      sections,
      ["Problem Statement", "Solution", "User Stories", "Out of Scope"],
      errors,
    );
    for (const name of [
      "Implementation Decisions",
      "Testing Decisions",
      "Further Notes",
    ]) {
      requireSection(sections, name, errors, { allowEmpty: true });
    }
    return outcome("specification", errors, labels, true, {
      type: "issue-body",
      body,
    });
  }

  if (nativeBody && contractKind === "implementation ticket") {
    errors.push(...relationshipErrors);
    requireSections(sections, ["What to build", "Acceptance criteria"], errors);
    requireSection(sections, "Blocked by", errors, {
      allowExternalValue: blockedBy.length > 0,
    });
    return outcome("implementation ticket", errors, labels, true, {
      type: "issue-body",
      body,
    });
  }

  // Only content identifies a triaged wontfix outcome. Direct contracts above
  // retain their kind regardless of state or classification labels.
  if (labels.has("wontfix") && !brief && !labels.has(readyLabel)) {
    requireAgentBriefForReadiness(labels, errors);
    return outcome("triaged wontfix request", errors, labels, true);
  }
  if (brief) {
    validateAgentBrief(brief.body, errors, seamsRequired);
    return outcome("triaged Agent Brief", errors, labels, true, {
      type: "comment",
      comment: brief,
      body: brief.body ?? "",
    });
  }

  if (contractKind === "bug report") {
    requireSections(
      sections,
      ["Steps to reproduce", "Expected behavior", "Actual behavior"],
      errors,
    );
    requireAgentBriefForReadiness(labels, errors);
    return outcome("bug report", errors, labels, true);
  }

  if (contractKind === "feature request") {
    requireSections(sections, ["Problem", "Desired outcome"], errors);
    requireAgentBriefForReadiness(labels, errors);
    return outcome("feature request", errors, labels, true);
  }

  errors.push(
    "Use one supported issue contract: a public form, native specification or ticket, or triaged Agent Brief.",
  );
  return outcome("issue contract", errors, labels, true);
}

// Legacy planning issues do not participate in readiness grants.
function outcome(kind, errors, labels, usesWorkflowState, contract = null) {
  return {
    valid: errors.length === 0,
    kind,
    errors: [...new Set(errors)],
    labels,
    usesWorkflowState,
    contract,
  };
}

function findMarkdownHeadings(markdown, acceptedNames = null) {
  markdown = normalizeMarkdown(markdown);
  return issueMarkdown(markdown).markdownHeadings.filter(
    ({ name }) => !acceptedNames || acceptedNames.has(normalize(name)),
  );
}

function briefFieldMatches(markdown) {
  markdown = normalizeMarkdown(markdown);
  const matches = [];
  for (const { token, index } of markdownTokenSpans(markdown)) {
    if (token.type !== "paragraph") continue;
    let cursor = index;
    let lineStart = true;
    for (const inlineToken of token.tokens ?? []) {
      const inlineIndex = markdown.indexOf(inlineToken.raw, cursor);
      if (inlineIndex === -1)
        throw new Error(
          `Could not locate parsed inline Markdown token after offset ${cursor}.`,
        );
      cursor = inlineIndex + inlineToken.raw.length;
      const fieldName =
        inlineToken.type === "strong" && lineStart
          ? markdownInlineText(inlineToken.tokens).match(/^([^:\n]+):$/)?.[1]
          : null;
      if (fieldName)
        matches.push({
          index: inlineIndex,
          length: inlineToken.raw.length,
          name: fieldName,
        });
      lineStart = inlineToken.raw.endsWith("\n");
    }
  }
  return matches;
}

function normalize(value) {
  return value
    .replace(/[*_`]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim()
    .toLowerCase();
}

function requireSections(sections, names, errors) {
  for (const name of names) requireSection(sections, name, errors);
}

function requireSection(
  sections,
  name,
  errors,
  { allowEmpty = false, allowExternalValue = false } = {},
) {
  const key = normalize(name);
  if (!sections.has(key)) {
    errors.push(`Add the \`${name}\` section.`);
    return;
  }
  if (!allowEmpty && !allowExternalValue && isPlaceholder(sections.get(key))) {
    errors.push(
      `Replace the placeholder under \`${name}\` with the required information.`,
    );
  }
}

function isPlaceholder(value) {
  const withoutEmptyTasks = value.replace(/^\s*[-+*]\s*\[[ xX]\]\s*$/gm, "");
  const visibleText = markdownVisibleText(withoutEmptyTasks).trim();
  if (!visibleText) return true;
  return /^(?:no response|tbd|todo|\[(?:your |add |describe |enter )?[^\]]+\])\.?$/i.test(
    visibleText,
  );
}

function validateLegacyMap(sections, labels, errors) {
  rejectPlanningReadiness(labels, errors);
  if ([...labels].some((label) => legacyChildLabels.has(label))) {
    errors.push("A legacy map cannot also be a child.");
  }
  requireSections(
    sections,
    ["Destination", "Notes", "Not yet specified", "Out of scope"],
    errors,
  );
  requireSection(sections, "Decisions so far", errors, { allowEmpty: true });
}

function validateLegacyChild(sections, labels, childLabelList, parent, errors) {
  rejectPlanningReadiness(labels, errors);
  if (childLabelList.length !== 1) {
    errors.push("A legacy child must have exactly one planning label.");
  }
  requireSection(sections, "Question", errors);
  if (!parent) {
    errors.push("The legacy child lacks a native parent relationship.");
  } else if (
    !(parent.labels ?? []).some((label) => labelName(label) === legacyMapLabel)
  ) {
    errors.push("The parent of a legacy child must be a map.");
  }
}

function rejectPlanningReadiness(labels, errors) {
  if ([...labels].some((label) => readyLabels.has(label))) {
    errors.push("Legacy planning issues cannot carry readiness labels.");
  }
}

function labelName(label) {
  return typeof label === "string" ? label : label.name;
}

function requireAgentBriefForReadiness(labels, errors) {
  if ([...labels].some((label) => readyLabels.has(label))) {
    errors.push(
      "Add a reviewed Agent Brief before applying a readiness label to a triaged request.",
    );
  }
}

// The one definition of the newest Agent Brief: the Brief comment with the
// highest comment ID. Comments have no timeline position, and their IDs
// increase in creation order. Both the contract lookup and the deleted-Brief
// check use it.
function latestAgentBrief(comments) {
  let latest = null;
  for (const comment of comments) {
    if (
      agentBriefHeading(comment.body ?? "") &&
      (!latest || BigInt(comment.id) > BigInt(latest.id))
    )
      latest = comment;
  }
  return latest;
}

function validateAgentBrief(body, errors, seamsRequired) {
  body = normalizeMarkdown(body);
  const heading = agentBriefHeading(body);
  const preamble = agentBriefPreamble(body.slice(0, heading.index));
  if (preamble === "notes-before-brief") {
    errors.push(
      "Put the `## Agent Brief` heading directly after its lead line or triage disclaimer and move other notes below the brief.",
    );
  } else if (preamble === "missing") {
    errors.push(
      "Start the Agent Brief with one lead line such as `✅ **Ready for implementation** · code-bound`, a blank line, then `## Agent Brief`.",
    );
  }
  const fields = parseBriefFields(markdownSection(body, heading));
  for (const name of [
    "Category",
    "Summary",
    "Current behavior",
    "Desired behavior",
    "Key interfaces",
    "Acceptance criteria",
    "Out of scope",
    ...(seamsRequired ? ["Seams"] : []),
  ]) {
    if (
      !fields.has(normalize(name)) ||
      isPlaceholder(fields.get(normalize(name)))
    ) {
      errors.push(`Complete the Agent Brief \`${name}\` field.`);
    }
  }
  const category = normalize(fields.get("category") ?? "");
  if (category && !categories.has(category))
    errors.push("Set the Agent Brief `Category` to `bug` or `enhancement`.");
}

function markdownSection(markdown, heading) {
  markdown = normalizeMarkdown(markdown);
  const end =
    findMarkdownHeadings(markdown).find(
      (candidate) =>
        candidate.index > heading.index && candidate.level <= heading.level,
    )?.index ?? markdown.length;
  return markdown.slice(heading.index + heading.length, end);
}

function parseBriefFields(body) {
  body = normalizeMarkdown(body);
  const matches = briefFieldMatches(body);
  const fields = new Map();
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const start = match.index + match.length;
    const end = matches[index + 1]?.index ?? body.length;
    fields.set(normalize(match.name), body.slice(start, end).trim());
  }
  return fields;
}

// The text before the Agent Brief heading, by its blocks: `lead-line`,
// `disclaimer-only` or `disclaimer-then-lead-line` for the accepted preambles,
// `notes-before-brief` when one of them starts it and more content follows,
// and `missing` otherwise. Disclosure is checked only where the old preamble
// carries it; no host frame or footer is read.
function agentBriefPreamble(markdown) {
  const blocks = lexer(markdown).filter((token) => token.type !== "space");
  const quoteBlocks =
    blocks[0]?.type === "blockquote"
      ? (blocks[0].tokens?.filter((token) => token.type !== "space") ?? [])
      : [];
  if (isTriageDisclaimer(quoteBlocks[0])) {
    if (quoteBlocks.length !== 1) return "notes-before-brief";
    if (blocks.length === 1) return "disclaimer-only";
    if (blocks.length === 2 && isLeadLine(blocks[1]))
      return "disclaimer-then-lead-line";
    return "notes-before-brief";
  }
  if (!isLeadLine(blocks[0])) return "missing";
  return blocks.length === 1 ? "lead-line" : "notes-before-brief";
}

// The status markers the `comment` skill lists, its one
// home; a conformance test keeps this copy equal to it. Each is compared
// without its emoji variation selector.
export const statusMarkers = [
  "✅",
  "🔄",
  "⏸️",
  "❌",
  "🔁",
  "👤",
  "⬜",
  "⏭️",
  "↗️",
];
const withoutVariation = (text) => text.replace(/\uFE0F/g, "");
const markerTexts = new Set(statusMarkers.map(withoutVariation));

// A lead line, recognized by its shape: one line holding a status marker,
// then its state or verdict in bold, then anything.
function isLeadLine(block) {
  if (block?.type !== "paragraph") return false;
  const inline = block.tokens ?? [];
  return (
    !block.text.includes("\n") &&
    inline[0]?.type === "text" &&
    /^\S+[\t ]+$/.test(inline[0].raw) &&
    markerTexts.has(withoutVariation(inline[0].raw.trim())) &&
    inline[1]?.type === "strong" &&
    markdownInlineText(inline[1].tokens).trim() !== ""
  );
}

function isTriageDisclaimer(block) {
  const inline = block?.type === "paragraph" ? (block.tokens ?? []) : [];
  return (
    inline.length === 1 &&
    inline[0].type === "em" &&
    markdownInlineText(inline[0].tokens) ===
      "This was generated by AI during triage."
  );
}

function agentBriefHeading(body) {
  return findMarkdownHeadings(body, agentBriefHeadingNames)[0] ?? null;
}

// The contract's revision, and the source the published result names: the
// Agent Brief comment's ID or the issue body, with its last edit time.
function contractRevision({ bodyRevision, contractSources = null }, result) {
  let source;
  let publishedSource;
  let openingEligible = false;
  if (result.contract.type === "issue-body") {
    if (!bodyRevision)
      throw new Error(
        "The snapshot does not include the issue-body revision metadata.",
      );
    source = {
      type: "issue-body",
      id: bodyRevision.id,
      editedAt: bodyRevision.lastEditedAt ?? null,
    };
    publishedSource = { type: "issue-body", editedAt: source.editedAt };
    openingEligible =
      bodyRevision.lastEditedAt == null &&
      result.kind !== "triaged Agent Brief";
    if (
      result.kind === "triaged Agent Brief" &&
      contractSources?.mode === "body" &&
      bodyRevision.editId
    ) {
      source.editId = bodyRevision.editId;
      publishedSource.editId = bodyRevision.editId;
    }
  } else {
    const comment = result.contract.comment;
    source = {
      type: "comment",
      id: String(comment.node_id ?? comment.id),
      editedAt: comment.updated_at ?? null,
    };
    publishedSource = {
      type: "comment",
      id: String(comment.id),
      editedAt: source.editedAt,
    };
  }
  const value = JSON.stringify({
    format: "repo-canon/issue-contract-revision/v1",
    kind: result.kind,
    source,
    body: result.contract.body,
  });
  return {
    revision: `sha256:${createHash("sha256").update(value).digest("hex")}`,
    source: publishedSource,
    openingEligible,
  };
}

function publicSource(snapshot, contract) {
  const comment = contract.comment;
  const id =
    contract.type === "issue-body"
      ? snapshot.bodyRevision.id
      : String(comment.node_id ?? comment.id);
  const edit = snapshot.sourceEdits?.[id];
  return edit
    ? {
        type: contract.type,
        id: contract.type === "issue-body" ? id : String(comment.id),
        edit,
      }
    : null;
}

function readinessApplication(event) {
  return event?.event === "labeled" &&
    event.id != null &&
    event.actor?.login &&
    utcTime(event.created_at)
    ? {
        id: String(event.id),
        label: readyLabel,
        actor: event.actor.login,
        at: event.created_at,
      }
    : null;
}

const noGrant = {
  status: "absent",
  grantor: null,
  revision: null,
  source: null,
  application: null,
  attestation: null,
  endedBy: null,
  reason: null,
};

function assessReadiness({
  snapshot,
  result,
  timeline,
  previousFeedback,
  contract,
  source,
  review,
}) {
  const recorded = previousState(previousFeedback?.body);
  const sourceInvalidation = recorded?.sourceInvalidation ?? null;
  if (!timeline) return { grant: noGrant, sourceInvalidation };
  const hasReady = result.labels.has(readyLabel);
  const creation =
    result.valid && contract
      ? creationLabelEvent(
          snapshot.event,
          snapshot.issue,
          result,
          hasReady && readyLabel,
          timeline,
          contract.openingEligible,
        )
      : null;
  const applicationEvent = creation ?? timeline.latestReadinessTransition();
  const application = hasReady ? readinessApplication(applicationEvent) : null;
  const previous =
    recorded?.grant ??
    (result.valid
      ? legacyGrant(snapshot, recorded, contract, source, timeline)
      : null);
  const ending =
    previous?.status === "current"
      ? grantEnding(
          snapshot,
          result,
          contract,
          source,
          previous,
          previousFeedback,
          timeline,
        )
      : null;
  const changed = ending?.kind === "source-changed";
  const invalidation = changed
    ? ending.id.startsWith("deleted-comment:") ||
      ending.id.startsWith("source-change:")
      ? ending.id
      : `source-change:${digest(ending.id).slice(7)}`
    : ((result.valid
        ? supersedingDeletion(snapshot, result, recorded)
        : null) ?? sourceInvalidation);
  let grant = previous ?? noGrant;
  if (ending)
    grant = {
      ...previous,
      status: changed ? "stale" : "withdrawn",
      endedBy: ending,
      reason: changed
        ? "The selected contract source changed. Review the published revision and reapply readiness."
        : "Readiness was removed.",
    };

  // An absent timeline entry cannot replace a known application or grant.
  if (
    (hasReady && (!application || readinessTriggerUnrecorded(snapshot))) ||
    (!hasReady && grant.status === "current")
  ) {
    if (!result.valid && grant.status === "absent")
      return { grant, sourceInvalidation: invalidation };
    return {
      grant: noGrant,
      sourceInvalidation: invalidation,
      error: missingLabelEventError,
    };
  }
  // The timeline can finish recording the same authenticated opening
  // application after the opening payload already established its grant.
  if (
    ["current", "refused"].includes(grant.status) &&
    application &&
    timeline.namesOpeningApplication(grant.application, application)
  )
    grant = { ...grant, application };
  if (!hasReady || grant.application?.id === application.id)
    return {
      grant,
      sourceInvalidation: invalidation,
      rejectedCreationLabel: recorded?.rejectedCreationLabel,
    };

  const revision = contract?.revision ?? null;
  const refuse = (reason, rejectedCreationLabel = null) => ({
    grant: {
      ...noGrant,
      status: "refused",
      revision,
      source,
      application,
      reason,
    },
    sourceInvalidation: invalidation,
    rejectedCreationLabel,
  });
  if (!result.valid || !contract || !source)
    return refuse(
      "Readiness requires a valid contract with an authenticated selected source.",
    );
  const publication = revisionPublishedAt(
    recorded,
    previousFeedback,
    revision,
    source,
  );
  if (
    !creation &&
    (changed ||
      !noticePrecedes(
        {
          comment: previousFeedback,
          state: publication && { publishedAt: publication },
        },
        application.at,
      ) ||
      !timeline.follows(
        application.id,
        recorded?.observedEventId ?? recorded?.reviewEventId,
      ))
  )
    return refuse(
      "Wait for the validator to publish the exact contract revision before applying readiness, then review that revision and apply the label again.",
    );

  const factory = isFactoryTriageAuthor(
    application.actor,
    snapshot.triageResult,
  );
  const authority = factory
    ? triageAuthority(snapshot, result, application.actor)
    : applicationEvent.actor.bot || application.actor.endsWith("[bot]")
      ? { authorized: false }
      : reviewerAuthority(snapshot.permissions, application.actor);
  if (!authority.authorized)
    return refuse(
      authority.error
        ? `Could not verify @${application.actor}'s review authority: ${authority.error}`
        : (authority.refusal ??
            `@${application.actor} is not authorized to grant readiness. Use a repository admin, maintainer, or collaborator with the triage role.`),
      !authority.error && creation ? readyLabel : null,
    );

  let attestation = null;
  if (authority.reviewAttested) {
    const noticed = recorded?.factoryReview;
    if (
      recorded?.revision !== revision ||
      !noticed ||
      noticed.refusal !== null ||
      !same(noticed.attestation, review.attestation) ||
      !noticePrecedes(
        { comment: previousFeedback, state: noticed },
        application.at,
      )
    )
      return refuse(
        "Wait for the validator's notice naming the factory review attestation of this revision before applying readiness, then apply it again.",
      );
    attestation = review.attestation;
  } else if (factory && result.contract.type === "issue-body") {
    const association = bodyTriageAssociation(snapshot, contract);
    if (!association || !same(recorded?.factoryTriage, association))
      return refuse(
        "Factory proof changed or has not been evaluated in this body's revision notice; publish matching proof, wait for its notice and request fresh acceptance.",
      );
    const proofNotice =
      snapshot.contractSources?.record?.publication?.noticedAt;
    if (!proofNotice || proofNotice >= application.at)
      return refuse(
        "Wait for the matching factory proof notice before requesting acceptance of this body.",
      );
    attestation = association.attestation;
  }

  const refusal =
    footprintRefusal(result.kind, result.contract.body, snapshot.repository) ??
    (result.kind === "specification"
      ? supersessionRefusal(snapshot.supersession, snapshot.repository)
      : null);
  if (refusal) return refuse(refusal);
  return {
    grant: {
      ...noGrant,
      status: "current",
      grantor: application.actor,
      revision,
      source,
      application,
      attestation,
    },
    sourceInvalidation: invalidation,
  };
}

// A legacy approval can carry only when its granting event and selected edit
// are still provable. Historical proof without these facts stays historical.
function legacyGrant(snapshot, recorded, contract, source, timeline) {
  if (
    recorded?.status !== "approved" ||
    !source ||
    recorded.revision !== contract?.revision ||
    recorded.label !== readyLabel ||
    !recorded.reviewer
  )
    return null;
  const application = timeline.application(
    recorded.reviewEventId,
    recorded.reviewer,
  );
  const previous = attestationPayload(
    findFeedback(snapshot.comments, snapshot.validatorLogin)?.body,
    sourceEvidenceMarker,
  );
  const exactEdit =
    previous?.edit ??
    (recorded.source?.editId
      ? { id: recorded.source.editId, editedAt: recorded.source.editedAt }
      : null);
  const noticedAt = recorded.evaluatedAt ?? recorded.publishedAt;
  // Old notices without exact identities can carry only an edit strictly
  // before the recorded evaluation. Equal-second edits cannot prove it.
  const unchanged = exactEdit
    ? same(exactEdit, source.edit)
    : source.edit.editedAt === null ||
      (noticedAt && source.edit.editedAt < noticedAt);
  if (!application || application.actor !== recorded.reviewer || !unchanged)
    return null;
  const factory = isFactoryTriageAuthor(
    recorded.reviewer,
    snapshot.triageResult,
  );
  const proof =
    recorded.factoryReview?.refusal === null
      ? recorded.factoryReview.attestation
      : recorded.factoryTriage?.attestation;
  const attestation = factory && proof?.edit ? proof : null;
  return {
    ...noGrant,
    status: "current",
    grantor: recorded.reviewer,
    revision: recorded.revision,
    source,
    application,
    attestation,
  };
}

function grantEnding(
  snapshot,
  result,
  contract,
  source,
  grant,
  feedback,
  timeline,
) {
  const removed = timeline.firstRemovalAfter(grant.application.id);
  const transition = selectedSourceTransition(snapshot, result, feedback);
  const previous = grant.source;
  let replacement = transition;
  if (
    !result.valid ||
    grant.revision !== contract?.revision ||
    !same(previous, source)
  ) {
    const comment = snapshot.event?.comment;
    const previousComment =
      previous.type === "comment"
        ? snapshot.comments.find(({ id }) => String(id) === previous.id)
        : null;
    const previousNode = previousComment?.node_id ?? previous.id;
    const edits = snapshot.sourceHistory?.[previousNode]?.edits ?? [];
    const baseline = edits.findIndex(({ id }) => id === previous.edit.id);
    const firstEdit =
      previous.edit.editedAt === null
        ? edits.at(-1)
        : baseline > 0
          ? edits[baseline - 1]
          : null;
    if (firstEdit) replacement = firstSourceChange(replacement, firstEdit);
    if (source && !same(previous, source)) {
      const currentComment = result.contract?.comment;
      const at =
        source.edit.editedAt ??
        currentComment?.created_at ??
        currentComment?.createdAt;
      if (at && at >= grant.application.at)
        replacement = firstSourceChange(replacement, {
          id: source.edit.id,
          editedAt: at,
        });
    }
    const deleted =
      snapshot.event?.kind === "commentDeleted" &&
      previous.type === "comment" &&
      (String(comment?.id) === previous.id ||
        (comment?.body &&
          agentBriefHeading(comment.body) &&
          BigInt(comment.id) > BigInt(previous.id)));
    replacement ??= {
      id: deleted
        ? `deleted-comment:${comment.nodeId ?? comment.id}`
        : `source-change:${digest(JSON.stringify({ previous, source })).slice(7)}`,
      editedAt: snapshot.evaluatedAt,
    };
  }
  if (removed && (!replacement || removed.created_at < replacement.editedAt))
    return {
      kind: "ready-removed",
      id: String(removed.id),
      at: removed.created_at,
    };
  return (
    replacement && {
      kind: "source-changed",
      id: replacement.id,
      at: replacement.editedAt,
    }
  );
}

function firstSourceChange(previous, next) {
  return previous && previous.editedAt <= next.editedAt ? previous : next;
}

// The creation snapshot's review of an unedited direct contract, for either the
// `opened` run or a `labeled` run, whichever arrives first. The opening payload
// shows the one readiness label the issue was created with. A `labeled` run has
// no such payload: a readiness trigger reviews from the creation snapshot only
// when its sender is the opener, the issue's author, and the timeline must show
// the opener applying the label in the issue's creation second. Otherwise the run is
// decided as any later review. Either run then checks the opener's role as it
// checks any reviewer's, so an opener without an authorizing role gets the same
// rejection in either order.
function creationLabelEvent(
  currentEvent,
  issue,
  result,
  label,
  timeline,
  openingEligible,
) {
  if (result.contract.type !== "issue-body" || !openingEligible || !label)
    return null;
  if (currentEvent.kind === "labeled") {
    if (
      !issue.user?.login ||
      (readinessTransitionLabel(currentEvent) && !timeline.sentByOpener())
    )
      return null;
    return timeline.creationReview(label, issue.user, {
      openingPayload: false,
    });
  }
  const openingReadyLabels =
    currentEvent.openingLabels
      ?.map(labelName)
      .filter((name) => readyLabels.has(name)) ?? [];
  if (
    currentEvent.kind !== "opened" ||
    openingReadyLabels.length !== 1 ||
    openingReadyLabels[0] !== label
  ) {
    return null;
  }
  return timeline.creationReview(label, currentEvent.actor, {
    openingPayload: true,
  });
}

function openingReviewId(issue) {
  return `opened:${issue.node_id ?? issue.id ?? issue.number}:${issue.created_at ?? "unknown"}`;
}

// Readiness the factory's triage run applied. It counts when the
// current contract is the Agent Brief the factory's account posted as that
// run's triage result, which names the run on exactly one marked line, and the
// run did not write the issue. An issue the factory's account opened names the
// run that wrote it on one marked line too; without one, the writer is unknown.
// Refusals name `reviewer` as GitHub reports it, not the configured spelling.
function triageAuthority(snapshot, result, reviewer) {
  const { issue, triageResult } = snapshot;
  if (directContractKinds.includes(result.kind)) {
    const contract = contractRevision(snapshot, result);
    const review = factoryReview(snapshot, result, contract);
    if (review && !review.refusal)
      return { authorized: true, run: review.run, reviewAttested: true };
    return {
      authorized: false,
      refusal: `@${reviewer}'s readiness on this ${result.kind} is not backed by a valid factory review attestation of revision ${contract.revision}. ${review?.refusal ?? missingReview(snapshot)} A person may review it instead.`,
    };
  }
  const attestationNote = reviewAttestations(snapshot.comments).length
    ? " A factory review attestation authorizes only a direct specification or implementation ticket."
    : "";
  if (result.contract.type === "issue-body") {
    const association = bodyTriageAssociation(
      snapshot,
      contractRevision(snapshot, result),
    );
    if (association) return { authorized: true, run: association.run };
    return {
      authorized: false,
      refusal: `@${reviewer}'s readiness lacks authenticated exact-body factory triage proof.${attestationNote} A person must review it.`,
    };
  }
  const brief = result.contract.comment;
  const edit =
    snapshot.sourceEdits?.[
      String(brief?.node_id ?? brief?.nodeId ?? brief?.id)
    ];
  if (!edit || edit.editedAt !== null)
    return {
      authorized: false,
      refusal: `@${reviewer}'s selected Agent Brief lacks authenticated unedited publication proof. An edited brief requires an independent person to review the current revision.${attestationNote}`,
    };
  const run = isFactoryTriageAuthor(
    (brief.user ?? brief.author)?.login,
    triageResult,
  )
    ? canonWriterRun(brief.body)
    : null;
  if (!run)
    return {
      authorized: false,
      refusal: `@${reviewer}'s readiness is not backed by the factory's triage result for this revision.${attestationNote}`,
    };
  if (!isFactoryTriageAuthor(issue.user?.login, triageResult))
    return { authorized: true, run };
  const writer = canonWriterRun(issue.body);
  if (!writer)
    return {
      authorized: false,
      refusal: `The factory opened this issue without naming the run that wrote it, so its triage run ${run} cannot accept the brief. A person must review it.`,
    };
  if (writer === run)
    return {
      authorized: false,
      refusal: `The factory's triage run ${run} wrote this issue, so it cannot accept the brief. A person must review it.`,
    };
  return { authorized: true, run };
}

// The comments carrying a factory review attestation line, in posting order.
function reviewAttestations(comments) {
  return comments.filter((comment) =>
    comment.body?.includes(`<!-- ${reviewAttestationMarker}`),
  );
}

// The factory review attestation a direct contract's evaluation observes: the
// latest one the configured triage author posted, with the reason it backs no
// readiness of the current revision, or `refusal: null` when it does. It must
// be unedited, carry the attestation's own run, name this
// repository, issue, revision and body source, and come from a run that did not
// write the issue, as the triage result's writer rule decides. `null` without a
// factory triage configuration, for any other kind, or when the author posted
// none. A deleted attestation is no longer observed.
function factoryReview(snapshot, result, contract) {
  const { issue, triageResult } = snapshot;
  if (!triageResult || !directContractKinds.includes(result.kind)) return null;
  const comment = reviewAttestations(snapshot.comments).findLast((candidate) =>
    isFactoryTriageAuthor(
      (candidate.user ?? candidate.author)?.login,
      triageResult,
    ),
  );
  if (!comment) return null;
  const payload = attestationPayload(comment.body, reviewAttestationMarker);
  const edit =
    snapshot.sourceEdits?.[
      String(comment.node_id ?? comment.nodeId ?? comment.id)
    ] ?? null;
  const run =
    typeof payload?.run === "string" && payload.run.trim() ? payload.run : null;
  const factoryOpened = isFactoryTriageAuthor(issue.user?.login, triageResult);
  const writer = factoryOpened ? canonWriterRun(issue.body) : null;
  const refusal = !edit
    ? "Its edit history was not read, so it cannot be shown unedited."
    : edit.editedAt !== null
      ? "It was edited after posting; post a new attestation instead."
      : (verifyReviewAttestation(comment.body, {
          repository: snapshot.repository,
          issue: String(issue.node_id ?? issue.nodeId),
          run,
          revision: contract.revision,
          source: contract.source,
        }) ??
        (factoryOpened && !writer
          ? `The factory opened this issue without naming the run that wrote it, so its triage run ${run} cannot accept it.`
          : writer === run
            ? `The factory's triage run ${run} wrote this issue, so it cannot accept it.`
            : null));
  return {
    run,
    revision: /^sha256:[a-f0-9]{64}$/.test(payload?.revision ?? "")
      ? payload.revision
      : null,
    attestation: {
      id: String(comment.id),
      revision: digest(comment.body),
      edit,
    },
    refusal,
  };
}

// Why no review attestation backs the factory's readiness when its author
// posted none.
function missingReview(snapshot) {
  const { event, comments, triageResult } = snapshot;
  if (
    event?.kind === "commentDeleted" &&
    event.comment?.body?.includes(`<!-- ${reviewAttestationMarker}`)
  )
    return "Its review attestation was deleted; post a new one.";
  const other = reviewAttestations(comments).findLast(
    (comment) =>
      !isFactoryTriageAuthor(
        (comment.user ?? comment.author)?.login,
        triageResult,
      ),
  );
  return other
    ? `The review attestation @${(other.user ?? other.author)?.login} posted is not the configured triage author's.`
    : "The configured triage author posted no review attestation.";
}

// The review attestation as a result publishes it, with `publishedAt`: when a
// notice first named this same observation, carried by later results, or
// `null` in the result that first names it, like a revision's `publishedAt`.
function publishedReview(review, recorded, previousFeedback) {
  if (!review) return null;
  const noticed = recorded?.factoryReview;
  const { publishedAt: _, ...previous } = noticed ?? {};
  return {
    ...review,
    publishedAt:
      noticed && same(previous, review)
        ? firstPublication(noticed, previousFeedback)
        : null,
  };
}

function reviewerAuthority(permissions, login) {
  const permission =
    permissions && Object.hasOwn(permissions, login)
      ? permissions[login]
      : null;
  if (permission?.error) return { authorized: false, error: permission.error };
  return {
    authorized: ["admin", "maintain", "triage"].includes(permission?.role),
  };
}

// Every login whose repository role a decision can consult: each actor on a
// readiness-label event, the reviewer recorded in the feedback, and the sender
// of an opening event. A `labeled` run reviews from the creation snapshot only
// when the opener is that label event's actor, so the opener's role is read
// whenever it can decide the outcome.
function reviewerLogins(snapshot) {
  const { event, issue, comments, validatorLogin, triageResult } = snapshot;
  const recorded = previousState(findFeedback(comments, validatorLogin)?.body);
  const candidate = issueTimeline(snapshot).latestReadinessTransition();
  const logins = new Set();
  if (issue.labels.map(labelName).includes(readyLabel)) {
    const login =
      candidate?.event === "labeled"
        ? candidate.actor?.login
        : event.kind === "opened"
          ? event.actor?.login
          : null;
    if (
      login &&
      eventId(candidate) !==
        (recorded?.grant?.application?.id ?? recorded?.reviewEventId)
    )
      logins.add(login);
  }
  if (snapshot.seamsBoundary && !recorded?.seamsExemption && recorded?.reviewer)
    logins.add(recorded.reviewer);
  return [...logins].filter(
    (login) => !isFactoryTriageAuthor(login, triageResult),
  );
}

// The validator's latest result on an issue: the latest marked comment by
// the selected account, with its state, `null` when the line is missing,
// malformed or of an unknown format. Comments carry their author as `user`, as
// GitHub's REST API names it, or as `author`, as Postern's port does. The
// `triage` readiness command reads results through this function.
export function issueContractResult(
  comments,
  validatorLogin = actionsValidatorLogin,
) {
  const comment = findFeedback(comments ?? [], validatorLogin) ?? null;
  const state = feedbackState(comment?.body);
  return {
    comment,
    state:
      state?.format === verdictFormat && !validVerdict(state) ? null : state,
  };
}

// The published schema uses this subset of JSON Schema. Keep the schema as
// the source of the rules and let the standalone reader run without npm.
const verdictSchemaKeywords = new Set([
  "$schema",
  "$id",
  "$defs",
  "title",
  "$ref",
  "type",
  "const",
  "enum",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "uniqueItems",
  "minLength",
  "pattern",
  "allOf",
  "oneOf",
  "not",
  "if",
  "then",
]);

function matchesVerdictSchema(value, rule) {
  if (Object.keys(rule).some((keyword) => !verdictSchemaKeywords.has(keyword)))
    throw new Error("The verdict schema uses an unsupported keyword.");
  if (rule.$ref) {
    const definition =
      verdictSchema.$defs[rule.$ref.replace(/^#\/\$defs\//, "")];
    if (!definition || !matchesVerdictSchema(value, definition)) return false;
  }
  const type =
    value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (rule.type && ![rule.type].flat().includes(type)) return false;
  if (Object.hasOwn(rule, "const") && !isDeepStrictEqual(value, rule.const))
    return false;
  if (rule.enum && !rule.enum.some((item) => isDeepStrictEqual(item, value)))
    return false;
  if (typeof value === "string") {
    if (rule.minLength && [...value].length < rule.minLength) return false;
    if (rule.pattern && !new RegExp(rule.pattern, "u").test(value))
      return false;
  }
  if (Array.isArray(value)) {
    if (
      rule.items &&
      !value.every((item) => matchesVerdictSchema(item, rule.items))
    )
      return false;
    if (
      rule.uniqueItems &&
      value.some((item, index) =>
        value
          .slice(0, index)
          .some((previous) => isDeepStrictEqual(item, previous)),
      )
    )
      return false;
  }
  if (type === "object") {
    if (rule.required?.some((key) => !Object.hasOwn(value, key))) return false;
    const properties = rule.properties ?? {};
    for (const [key, field] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        if (!matchesVerdictSchema(field, properties[key])) return false;
      } else if (rule.additionalProperties === false) return false;
    }
  }
  if (rule.allOf?.some((part) => !matchesVerdictSchema(value, part)))
    return false;
  if (
    rule.oneOf &&
    rule.oneOf.filter((part) => matchesVerdictSchema(value, part)).length !== 1
  )
    return false;
  if (rule.not && matchesVerdictSchema(value, rule.not)) return false;
  if (
    rule.if &&
    matchesVerdictSchema(value, rule.if) &&
    !matchesVerdictSchema(value, rule.then)
  )
    return false;
  return true;
}

function validVerdict(state) {
  if (!matchesVerdictSchema(state, verdictSchema)) return false;
  const { grant, contract } = state;
  return (
    grant.status !== "current" ||
    (grant.grantor === grant.application.actor &&
      grant.revision === contract.revision &&
      isDeepStrictEqual(grant.source, contract.source))
  );
}

// A result's state. A line without `format` is the earlier unversioned record,
// which the next evaluation replaces. It is read in today's terms: under a
// "needs attention" or "structure corrected" notice it carried an earlier
// state forward, which approves nothing.
function feedbackState(body) {
  const line = feedbackStateLine(body);
  if (!line) return null;
  let state;
  try {
    state = JSON.parse(line.slice(feedbackStatePrefix.length, -4));
  } catch {
    return null;
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  if (state.format === verdictFormat)
    return state.contract &&
      state.evaluation &&
      state.grant &&
      state.observation &&
      (!state.seamsExemption || validSeamsExemption(state.seamsExemption))
      ? state
      : null;
  // Read stored approvals in today's vocabulary, without changing timeline
  // transition handling. Written results retain the current canonical names.
  state.label = canonicalLabelName(state.label);
  if (state.seamsExemption && typeof state.seamsExemption === "object")
    state.seamsExemption.label = canonicalLabelName(state.seamsExemption.label);
  if (state.format === seamsResultFormat) {
    if (
      !validSeamsExemption(state.seamsExemption) ||
      !(
        (state.revision === null &&
          state.source === null &&
          ["needs-attention", "no-contract"].includes(state.status)) ||
        (state.seamsExemption.revision === state.revision &&
          same(state.seamsExemption.source, state.source))
      )
    )
      return null;
    if (state.baseFormat === bodyResultFormat)
      return validBodyResult(state) ? state : null;
    return state.baseFormat === resultFormat && validResultCore(state)
      ? state
      : null;
  }
  if (state.format === reviewResultFormat) {
    if (!validFactoryReview(state)) return null;
    if (state.baseFormat === bodyResultFormat)
      return validBodyResult(state) ? state : null;
    return state.baseFormat === resultFormat && validResultCore(state)
      ? state
      : null;
  }
  if (Object.hasOwn(state, "format"))
    return state.format === resultFormat ||
      (state.format === bodyResultFormat && validBodyResult(state))
      ? state
      : null;
  const notice = normalizeMarkdown(body);
  const carriedUnder = notice.includes(needsAttentionHeading)
    ? "needs-attention"
    : notice.includes(structureCorrectedHeading)
      ? "no-contract"
      : null;
  return carriedUnder
    ? {
        ...state,
        status: carriedUnder,
        revision: null,
        label: null,
        reviewer: null,
        reviewEventId: null,
      }
    : state;
}

// Legacy notices remain readable for revision barriers and retained proofs.
function previousState(body) {
  const state = feedbackState(body);
  if (state?.format !== verdictFormat) return state;
  return {
    ...state,
    ...state.evaluation,
    revision: state.contract.revision,
    publishedAt: state.contract.publishedAt,
    rejectedCreationLabel: state.contract.rejectedCreationLabel,
  };
}

function feedbackStateLine(body = "") {
  return (
    normalizeMarkdown(body)
      .split("\n")
      .find(
        (candidate) =>
          candidate.startsWith(feedbackStatePrefix) &&
          candidate.endsWith(" -->"),
      ) ?? null
  );
}

function readinessLabels(labels) {
  return [...labels].filter((label) => readyLabels.has(label));
}

// The validator's own removal of a label, which cleans up a recorded decision.
function isValidatorRemoval(candidate, validatorLogin) {
  return (
    candidate.event === "unlabeled" &&
    matchesResultAccount(candidate.actor?.login, validatorLogin)
  );
}

// A readiness transition a result observes: any but the validator's own
// removal.
function isObservedTransition(candidate, validatorLogin) {
  return (
    isReadinessTransition(candidate) &&
    !isValidatorRemoval(candidate, validatorLogin)
  );
}

function isReadinessTransition(candidate) {
  return (
    ["labeled", "unlabeled"].includes(candidate.event) &&
    readyLabels.has(candidate.label?.name)
  );
}

// Timeline position decides the order of ready applications and removals.
// The authenticated creation application stands before all timeline events.
function issueTimeline({
  event,
  issue,
  issueEvents,
  validatorLogin = actionsValidatorLogin,
}) {
  if (!Array.isArray(issueEvents))
    throw new Error("The snapshot does not include the issue-event timeline.");
  const openingId = openingReviewId(issue);
  const transitions = issueEvents.filter(isReadinessTransition);
  const latest = transitions.at(-1) ?? null;

  function position(id) {
    if (id === openingId) return 0;
    const index = issueEvents.findIndex((entry) => eventId(entry) === id);
    return index < 0 ? null : index + 1;
  }
  function follows(later, earlier) {
    if (earlier == null) return true;
    const before = position(earlier);
    const after = position(later);
    return before !== null && after !== null && before < after;
  }
  return {
    latestReadinessTransition: () => latest,
    latestObservedTransition: () =>
      transitions.findLast((candidate) =>
        isObservedTransition(candidate, validatorLogin),
      ) ?? null,
    follows,
    namesOpeningApplication(previous, application) {
      return (
        previous.id === openingId &&
        application.id === eventId(transitions[0]) &&
        application.actor === previous.actor &&
        application.at === previous.at
      );
    },
    firstRemovalAfter(id) {
      return transitions.find(
        (candidate) =>
          candidate.event === "unlabeled" && follows(eventId(candidate), id),
      );
    },
    application(id, reviewer) {
      const candidate =
        id === openingId
          ? {
              id,
              event: "labeled",
              actor: issue.user,
              created_at: issue.created_at,
            }
          : transitions.find((entry) => eventId(entry) === id);
      return candidate?.actor?.login === reviewer
        ? readinessApplication(candidate)
        : null;
    },
    creationReview(label, opener, { openingPayload }) {
      if (!latest && !openingPayload) return null;
      if (
        latest &&
        (transitions[0] !== latest ||
          latest.event !== "labeled" ||
          latest.label?.name !== label ||
          latest.actor?.login !== opener?.login)
      )
        return null;
      if (!openingPayload && latest.created_at !== issue.created_at)
        return null;
      return {
        id: latest?.id ?? openingId,
        event: "labeled",
        label: { name: label },
        actor: opener,
        created_at: latest?.created_at ?? issue.created_at,
      };
    },
    recordsApplication(label, login, barrier) {
      return (
        latest?.event === "labeled" &&
        latest.label?.name === label &&
        latest.actor?.login === login &&
        follows(eventId(latest), barrier)
      );
    },
    sentByOpener() {
      return (
        Boolean(issue.user?.login) && event.actor?.login === issue.user.login
      );
    },
  };
}

// Every evaluation writes its result, even when the decision is unchanged, so
// a result older than the issue's latest activity shows the validator has not
// run since.
const sourceEvidenceMarker = "repo-canon:selected-source";

// The v1 revision retains its original bytes. Authenticated edit evidence is
// private validator metadata beside that protocol, not another consumer-facing
// decision. Prepared feedback owns its approval; deleting it cannot authorize
// the old readiness event. Body mode additionally retains feedback in its
// existing durable ledger. No new storage or grant format is introduced here.
function selectedSourceEvidence(snapshot, result) {
  if (!result.contract || !snapshot.sourceEdits) return null;
  const comment = result.contract.comment;
  const key =
    result.contract.type === "comment"
      ? String(comment.node_id ?? comment.nodeId ?? comment.id)
      : String(snapshot.bodyRevision.id);
  const edit = snapshot.sourceEdits[key];
  return edit
    ? {
        source: { type: result.contract.type, id: key },
        edit,
        at: snapshot.evaluatedAt ?? null,
        comments: observationComments(
          snapshot.comments,
          snapshot.validatorLogin,
        ).map((comment) =>
          String(comment.node_id ?? comment.nodeId ?? comment.id),
        ),
      }
    : null;
}

// The deletion of an Agent Brief newer than the selected Brief source, as its
// recorded invalidation names it; a direct body owns its own selection. A deletion already recorded is a replay and
// changes nothing, so it cannot end a grant made after it.
function supersedingDeletion(snapshot, result, recorded) {
  const deleted =
    snapshot.event?.kind === "commentDeleted" ? snapshot.event.comment : null;
  const selected = result.contract?.comment;
  if (
    directContractKinds.includes(result.kind) ||
    !deleted?.body ||
    !agentBriefHeading(deleted.body) ||
    (selected && BigInt(deleted.id) <= BigInt(selected.id))
  )
    return null;
  const id = `deleted-comment:${deleted.nodeId ?? deleted.id}`;
  return recorded?.sourceInvalidation === id ? null : id;
}

function selectedSourceTransition(snapshot, result, previousFeedback) {
  const recorded = previousState(previousFeedback?.body);
  if (!recorded?.revision || !result.contract || !snapshot.sourceHistory)
    return null;
  const bodyMode = snapshot.contractSources?.mode === "body";
  // A protected legacy comment can be retired by a newer Brief, but an
  // ordinary intake body edit cannot displace it in body mode.
  if (bodyMode && snapshot.selectedSource?.selection.state !== "eligible")
    return null;
  const current = selectedSourceEvidence(snapshot, result);
  const previous = attestationPayload(
    previousFeedback.body,
    sourceEvidenceMarker,
  );
  const since =
    previous?.at ??
    recorded.evaluatedAt ??
    previousFeedback.updated_at ??
    previousFeedback.updatedAt;
  // A direct body owns selection while its edit stays unchanged.
  if (directContractKinds.includes(result.kind) || !since || !current)
    return null;
  const deletion = supersedingDeletion(snapshot, result, recorded);
  if (deletion) return { id: deletion, editedAt: snapshot.evaluatedAt };
  const selected = result.contract.comment;
  const newer = observationComments(
    snapshot.comments,
    snapshot.validatorLogin,
  ).filter((comment) => !selected || BigInt(comment.id) > BigInt(selected.id));
  const sources = [
    {
      node: snapshot.bodyRevision.id,
      selects: (body) =>
        directContractKinds.includes(identifyContractContent(body)),
    },
    ...newer.map((comment) => ({
      node: String(comment.node_id ?? comment.nodeId ?? comment.id),
      selects: agentBriefHeading,
      comment,
    })),
  ];
  const observation =
    recorded.format === verdictFormat ? recorded.observation : null;
  let change = null;
  for (const { node, selects, comment } of sources) {
    if (bodyMode && !comment) continue;
    const history = snapshot.sourceHistory[node]?.edits ?? [];
    const knownEdit = comment
      ? observation?.commentEdits.find(({ id }) => id === String(comment.id))
          ?.edit
      : observation?.bodyEdit;
    const seen = history.findIndex(({ id }) => id === knownEdit?.id);
    const edits = seen < 0 ? history : history.slice(0, seen);
    const initial = comment?.created_at ?? comment?.createdAt;
    // GitHub returns the result of each edit, but not a comment's original text.
    if (initial >= since && edits.length && !previous?.comments?.includes(node))
      change = firstSourceChange(change, {
        id: `created:${node}`,
        editedAt: initial,
      });
    for (const edit of edits.toReversed())
      if (edit.editedAt >= since && (edit.deletedAt || selects(edit.diff)))
        change = firstSourceChange(change, edit);
  }
  return change;
}

function feedbackChange(snapshot, body) {
  const { comments, validatorLogin } = snapshot;
  const existing = findFeedback(comments, validatorLogin);
  const assessed = assessStructure(snapshot);
  const evidence = selectedSourceEvidence(snapshot, assessed);
  if (evidence)
    body = body.replace(
      "\n</details>",
      `\n<!-- ${sourceEvidenceMarker} ${JSON.stringify(evidence)} -->\n\n</details>`,
    );
  const classification = classificationDiscrepancy(snapshot, assessed);
  if (classification)
    body = body.replace(
      "\n</details>",
      `\nClassification discrepancy: ${classification}\n\n</details>`,
    );
  return { commentId: existing ? existing.id : null, body };
}

// Classification is displayed independently of structure, source selection and
// revision. A discrepancy never changes the decision or readiness association.
function classificationDiscrepancy(snapshot, result) {
  if (!result.usesWorkflowState) return null;
  const body = result.contract?.body ?? snapshot.issue.body ?? "";
  const heading =
    result.kind === "triaged Agent Brief" ? agentBriefHeading(body) : null;
  const expected = heading
    ? normalize(
        parseBriefFields(markdownSection(body, heading)).get("category") ?? "",
      )
    : result.kind === "bug report"
      ? "bug"
      : result.kind === "feature request"
        ? "enhancement"
        : null;
  const carried = [...result.labels].filter((label) =>
    label.startsWith("type:"),
  );
  if (categories.has(expected)) {
    const wanted = categoryLabel(expected);
    if (carried.length !== 1 || carried[0] !== wanted)
      return `content classifies this request as \`${wanted}\`; observed ${carried.map((label) => `\`${label}\``).join(", ") || "no category labels"}. Classification does not affect contract validity or readiness.`;
  } else if (
    carried.length > 1 ||
    (directContractKinds.includes(result.kind) && carried.length)
  ) {
    return `observed ${carried.map((label) => `\`${label}\``).join(", ")} beside ${result.kind}. Classification does not affect contract validity or readiness.`;
  }
  return null;
}

function findFeedback(comments, validatorLogin = actionsValidatorLogin) {
  return [...comments]
    .reverse()
    .find(
      (comment) =>
        comment.body?.includes(feedbackMarker) &&
        matchesResultAccount(
          (comment.user ?? comment.author)?.login,
          validatorLogin,
        ),
    );
}

// The self-contained wire envelope is defined in issue-contract-v5.md.
function resultLine(published, status) {
  const state = {
    format: verdictFormat,
    contract: {
      kind: published.kind,
      revision: published.revision,
      source: published.source,
      status,
      publishedAt: published.publishedAt,
      rejectionReason: status === "invalid" ? published.rejectionReason : null,
      rejectedCreationLabel: published.rejectedCreationLabel,
    },
    grant: published.grant,
    selection: published.selection,
    observation: published.observation,
    observedStops: published.observedStops,
    factoryTriage: published.factoryTriage,
    factoryReview: published.factoryReview,
    seamsExemption: published.seamsExemption,
    evaluation: {
      event: published.event,
      evaluatedAt: published.evaluatedAt,
      observedEventId: published.observedEventId,
      sourceInvalidation: published.sourceInvalidation,
    },
  };
  // JSON escapes keep angle brackets out of the HTML comment's contents.
  const json = JSON.stringify(state)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  return `${feedbackMarker}\n${feedbackStatePrefix}${json} -->`;
}

// The `comment` skill's limit: a lead line holds at most 100 characters.
// Seam (deferred): the lead-line limit; consumers: 1; wrap at 2.
const leadLineLimit = 100;

// A notice after the result line: its lead line, the status marker and the
// outcome in bold followed by facts, then anything a person must act on, then
// the explanation collapsed under a summary stating the decision.
function feedbackNotice({
  lead,
  facts = [],
  visible = null,
  summary,
  details,
}) {
  return [
    [lead, ...facts.filter(Boolean)].join(" · "),
    visible,
    `<details>\n<summary>${summary}</summary>\n\n${details.filter(Boolean).join("\n\n")}\n\n</details>`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

const revisionFact = (revision) =>
  `revision \`${revision.replace(/^sha256:/, "").slice(0, 7)}\``;

// A refusal reason short enough to end a lead line that already holds
// `before`: its first sentence, ending at a stop outside code, cut at a word
// outside code and marked when cut. The full reason stays in the notice's
// details.
function shortReason(reason, before) {
  const room = leadLineLimit - [...`${before} · `].length;
  const sentence = /^(?:[^`.!?]|`[^`]*`|[.!?](?!\s))*/
    .exec(reason)[0]
    .trimEnd()
    .replace(/[.!?]$/, "");
  if ([...sentence].length <= room) return sentence;
  const words = sentence.split(" ");
  let kept = "";
  for (const word of words) {
    const next = kept ? `${kept} ${word}` : word;
    if ([...next].length + 1 > room) break;
    kept = next;
  }
  while (kept && (kept.match(/`/g) ?? []).length % 2)
    kept = kept.slice(0, kept.lastIndexOf("`")).trimEnd();
  return `${kept.replace(/[,;:]$/, "")}…`;
}

// A retained Seams exemption keeps its Agent Brief's revision in the result.
function invalidFeedback(errors, evaluation) {
  const { kind, revision } = evaluation;
  return `${resultLine({ ...evaluation, rejectionReason: errors.join("\n") }, "invalid")}\n${feedbackNotice(
    {
      lead: "👤 **Contract needs attention**",
      facts: [
        revision && revisionFact(revision),
        "its writer fixes the items below",
      ],
      visible: errors.map((error) => `- ${error}`).join("\n"),
      summary: revision
        ? "Structure incomplete, so no readiness"
        : "Structure incomplete, so no revision and no readiness",
      details: [
        revision &&
          `The ${kind} at revision \`${revision}\` lacks the required structure.`,
        "Fix the items above. Structural validation will re-run, but only an authorized reviewer can grant readiness.",
      ],
    },
  )}`;
}

function grantFeedback(published, contractStatus) {
  const { grant, revision, kind, footprint, observedStops } = published;
  const state = resultLine(published, contractStatus);
  const lead = {
    current: "✅ **Readiness recorded**",
    stale: "❌ **Readiness stale**",
    refused: "❌ **Readiness refused**",
    withdrawn: "🔁 **Readiness withdrawn**",
    absent: revision
      ? "👤 **Awaiting review**"
      : "⏭️ **Contract not required**",
  }[grant.status];
  const fact = revision && revisionFact(revision);
  const grantInstruction =
    "A repository admin, maintainer, or collaborator with the triage role reviews the exact published revision, removes `state:triage` and applies `state:ready`. If an earlier application is still present, remove `state:ready` before applying it again.";
  const notice = feedbackNotice({
    lead,
    facts: [
      fact,
      grant.reason &&
        shortReason(grant.reason, [lead, fact].filter(Boolean).join(" · ")),
    ],
    visible:
      grant.status === "current" && observedStops.includes("state:triage")
        ? "Remove `state:triage` when granting readiness."
        : null,
    summary: {
      current: "Grant bound to the exact selected source",
      absent: revision
        ? "The published revision awaits authorized review"
        : "The issue carries no implementation contract",
      refused: "The readiness application needs a fresh authorized review",
      stale: "The selected source changed after the grant",
      withdrawn: "Removing the readiness label ended the grant",
    }[grant.status],
    details: [
      grant.status === "current"
        ? `@${grant.grantor} granted readiness for the ${kind} at revision \`${revision}\`. Live stops hold work while the grant stays current.`
        : (grant.reason ??
          (!revision
            ? `The ${kind} carries no implementation contract.`
            : null)),
      revision &&
        grant.status !== "current" &&
        `Selected revision: \`${revision}\`.`,
      revision && grant.status !== "current" && grantInstruction,
      footprint,
    ],
  });
  return `${state}\n${notice}`;
}

// While a human readiness trigger is unrecorded, the adapter re-reads the
// issue events every two seconds, waiting thirty seconds at most in total, then
// decides from the last read. The wait is `node:timers/promises`'s
// `setTimeout`, which the adapter tests replace so they use no real time.
// They replace `now`, the clock that dates each evaluation, likewise.
const triggerWaitInterval = 2000;
const triggerWaitBound = 30000;

// The trigger runs this checkout from the trusted default branch. Resolve
// relative to the installed validator, independently of the caller's cwd.
export function readFactoryAccount() {
  const path = new URL(
    `../../${issueContractAccountSelection}`,
    import.meta.url,
  );
  try {
    const { triageResult, resultAccount } = readIssueContractAccounts(
      readFileSync(path, "utf8"),
      "github",
    );
    if (resultAccount.error) console.warn(resultAccount.error);
    return triageResult;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Read the block map emitted by Repo Standards. An unsupported declaration
// must not fall through to a legacy account or look like an empty inventory.
function selectionAccounts(source) {
  if (source === null) return null;
  const invalid = () =>
    new Error(`Invalid accounts map in ${issueContractAccountSelection}.`);
  const lines = source
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:#.*)?$/.test(line));
  if (lines.some((line) => !/^ |^[\w"'-]+ *:(?: |$)/.test(line)))
    throw invalid();
  const accountsKey = /^(?:accounts|"accounts"|'accounts')\s*:/;
  const starts = lines.flatMap((line, index) =>
    accountsKey.test(line.trimStart()) ? [index] : [],
  );
  if (!starts.length) return null;
  const [start] = starts;
  // An indented accounts key is a misplaced declaration, never an absent one.
  if (
    starts.length !== 1 ||
    !accountsKey.test(lines[start]) ||
    !/^[^:]+: *(?:#.*)?$/.test(lines[start])
  )
    throw invalid();
  const accounts = new Map();
  const accountEntry =
    /^ {2}(['"]?)([a-z0-9]+(?:-[a-z0-9]+)*)\1: +(['"]?)([A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?(?:\[bot\])?)\3(?: +#.*| *)$/;
  // Within the login alphabet, these YAML 1.2 core scalars need quotes
  // to represent strings. The CLI quotes them when writing the selection.
  const plainNonString =
    /^(?:null|Null|NULL|true|True|TRUE|false|False|FALSE|\d+(?:[eE]-?\d+)?|0o[0-7]+|0x[0-9a-fA-F]+)$/;
  for (const line of lines.slice(start + 1)) {
    if (!/^\s/.test(line)) break;
    const entry = accountEntry.exec(line);
    if (!entry) throw invalid();
    const [, roleQuote, role, loginQuote, login] = entry;
    if (
      accounts.has(role) ||
      (!roleQuote && plainNonString.test(role)) ||
      (!loginQuote && plainNonString.test(login))
    )
      throw invalid();
    accounts.set(role, login);
  }
  if (!accounts.size) throw invalid();
  return accounts;
}

// Repo Standards owns the selection's format. Canon assigns meaning to the
// factory and runner roles. The acting login still identifies the validator
// when it publishes its own results.
export function readIssueContractAccounts(
  selection,
  location,
  readError = null,
) {
  let accounts;
  let error = readError;
  try {
    accounts = selectionAccounts(selection);
  } catch (cause) {
    error = cause.message;
  }
  const factoryAuthor = accounts?.get("factory");
  const runner = location === "runner" ? accounts?.get("runner") : undefined;
  const resultAccount = {
    login: location === "runner" ? (runner ?? null) : actionsValidatorLogin,
    configured: Boolean(runner),
    error:
      error ??
      (location === "runner" && !runner
        ? `Declare accounts.runner in ${issueContractAccountSelection} at the runner check location.`
        : null),
  };
  return {
    resultAccount,
    triageResult: factoryAuthor ? { author: factoryAuthor } : null,
    factoryAuthor,
    factoryError: error,
    validatorLogin: resultAccount.login,
    grantInspectionError: location === "runner" ? resultAccount.error : null,
  };
}

export function pinnedIssueContractAccounts(
  { files, evidence },
  { allowLegacyGithub = false } = {},
) {
  // Legacy hosted repositories can have no location declaration.
  const location =
    allowLegacyGithub && files.requiredChecks === null
      ? "github"
      : checkLocation(parseRequiredChecks(files.requiredChecks));
  const accounts = readIssueContractAccounts(files.selection, location);
  if (!accounts.resultAccount.login)
    throw new Error(`${evidence}: ${accounts.resultAccount.error}`);
  return { ...accounts, location };
}

// A tracker label change as the decision's timeline reads it.
function timelineEvent(change) {
  return {
    id: change.id,
    event: change.action === "added" ? "labeled" : "unlabeled",
    label: { name: change.label },
    actor: change.actor,
    created_at: change.time,
  };
}

// The ID of the latest readiness change among the tracker's label changes that
// a result records as observed, `null` for none. The `triage` readiness
// command waits for a result that observed it.
export function observedChangeId(
  changes,
  validatorLogin = actionsValidatorLogin,
) {
  return eventId(
    changes
      .map(timelineEvent)
      .findLast((candidate) => isObservedTransition(candidate, validatorLogin)),
  );
}

// Match the application's platform facts, including the authenticated opening
// representation until GitHub exposes its first label transition.
export function latestReadinessApplication(issue, changes) {
  const latest = changes.map(timelineEvent).findLast(isReadinessTransition);
  return readinessApplication(
    latest ?? {
      id: openingReviewId({
        node_id: issue.nodeId,
        created_at: issue.createdAt,
      }),
      event: "labeled",
      actor: issue.author,
      created_at: issue.createdAt,
    },
  );
}

export async function runIssueContractValidation(
  event,
  connection,
  resolveIssue,
  pause = wait,
  now = Date.now,
  triageResult = readFactoryAccount(),
  sourceConfiguration = contractSourceConfiguration(),
  resolveBoundary = resolveSeamsBoundary,
  sourceConnectionFor = specificationSourceConnections(connection),
  validatorLogin = actionsValidatorLogin,
) {
  const tracker = connection.issueTracker;
  if (!event) {
    console.log(
      "Skipped pull request discussion; issue contract validation handles issues only.",
    );
    return;
  }
  const issueNumber = event.issue;
  const current = await tracker.issue(issueNumber);
  if (current.state === "closed") {
    console.log(decideIssueContract({ issue: current }).message);
    return;
  }
  const { decision, facts, snapshot } = await readIssueContractDecision(
    event,
    connection,
    current,
    {
      resolveIssue,
      pause,
      now,
      triageResult,
      sourceConfiguration,
      resolveBoundary,
      sourceConnectionFor,
      validatorLogin,
      persist: true,
    },
  );
  if (facts?.mode === "body" && decision.sourceRecord)
    await saveContractSourceRecord(
      connection,
      issueNumber,
      facts,
      decision.sourceRecord,
    );
  let writtenFeedback;
  if (decision.feedback?.commentId == null && decision.feedback)
    writtenFeedback = await tracker.createComment(
      issueNumber,
      decision.feedback.body,
    );
  else if (decision.feedback)
    writtenFeedback = await tracker.updateComment(
      decision.feedback.commentId,
      decision.feedback.body,
    );
  if (facts?.mode === "body" && decision.feedback && facts.record) {
    const notice = {
      id: writtenFeedback?.id ?? decision.feedback.commentId,
      body: decision.feedback.body,
      user: { login: validatorLogin },
      updated_at: writtenFeedback?.updatedAt ?? snapshot.evaluatedAt,
    };
    const record = { ...facts.record, notice };
    if (
      feedbackState(decision.feedback.body)?.factoryTriage &&
      record.publication &&
      !record.publication.noticedAt
    )
      record.publication = {
        ...record.publication,
        noticedAt: notice.updated_at,
      };
    await saveContractSourceRecord(connection, issueNumber, facts, record);
  }
  (decision.exitCode === 0 ? console.log : console.error)(decision.message);
  return decision.exitCode;
}

// Adoption forecasts the installed validator's decision with the same live facts.
// The forecast confers no readiness and makes no ledger or feedback writes.
export async function inspectIssueContractGrant(
  connection,
  issue,
  {
    sourceConfiguration,
    triageResult,
    validatorLogin,
    sourceConnectionFor,
    deadline,
  },
) {
  const { decision, snapshot } = await readIssueContractDecision(
    {
      kind: "edited",
      issue: issue.number,
      repository: connection.repository.path,
    },
    connection,
    issue,
    {
      resolveIssue: ({ repository, number }) =>
        sourceConnectionFor(repository).issueTracker.issue(number),
      pause: (milliseconds) =>
        wait(milliseconds, undefined, { signal: deadline }),
      now: Date.now,
      sourceConfiguration,
      triageResult,
      validatorLogin,
      sourceConnectionFor,
      resolveBoundary: resolveSeamsBoundary,
      persist: false,
    },
  );
  if (!decision.feedback) throw new Error(decision.message);
  const grant = feedbackState(decision.feedback.body)?.grant;
  if (!grant)
    throw new Error("The validator did not produce a readiness verdict.");
  if (grant.status !== "current") {
    const refusal = Object.values(snapshot.permissions).find(
      (role) => role.error,
    );
    if (refusal) throw new Error(refusal.error);
  }
  return grant;
}

async function readIssueContractDecision(
  event,
  connection,
  current,
  {
    resolveIssue,
    pause,
    now,
    triageResult,
    sourceConfiguration,
    resolveBoundary,
    sourceConnectionFor,
    validatorLogin,
    persist,
  },
) {
  const tracker = connection.issueTracker;
  const issueNumber = event.issue;
  const legacyIssue = (issue) => ({
    ...issue,
    node_id: issue.nodeId,
    created_at: issue.createdAt,
    user: issue.author,
    html_url: issue.url,
  });
  const issue = legacyIssue(current);
  if (!tracker.capabilities.bodyEditTime)
    throw new Error(
      "Issue body edit time is unavailable; cannot validate readiness.",
    );
  const snapshot = {
    validatorLogin,
    repository: event.repository,
    event,
    issue,
    comments: (await tracker.comments(issueNumber)).map((comment) => ({
      ...comment,
      node_id: comment.nodeId,
      user: comment.author,
      created_at: comment.createdAt,
      updated_at: comment.updatedAt,
    })),
    parent: current.parent
      ? legacyIssue(await resolveIssue(current.parent))
      : null,
    blockedBy: current.blockedBy,
    bodyRevision: {
      id: current.nodeId ?? current.id,
      lastEditedAt: current.bodyEditTime,
    },
    issueEvents: null,
    permissions: {},
    triageResult,
  };
  const facts = await loadContractSources(
    connection,
    issueNumber,
    sourceConfiguration,
  );
  const legacy = facts.receipt?.issues?.find(
    (entry) => entry.issue === snapshot.issue.node_id,
  )?.legacy;
  const canInitializeRecord =
    facts.mode === "body" &&
    !facts.record &&
    !facts.receipt?.issues?.some((entry) => entry.issue === current.nodeId);
  const captureIntake =
    canInitializeRecord && !agentBriefHeading(issue.body ?? "");
  const initialRecord =
    canInitializeRecord &&
    (captureIntake ||
      directContractKinds.includes(identifyContractContent(issue.body)))
      ? {
          issue: current.nodeId,
          cutoff: facts.cutoff,
          migrated: false,
          retired: false,
          intake: null,
        }
      : null;
  // Preflight with the decision's source selection, including the record that
  // first-time intake and native contracts can initialize. Edit identities are
  // not read yet: a selection that needs them holds, and a held selection is
  // assessed as an Agent Brief, so the boundary is still resolved.
  const initialStructure = assessStructure({
    ...snapshot,
    contractSources: initialRecord
      ? { ...facts, record: initialRecord }
      : facts,
  });
  // Protected cutoff histories can retain Seams proof even when the first
  // structural probe cannot select their Agent Brief.
  if (
    initialStructure.usesWorkflowState &&
    (initialStructure.kind === "triaged Agent Brief" ||
      (initialStructure.kind === "triaged wontfix request" &&
        latestAgentBrief(snapshot.comments)) ||
      facts.record?.migrated ||
      facts.record?.retired ||
      legacy ||
      [
        findFeedback(snapshot.comments, snapshot.validatorLogin),
        facts.record?.notice,
        legacy?.notice,
      ].some((notice) => Boolean(feedbackState(notice?.body)?.seamsExemption)))
  ) {
    try {
      snapshot.seamsBoundary = await resolveBoundary(connection);
    } catch (error) {
      return {
        decision: issueDecision({
          exitCode: 1,
          message: error instanceof Error ? error.message : String(error),
        }),
      };
    }
  }
  const discussion = observationComments(
    snapshot.comments,
    snapshot.validatorLogin,
  );
  const sourceIds = [
    current.nodeId,
    ...discussion.map((comment) => comment.node_id),
  ];
  snapshot.sourceEdits = await sourceEditIdentities(connection, sourceIds);
  snapshot.bodyRevision.editId = snapshot.sourceEdits[current.nodeId].id;
  if (facts.mode === "body") {
    snapshot.contractSources = facts;
    if (captureIntake) {
      await captureContractIntake(
        connection,
        issueNumber,
        triageResult,
        facts,
        current,
        snapshot.sourceEdits,
        null,
        { persist },
      );
    } else if (initialRecord) {
      // A native contract may mention Agent Brief as context. Preserve its
      // native shape without certifying that text as original triage intake.
      await saveContractSourceRecord(
        connection,
        issueNumber,
        facts,
        initialRecord,
        persist,
      );
    }
    const selected = selectedSource(snapshot);
    if (!persist && selected.missingEvidence)
      throw new Error(selected.missingEvidence);
    await saveContractSourceRecord(
      connection,
      issueNumber,
      facts,
      selected.record,
      persist,
    );
  }
  if (initialStructure.usesWorkflowState) {
    // The edit history records intervening source changes even after restoration.
    snapshot.sourceHistory = await sourceContentHistories(
      connection,
      sourceIds,
    );
    const content = new Map([
      [current.nodeId, issue.body ?? ""],
      ...discussion.map((comment) => [comment.node_id, comment.body ?? ""]),
    ]);
    for (const id of sourceIds.filter(Boolean)) {
      const identity = snapshot.sourceEdits[id];
      const history = snapshot.sourceHistory[id].edits;
      if (
        identity.editedAt === null
          ? history.length !== 0
          : history[0]?.id !== identity.id ||
            history[0]?.deletedAt !== null ||
            history[0]?.diff !== content.get(id)
      )
        throw new Error(
          "Authenticated source history changed during the read or does not contain full resulting Markdown; re-read before validating readiness.",
        );
    }
  }
  const readTimeline = async () =>
    (await tracker.labelChanges(issueNumber)).map(timelineEvent);
  let needs = snapshotNeeds(snapshot);
  if (needs.timeline) {
    snapshot.issueEvents = await readTimeline();
    needs = snapshotNeeds(snapshot);
  }
  if (needs.contract) {
    for (
      let waited = 0;
      waited < triggerWaitBound && readinessTriggerUnrecorded(snapshot);
      waited += triggerWaitInterval
    ) {
      await pause(triggerWaitInterval);
      snapshot.issueEvents = await readTimeline();
    }
  }
  if (needs.contract || (needs.timeline && snapshot.seamsBoundary)) {
    for (const login of reviewerLogins(snapshot)) {
      try {
        snapshot.permissions[login] = {
          role: await connection.access.role(login),
        };
      } catch (error) {
        // Authority can be unavailable after the contract and timeline were
        // read. The decision can report a refused application.
        snapshot.permissions[login] =
          error instanceof PlatformError && error.reason === "notFound"
            ? { role: null }
            : { error: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  const structure = assessStructure(snapshot);
  if (structure.valid && structure.kind === "specification") {
    const repository = snapshot.repository;
    // An unreadable ticket's footprint is unknown, never empty.
    snapshot.tickets = [];
    for (const reference of current.subIssues ?? []) {
      const body = await resolveIssue(reference).then(
        (ticket) => ticket?.body ?? "",
        () => "",
      );
      snapshot.tickets.push({ ...reference, body });
    }
    if (readinessLabels(structure.labels).length)
      snapshot.supersession = await readSpecificationFates({
        specification: { repository, number: issueNumber },
        footprint: contractFootprint(issue.body, repository),
        sourceConnectionFor,
      });
  }
  // The evaluation's second makes each result's bytes differ from the last,
  // so every write updates the comment.
  snapshot.evaluatedAt = new Date(Math.floor(now() / 1000) * 1000)
    .toISOString()
    .replace(".000Z", "Z");
  return { decision: decideIssueContract(snapshot), facts, snapshot };
}

// Repository-facing cutoff input. Uses the same selector, revision and result
// reader as live validation; inventory inclusion never implies approval.
export async function contractCutoffInventory(connection) {
  const { resultAccount } = pinnedIssueContractAccounts(
    await pinnedFiles(connection, issueContractAccountFiles),
    { allowLegacyGithub: true },
  );
  const listed = await connection.issueTracker.issues({ state: "open" });
  const issues = [];
  for (const item of listed) {
    const issue = await connection.issueTracker.issue(item.number);
    if (issue.state !== "open")
      throw new Error("Open issue inventory changed while reading.");
    const comments = (await connection.issueTracker.comments(item.number)).map(
      (comment) => ({
        ...comment,
        node_id: comment.nodeId,
        updated_at: comment.updatedAt,
        user: comment.author,
      }),
    );
    const brief = latestAgentBrief(comments);
    const edits = await sourceEditIdentities(connection, [
      issue.nodeId,
      brief?.node_id,
    ]);
    const eligible =
      brief &&
      !directContractKinds.includes(identifyContractContent(issue.body));
    const original = intakeOriginal(issue.body ?? "");
    const intake =
      original === null
        ? null
        : {
            original,
            author: issue.author.login,
            writerRun: null,
            writerProof: null,
            sourceEdit: edits[issue.nodeId],
          };
    const contract = eligible
      ? contractRevision(
          { bodyRevision: null },
          {
            kind: "triaged Agent Brief",
            contract: { type: "comment", comment: brief, body: brief.body },
          },
        )
      : null;
    const feedback = findFeedback(comments, resultAccount.login);
    issues.push({
      number: issue.number,
      issue: issue.nodeId,
      bodyEdit: edits[issue.nodeId],
      intake,
      legacy: contract
        ? { ...contract, edit: edits[brief.node_id], notice: feedback ?? null }
        : null,
    });
  }
  issues.sort((a, b) => a.number - b.number);
  return { complete: true, issues, resultAccount };
}

function observationComments(comments, validatorLogin = actionsValidatorLogin) {
  return comments.filter(
    (comment) =>
      !(
        matchesResultAccount(
          (comment.user ?? comment.author)?.login,
          validatorLogin,
        ) && comment.body?.includes(feedbackMarker)
      ),
  );
}

// V2 freshness is a digest of platform facts, without parsing a contract. Every
// discussion edit/deletion participates, including report-like evidence.
function observationFacts(snapshot) {
  const issue = snapshot.issue;
  const node = issue.node_id ?? issue.nodeId;
  const comments = observationComments(
    snapshot.comments,
    snapshot.validatorLogin,
  )
    .map((comment) => ({
      id: String(comment.id),
      body: comment.body,
      author: (comment.user ?? comment.author)?.login,
      editedAt: comment.updated_at ?? comment.updatedAt ?? null,
      edit: snapshot.sourceEdits?.[comment.node_id ?? comment.nodeId] ?? null,
    }))
    .sort((a, b) =>
      BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0,
    );
  return {
    issue: node,
    body: issue.body,
    bodyEdit: snapshot.sourceEdits?.[node] ?? null,
    labels: issue.labels.map(labelName).sort(),
    comments,
    observedEventId: snapshot.issueEvents
      ? eventId(issueTimeline(snapshot).latestObservedTransition())
      : observedChangeId(snapshot.events ?? [], snapshot.validatorLogin),
  };
}

export function issueContractObservation(snapshot) {
  return digest(JSON.stringify(observationFacts(snapshot)));
}

function verdictObservation(snapshot) {
  const facts = observationFacts(snapshot);
  return {
    digest: digest(JSON.stringify(facts)),
    bodyEdit: facts.bodyEdit,
    commentEdits: facts.comments.map(({ id, edit }) => ({ id, edit })),
  };
}

export async function readIssueContractObservation(
  connection,
  issue,
  comments,
  events,
  validatorLogin = actionsValidatorLogin,
) {
  const observation = await readIssueContractVerdictObservation(
    connection,
    issue,
    comments,
    events,
    validatorLogin,
  );
  return observation.digest;
}

export async function readIssueContractVerdictObservation(
  connection,
  issue,
  comments,
  events,
  validatorLogin = actionsValidatorLogin,
  now = Date.now,
) {
  const sourceEdits = await sourceEditIdentities(
    connection,
    [
      issue.nodeId,
      ...observationComments(comments, validatorLogin).map(
        (comment) => comment.nodeId,
      ),
    ],
    now,
  );
  return verdictObservation({
    issue,
    comments,
    events,
    sourceEdits,
    validatorLogin,
  });
}

function validResultCore(state) {
  const nullableString = (value) => value === null || typeof value === "string";
  const hash = (value) => /^sha256:[a-f0-9]{64}$/.test(value ?? "");
  const source = state.source;
  const validSource =
    source === null ||
    Boolean(
      source &&
      nullableString(source.editedAt) &&
      (source.type === "comment"
        ? /^\d+$/.test(source.id ?? "")
        : source.type === "issue-body" &&
          (source.editId === undefined ||
            (typeof source.editId === "string" && source.editId))),
    );
  if (
    !["approved", "awaiting-review", "needs-attention", "no-contract"].includes(
      state.status,
    ) ||
    typeof state.kind !== "string" ||
    !(state.revision === null || hash(state.revision)) ||
    !validSource ||
    ![
      "label",
      "reviewer",
      "reviewEventId",
      "evaluatedAt",
      "observedEventId",
      "sourceInvalidation",
      "publishedAt",
      "rejectionReason",
      "rejectedCreationLabel",
    ].every((key) => Object.hasOwn(state, key) && nullableString(state[key])) ||
    !state.event ||
    !["kind", "actor", "label", "commentId"].every(
      (key) =>
        Object.hasOwn(state.event, key) && nullableString(state.event[key]),
    )
  )
    return false;
  if (
    state.status === "approved" &&
    (!hash(state.revision) ||
      !source ||
      !readyLabels.has(state.label) ||
      !state.reviewer ||
      !state.reviewEventId)
  )
    return false;
  return true;
}

function validBodyResult(state) {
  if (!validResultCore(state)) return false;
  const source = state.source;
  const nullableString = (value) => value === null || typeof value === "string";
  const hash = (value) => /^sha256:[a-f0-9]{64}$/.test(value ?? "");
  const selection = state.selection;
  const proof = state.factoryTriage;
  if (
    selection?.mode !== "body" ||
    !["eligible", "migrated", "held", "native"].includes(selection.state) ||
    !hash(state.observation) ||
    !nullableString(selection.reason)
  )
    return false;
  const cutoff = selection.cutoff;
  if (
    cutoff !== null &&
    (!/^[a-f0-9]{40}$/.test(cutoff?.id ?? "") ||
      !/^[a-f0-9]{40}$/.test(cutoff?.sha ?? "") ||
      !cutoff.release ||
      !Number.isFinite(Date.parse(cutoff.epoch)))
  )
    return false;
  if (selection.state !== "held" && !cutoff) return false;
  return (
    proof === null ||
    Boolean(
      proof &&
      proof.revision === state.revision &&
      same(proof.source, state.source) &&
      source?.type === "issue-body" &&
      source.editId &&
      typeof proof.run === "string" &&
      proof.run.trim() &&
      typeof proof.attestation?.id === "string" &&
      hash(proof.attestation.revision) &&
      typeof proof.attestation.edit?.id === "string" &&
      nullableString(proof.attestation.edit.editedAt) &&
      typeof proof.intake?.author === "string" &&
      nullableString(proof.intake.writerRun),
    )
  );
}

// A v4 result's review attestation: on a direct contract's revision-bearing
// result, naming the attestation comment, its exact bytes and edit identity.
// Without a refusal it names a run and this result's revision, unedited.
function validFactoryReview(state) {
  const review = state.factoryReview;
  const hash = (value) => /^sha256:[a-f0-9]{64}$/.test(value ?? "");
  const nullableString = (value) => value === null || typeof value === "string";
  const edit = review?.attestation?.edit;
  return Boolean(
    review &&
    typeof review === "object" &&
    ["approved", "awaiting-review"].includes(state.status) &&
    directContractKinds.includes(state.kind) &&
    hash(state.revision) &&
    state.source?.type === "issue-body" &&
    nullableString(review.run) &&
    (review.revision === null || hash(review.revision)) &&
    /^\d+$/.test(review.attestation?.id ?? "") &&
    hash(review.attestation.revision) &&
    (edit === null ||
      (typeof edit?.id === "string" &&
        edit.id &&
        nullableString(edit.editedAt))) &&
    nullableString(review.publishedAt) &&
    (review.refusal === null
      ? typeof review.run === "string" &&
        review.run.trim() === review.run &&
        review.run.length > 0 &&
        review.revision === state.revision &&
        edit?.editedAt === null
      : typeof review.refusal === "string" && review.refusal.length > 0),
  );
}
