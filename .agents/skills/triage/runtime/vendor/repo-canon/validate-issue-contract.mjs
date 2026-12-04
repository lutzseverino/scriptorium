#!/usr/bin/env node

import { setTimeout as wait } from "node:timers/promises";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, PlatformError } from "../postern/postern.mjs";
import { lexer } from "../marked/marked.esm.mjs";
import {
  configuredResultLogin,
  matchesResultAccount,
} from "../../.agents/skills/babysit/trusted-result-account.mjs";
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
  markedRun,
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

// Seam (deferred): trusted result-account resolution; consumers: 3 (readiness, cutoff, babysit wait and merge); extraction proposed for the owner.
// The repository owns the runner login. Readers share this resolution; the
// validator never uses it to identify its own results. Its trimming and login
// matching live in babysit's trusted-result-account.mjs, which the installed
// required-checks check carries as a resource without this validator.
export async function readTrustedResultAccount(connection) {
  let data;
  try {
    ({ data } = await connection.access.request({
      path: `/repos/${connection.repository.path}/actions/variables/REPO_CANON_RUNNER_ACCOUNT`,
    }));
  } catch (error) {
    // Postern's notFound also covers 410 and 451; only 404 means unset.
    if (error instanceof PlatformError && error.status === 404)
      return { login: actionsValidatorLogin, configured: false, error: null };
    return {
      login: actionsValidatorLogin,
      configured: false,
      error: `Could not read REPO_CANON_RUNNER_ACCOUNT; the caller's credential needs "Variables: read" on the repository. ${error.message}`,
    };
  }
  const login = configuredResultLogin(data?.value);
  if (!login)
    return {
      login: actionsValidatorLogin,
      configured: false,
      error: "REPO_CANON_RUNNER_ACCOUNT is set but names no account login.",
    };
  return { login, configured: true, error: null };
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

// Pinned once by release:prepare for the first stable release shipping Seams.
// The annotated tag and GitHub release are the immutable public identity.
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
      `Unresolved Seams release boundary ${tag ?? "(not prepared)"}: ${reason}`,
    );
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? ""))
    throw unresolved(
      "run release:prepare before publishing the shipping release.",
    );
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
const wayfinderChildLabels = new Set([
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
// no Wayfinder label, and its body's recognized contract
// headings identify a specification. Labels are names or GitHub label objects.
export function isSpecification({ labels, body }) {
  const names = (labels ?? []).map((label) =>
    typeof label === "string" ? label : label.name,
  );
  return (
    !names.some(
      (name) => name === "wayfinder:map" || wayfinderChildLabels.has(name),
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

const repositoryPattern = String.raw`[\w.-]+\/[\w.-]+`;

function referenceText({ repository, number }, from) {
  return repository.toLowerCase() === from.toLowerCase()
    ? `#${number}`
    : `${repository}#${number}`;
}

// The ADR and issue ids a `Supersedes:` value names in its prose. A value
// starting with `none` names none, whatever its explanation cites.
function supersededIds(value, repository) {
  const ids = { issues: [], adrs: [] };
  if (/^none\b/i.test(value)) return ids;
  const id = new RegExp(
    String.raw`https:\/\/github\.com\/(${repositoryPattern})\/issues\/(\d+)|(?<![\w/#])(?:(${repositoryPattern}))?#(\d+)|(?:(${repositoryPattern})\s+)?\bADR(s?)[ -]?(\d+)((?:(?:\s*,\s*|\s+and\s+|\s*,\s*and\s+)\d+\b)*)`,
    "gi",
  );
  for (const match of value.matchAll(id)) {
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
  return item
    .split(/\s+/)
    .map((word) =>
      word.replace(/^[`"'([<]+/, "").replace(/[`"')\]>,;:.!?]+$/, ""),
    )
    .some(
      (word) =>
        /^(?:\.{1,2}|~)?\/[\w.@-]+\//.test(word) ||
        (/^[\w.@-]+(?:\/[\w.@-]+)*\/?$/.test(word) &&
          ((word.includes("/") && word.endsWith("/")) ||
            fileExtensions.test(word))),
    );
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
  const own = issueRepository.toLowerCase() === adr.repository.toLowerCase();
  const padded = String(adr.number).padStart(4, "0");
  const linked = links.some((href) => {
    const target = href.toLowerCase();
    const inRepository =
      target.includes(`github.com/${adr.repository.toLowerCase()}/`) ||
      (own && !/^[a-z][a-z0-9+.-]*:/.test(target));
    return (
      inRepository &&
      new RegExp(String.raw`(?:^|\/)adr\/${padded}-`).test(target)
    );
  });
  if (linked) return true;
  const adrName = adr.repository.split("/")[1].toLowerCase();
  const others = knownRepositories
    .filter((path) => path.toLowerCase() !== adr.repository.toLowerCase())
    .flatMap((path) => [path.toLowerCase(), path.split("/")[1].toLowerCase()]);
  const citation = new RegExp(
    String.raw`(?:(\S+)\s+)?\bADR[ -]?0*${adr.number}(?!\d)`,
    "gi",
  );
  for (const line of lines)
    for (const [, before] of line.matchAll(citation)) {
      const qualifier = (before ?? "").replace(/[^\w./-]/g, "").toLowerCase();
      if (
        qualifier === adr.repository.toLowerCase() ||
        qualifier === adrName ||
        (own && !qualifier.includes("/") && !others.includes(qualifier))
      )
        return true;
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
    ? `Readiness waits for a fate on each open issue this specification supersedes; post one on ${unfated.map((reference) => referenceText(reference, repository)).join(", ")}.`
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
const readinessRemovedHeading = "## Issue contract readiness removed";
const readinessRemovedLead = "❌ **Readiness removed**";
// An open issue's workflow state is its one `state:` label, or the `wontfix`
// outcome that closes it. Only `state:ready` is readiness, bound to a review;
// the validator's own fallback is `state:triage`. The `triage` readiness
// command applies this label.
export const readyLabels = new Set(["state:ready"]);
const fallbackState = "state:triage";
const isWorkflowLabel = (label) =>
  label.startsWith("state:") || label === "wontfix";
// What closing an issue clears: its workflow state, owner gates and factory
// machine state. `wontfix`, `type:`, `priority:`, `model:` and unrelated
// labels stay.
const isClearedOnClose = (label) =>
  ["state:", "gate:", "factory:"].some((family) => label.startsWith(family));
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
const wayfinderMapFields = new Set([
  "destination",
  "notes",
  "decisions so far",
  "not yet specified",
  "out of scope",
]);
const wayfinderChildFields = new Set(["parent", "question"]);

// The decision reads one snapshot, which the adapter below fetches in full
// before deciding:
// - `repository`: the `owner/name` that `#123` references resolve against;
// - `event`: Postern neutral IssueEvent facts;
// - `issue`, `comments`: the re-fetched issue and its complete discussion,
//   which also holds the previous feedback comment;
// - `blockedBy`, `parent`: the port relationships and the resolved parent;
// - `bodyRevision`: the direct body's `{ id, lastEditedAt }` edit revision;
// - `issueEvents`: the complete authoritative issue-event timeline;
// - `repositoryLabels`: the complete live repository label names;
// - `permissions`: each looked-up login's repository `{ role }`, `null` when
//   GitHub reports none, with an `error` when the lookup failed;
// - `evaluatedAt`: the second the adapter decided in, which the result
//   records;
// - `triageResult`: the factory's triage result as `factoryTriageResult`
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
// Returns the labels to remove and add, the feedback comment write (`null` for
// none, a `null` `commentId` to create it), and the exit code with its message.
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
  if (decision.feedback) {
    const line = feedbackStateLine(decision.feedback.body);
    const state = JSON.parse(line.slice(feedbackStatePrefix.length, -4));
    if (state.baseFormat) state.baseFormat = bodyResultFormat;
    else state.format = bodyResultFormat;
    state.selection = selected.selection;
    state.observation = issueContractObservation({
      ...snapshot,
      issue: {
        ...snapshot.issue,
        labels: [
          ...new Set([
            ...snapshot.issue.labels
              .map(labelName)
              .filter((label) => !decision.removeLabels.includes(label)),
            ...decision.addLabels,
          ]),
        ],
      },
    });
    state.factoryTriage = association;
    decision.feedback.body = decision.feedback.body.replace(
      line,
      `${feedbackStatePrefix}${JSON.stringify(state)} -->`,
    );
    // A restored durable notice must recreate the platform comment.
    decision.feedback.commentId =
      findFeedback(snapshot.comments, snapshot.validatorLogin)?.id ?? null;
  }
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
  if (snapshot.issue.state === "closed") {
    const removeLabels = (snapshot.issue.labels ?? [])
      .map(labelName)
      .filter(isClearedOnClose);
    return issueDecision({
      exitCode: 0,
      message:
        removeLabels.length > 0
          ? `Skipped closed issue validation; removed ${removeLabels.join(", ")}.`
          : "Skipped closed issue; issue contract validation handles open issues only.",
      removeLabels,
    });
  }

  const { comments } = snapshot;
  let result = assessStructure(snapshot);
  const previousFeedback = findFeedback(comments, snapshot.validatorLogin);
  const recorded = feedbackState(previousFeedback?.body);
  const timeline = result.usesWorkflowState ? issueTimeline(snapshot) : null;
  let exemption = null;
  let retainedEvidence =
    recorded?.format === seamsResultFormat ? recorded.seamsExemption : null;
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
      recorded?.format === seamsResultFormat &&
      !same(recorded.seamsExemption.boundary, snapshot.seamsBoundary)
    )
      return issueDecision({
        exitCode: 1,
        message:
          "Unresolved Seams release boundary: public identity disagrees with the retained immutable boundary; no labels or feedback changed.",
      });
    retainedEvidence = historicalSeamsApproval(snapshot, recorded);
    if (result.contract && result.kind === "triaged Agent Brief") {
      const contract = contractRevision(snapshot, result);
      exemption =
        retainedEvidence?.revision === contract.revision &&
        same(retainedEvidence.source, contract.source)
          ? retainedEvidence
          : null;
      result = assessStructure(snapshot, !exemption);
    }
  }
  const stateWrites = (kept = null) =>
    timeline
      ? settledStates(result.labels, timeline, kept)
      : { removeLabels: readinessLabels(result.labels), addLabels: [] };
  // What every result written by this evaluation records about it.
  const evaluation = {
    // A held selector has no current contract. Retain historical proof without
    // claiming a selected revision, so a label-only repair does not erase it.
    seamsExemption: exemption ?? (!result.contract ? retainedEvidence : null),
    ...(exemption
      ? {
          revision: exemption.revision,
          source: exemption.source,
          publishedAt: recorded.publishedAt,
        }
      : {}),
    kind: result.kind,
    event: evaluatedEvent(snapshot.event),
    evaluatedAt: snapshot.evaluatedAt ?? null,
    observedEventId: eventId(timeline?.latestObservedTransition()),
    sourceInvalidation: recorded?.sourceInvalidation ?? null,
  };

  if (!result.valid) {
    return issueDecision({
      exitCode: 1,
      message: result.errors.join("\n"),
      ...stateWrites(),
      feedback: feedbackChange(
        snapshot,
        invalidFeedback(result.errors, evaluation),
      ),
    });
  }

  if (!result.contract) {
    // An issue without an implementation contract gets a result only once it
    // has had one, so intake forms and planning issues stay free of notices.
    const classification = classificationDiscrepancy(snapshot, result);
    return issueDecision({
      exitCode: 0,
      message: `Valid ${result.kind}.${classification ? ` Classification discrepancy: ${classification}` : ""}`,
      ...stateWrites(),
      feedback: previousFeedback
        ? feedbackChange(
            snapshot,
            noContractFeedback(
              evaluation,
              recorded?.status === "needs-attention",
            ),
          )
        : null,
    });
  }

  const contract = contractRevision(snapshot, result);
  const revision = contract.revision;
  const review = factoryReview(snapshot, result, contract);
  const readiness = assessReadiness({
    snapshot,
    result,
    timeline,
    previousFeedback,
    revision,
    openingEligible: contract.openingEligible,
    review,
  });
  const published = {
    ...evaluation,
    revision,
    source: contract.source,
    publishedAt: revisionPublishedAt(recorded, previousFeedback, revision),
    sourceInvalidation:
      readiness.sourceInvalidation ?? evaluation.sourceInvalidation,
    footprint: footprintTally(snapshot, result),
    factoryReview: publishedReview(review, recorded, previousFeedback),
  };
  if (!readiness.valid) {
    const writes = stateWrites();
    return issueDecision({
      exitCode: 1,
      message: readiness.error,
      ...writes,
      feedback: feedbackChange(
        snapshot,
        awaitingReviewFeedback(published, {
          reason: readiness.error,
          rejectedCreationLabel: readiness.rejectedCreationLabel,
          removedLabels: readinessLabels(writes.removeLabels),
        }),
      ),
    });
  }

  const supersedingStates = readiness.approved
    ? stateAppliedAfterReview(result.labels, readiness.reviewEventId, timeline)
    : [];
  if (supersedingStates.length > 0) {
    const superseding = supersedingStates
      .map((label) => `\`${label}\``)
      .join(" and ");
    const writes = stateWrites(supersedingStates);
    return issueDecision({
      exitCode: 0,
      message: `Valid ${result.kind}; ${superseding} superseded ${readiness.label}.`,
      ...writes,
      feedback: feedbackChange(
        snapshot,
        awaitingReviewFeedback(published, {
          reason:
            supersedingStates.length === 1
              ? `${superseding} was applied after the review and supersedes its readiness.`
              : `${superseding} were applied after the review and supersede its readiness.`,
          removedLabels: readinessLabels(writes.removeLabels),
        }),
      ),
    });
  }

  return issueDecision({
    exitCode: 0,
    message: `Valid ${result.kind}${readiness.approved ? ` with ${readiness.label} bound to ${revision}` : "; awaiting authorized review"}.`,
    ...stateWrites(readiness.approved ? [readiness.label] : null),
    feedback: feedbackChange(
      snapshot,
      readiness.approved
        ? approvedFeedback(published, {
            label: readiness.label,
            reviewer: readiness.reviewer,
            reviewEventId: readiness.reviewEventId,
            triageRun: readiness.triageRun,
            reviewAttested: readiness.reviewAttested,
          })
        : awaitingReviewFeedback(published, {
            reason: readiness.rejectionReason,
            rejectedCreationLabel: readiness.rejectedCreationLabel,
            removedLabels: readiness.removedLabels,
          }),
    ),
  });
}

// Eligibility is about the exact revision's historical approval, not today's
// readiness. A trusted v3 result carries that original evidence through label
// removals and re-reviews; the existing readiness engine still decides authority.
function historicalSeamsApproval(snapshot, recorded) {
  const boundary = snapshot.seamsBoundary;
  if (!recorded) return null;
  if (recorded.format === seamsResultFormat) {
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
function revisionPublishedAt(recorded, previousFeedback, revision) {
  if (
    !["approved", "awaiting-review"].includes(recorded?.status) ||
    recorded.revision !== revision
  )
    return null;
  return firstPublication(recorded, previousFeedback);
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
  const publishedAt = state ? firstPublication(state, comment) : null;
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
  const recorded = feedbackState(findFeedback(comments, validatorLogin)?.body);
  const barrier =
    recorded?.status === "awaiting-review" ? recorded.observedEventId : null;
  return !issueTimeline(snapshot).recordsApplication(trigger, sender, barrier);
}

function issueDecision({
  exitCode,
  message,
  removeLabels = [],
  addLabels = [],
  feedback = null,
}) {
  return { exitCode, message, removeLabels, addLabels, feedback };
}

// Validates the structure against the authoritative labels. The number of
// workflow states is not structure: the decision settles it. A `wontfix` that
// a later state replaces does not make the issue a `wontfix` outcome; without a
// timeline yet, as when the adapter first reads the issue, it does.
function assessStructure(snapshot, seamsRequired = false) {
  const { issue, comments } = snapshot;
  const relationships = resolveRelationships(snapshot);
  const timeline = Array.isArray(snapshot.issueEvents)
    ? issueTimeline(snapshot)
    : null;
  const states = (issue.labels ?? [])
    .map(labelName)
    .filter((label) => isWorkflowLabel(label) && !readyLabels.has(label));
  return validate({
    issue,
    seamsRequired,
    wontfixSettled:
      !timeline || timeline.latestApplied(states).includes("wontfix"),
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
    timeline: result.usesWorkflowState,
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
  wontfixSettled,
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

  if (labels.has("wayfinder:map")) {
    sections = parseSections(body, wayfinderMapFields);
    validateWayfinderMap(sections, labels, errors);
    return outcome("Wayfinder map", errors, labels, false);
  }

  const wayfinderChildren = [...labels].filter((label) =>
    wayfinderChildLabels.has(label),
  );
  if (wayfinderChildren.length > 0) {
    sections = parseSections(body, wayfinderChildFields);
    errors.push(...relationshipErrors);
    validateWayfinderChild(sections, labels, wayfinderChildren, parent, errors);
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
  if (
    labels.has("wontfix") &&
    wontfixSettled &&
    !(brief && readinessLabels(labels).length > 0)
  ) {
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
    "Use one supported issue contract: a public form, native specification or ticket, triaged Agent Brief, Wayfinder map, or labeled Wayfinder child.",
  );
  return outcome("issue contract", errors, labels, true);
}

// Triaged requests, direct specifications and tickets, and unrecognized issues
// that lose readiness carry one workflow state; Wayfinder issues never gain one.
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

function validateWayfinderMap(sections, labels, errors) {
  rejectPlanningReadiness(labels, errors);
  if ([...labels].some((label) => wayfinderChildLabels.has(label))) {
    errors.push("Keep `wayfinder:map` separate from Wayfinder child labels.");
  }
  requireSections(
    sections,
    ["Destination", "Notes", "Not yet specified", "Out of scope"],
    errors,
  );
  requireSection(sections, "Decisions so far", errors, { allowEmpty: true });
}

function validateWayfinderChild(
  sections,
  labels,
  childLabelList,
  parent,
  errors,
) {
  rejectPlanningReadiness(labels, errors);
  if (childLabelList.length !== 1 || labels.has("wayfinder:map")) {
    errors.push(
      "Apply exactly one Wayfinder child label and do not combine it with `wayfinder:map`.",
    );
  }
  requireSection(sections, "Question", errors);
  if (!parent) {
    errors.push(
      "Link the Wayfinder child to its parent map using the native parent relationship.",
    );
  } else if (
    !(parent.labels ?? []).some((label) => labelName(label) === "wayfinder:map")
  ) {
    errors.push(
      "Link the Wayfinder child to an issue labeled `wayfinder:map`.",
    );
  }
}

function rejectPlanningReadiness(labels, errors) {
  if ([...labels].some((label) => readyLabels.has(label))) {
    errors.push(
      "Remove readiness labels from Wayfinder planning issues; their eligibility uses open state, assignment, and blockers.",
    );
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
      "Start the Agent Brief with its lead line, the triage disclaimer `> *This was generated by AI during triage.*`, or that disclaimer then the lead line, as `.repo-standards/rules/github-repository-configuration.md#agent-brief` says.",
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

// The status markers of the comment rules' Status markers table, its one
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

function assessReadiness({
  snapshot,
  result,
  timeline,
  previousFeedback,
  revision,
  openingEligible,
  review,
}) {
  const { event: currentEvent, issue, permissions } = snapshot;
  const currentReadyLabels = [...result.labels].filter((label) =>
    readyLabels.has(label),
  );
  const latestEvent = timeline.latestReadinessTransition();
  const observedEvent = timeline.latestObservedTransition();
  const observedEventId =
    observedEvent?.id == null ? null : String(observedEvent.id);
  const recorded = feedbackState(previousFeedback?.body);
  const deletedBrief = supersedingDeletedBrief(currentEvent, result);
  const transition = selectedSourceTransition(
    snapshot,
    result,
    previousFeedback,
  );
  const sourceInvalidation =
    deletedBrief ?? transition ?? recorded?.sourceInvalidation ?? null;
  if (
    (deletedBrief || transition) &&
    recorded?.sourceInvalidation !== sourceInvalidation
  ) {
    return {
      valid: false,
      observedEventId,
      sourceInvalidation,
      error: deletedBrief
        ? "Deleting a newer Agent Brief invalidated the restored contract source. Review the published revision again."
        : "The selected contract source or its authenticated edit history changed. The ended approval cannot revive; review the published revision again.",
    };
  }
  // A human readiness trigger the timeline has not recorded yet is never
  // reviewed from the timeline, not even as a recorded approval.
  if (readinessTriggerUnrecorded(snapshot)) {
    return {
      valid: false,
      observedEventId,
      sourceInvalidation,
      error: missingLabelEventError,
    };
  }
  const creationEvent = creationLabelEvent(
    currentEvent,
    issue,
    result,
    currentReadyLabels[0],
    timeline,
    openingEligible,
  );
  const labelEvent =
    creationEvent ??
    (currentReadyLabels.length === 1 &&
    latestEvent?.event === "labeled" &&
    latestEvent.label?.name === currentReadyLabels[0]
      ? latestEvent
      : null);
  const approval = currentApproval(
    recorded,
    revision,
    currentReadyLabels[0],
    timeline,
  );
  const grant =
    approval ??
    readinessGrant(
      recorded,
      previousFeedback,
      revision,
      currentReadyLabels,
      labelEvent,
      timeline,
    );
  if (grant.candidate) {
    if (!grant.valid)
      return {
        valid: false,
        error: grant.error,
        observedEventId,
        sourceInvalidation,
      };
    if (
      result.kind === "triaged Agent Brief" &&
      result.contract.type === "issue-body" &&
      isFactoryTriageAuthor(grant.reviewer, snapshot.triageResult)
    ) {
      const association = bodyTriageAssociation(
        snapshot,
        contractRevision(snapshot, result),
      );
      if (!association || !same(recorded?.factoryTriage, association))
        return {
          valid: false,
          error:
            "Factory proof changed or has not been evaluated in this body's revision notice; publish matching proof, wait for its notice and request fresh acceptance.",
          observedEventId,
          sourceInvalidation,
        };
      const proofNotice =
        snapshot.contractSources?.record?.publication?.noticedAt;
      if (
        !proofNotice ||
        !noticePrecedes(
          { comment: previousFeedback, state: { publishedAt: proofNotice } },
          labelEvent?.created_at,
        )
      )
        return {
          valid: false,
          error:
            "Wait for the matching factory proof notice before requesting acceptance of this body.",
          observedEventId,
          sourceInvalidation,
        };
    }
    const authority = isFactoryTriageAuthor(
      grant.reviewer,
      snapshot.triageResult,
    )
      ? triageAuthority(snapshot, result, grant.reviewer)
      : reviewerAuthority(permissions, grant.reviewer);
    if (!authority.authorized) {
      const error = authority.error
        ? `Could not verify @${grant.reviewer}'s review authority: ${authority.error}`
        : (authority.refusal ??
          `@${grant.reviewer} is not authorized to grant readiness. Use a repository admin, maintainer, or collaborator with the triage role.`);
      return {
        valid: false,
        observedEventId,
        sourceInvalidation,
        error,
        rejectedCreationLabel:
          !authority.error && creationEvent ? grant.label : null,
      };
    }
    // The factory's readiness on a direct contract follows a notice that named
    // the same valid review attestation of this revision, published in an
    // earlier second. A recorded approval already passed that barrier.
    if (authority.reviewAttested) {
      const noticed = recorded?.factoryReview;
      if (
        recorded?.revision !== revision ||
        !noticed ||
        noticed.refusal !== null ||
        !same(noticed.attestation, review.attestation) ||
        (!approval &&
          !noticePrecedes(
            { comment: previousFeedback, state: noticed },
            labelEvent?.created_at,
          ))
      )
        return {
          valid: false,
          error:
            "Wait for the validator's notice naming the factory review attestation of this revision before applying readiness, then apply it again.",
          observedEventId,
          sourceInvalidation,
        };
    }
    // A new grant to a direct contract waits for a well-formed footprint and,
    // for a specification, for every superseded issue's fate.
    const supersession = snapshot.supersession;
    const refusal = approval
      ? null
      : (footprintRefusal(
          result.kind,
          result.contract.body,
          snapshot.repository,
        ) ??
        (result.kind !== "specification"
          ? null
          : supersessionRefusal(supersession, snapshot.repository)));
    if (refusal)
      return {
        valid: false,
        observedEventId,
        sourceInvalidation,
        error: refusal,
      };
    return {
      valid: true,
      approved: true,
      label: grant.label,
      reviewer: grant.reviewer,
      reviewEventId: grant.reviewEventId,
      triageRun: authority.run ?? null,
      reviewAttested: Boolean(authority.reviewAttested),
      observedEventId,
      sourceInvalidation,
    };
  }

  if (currentReadyLabels.length === 0) {
    const rejectionReason =
      recorded?.status === "awaiting-review" &&
      recorded.revision === revision &&
      recorded.rejectionReason &&
      timeline.rejectionUnchanged(
        recorded.observedEventId,
        recorded.rejectedCreationLabel,
      )
        ? recorded.rejectionReason
        : null;
    return {
      valid: true,
      approved: false,
      observedEventId,
      sourceInvalidation,
      rejectionReason,
      rejectedCreationLabel: rejectionReason
        ? recorded.rejectedCreationLabel
        : null,
      removedLabels: rejectionReason ? removedLabelsIn(previousFeedback) : [],
    };
  }

  return {
    valid: false,
    observedEventId,
    sourceInvalidation,
    error:
      "Readiness is not bound to an authorized review of the current contract revision. Remove the stale attempt and review the published revision again.",
  };
}

function readinessGrant(
  recorded,
  previousFeedback,
  revision,
  currentReadyLabels,
  labelEvent,
  timeline,
) {
  if (currentReadyLabels.length !== 1) return { candidate: false };
  const label = currentReadyLabels[0];
  if (!labelEvent || labelEvent.id == null || labelEvent.event !== "labeled") {
    return {
      candidate: true,
      valid: false,
      error: missingLabelEventError,
    };
  }
  const reviewer = labelEvent.actor?.login;
  if (!reviewer)
    return {
      candidate: true,
      valid: false,
      error: "The readiness event does not identify its actor.",
    };
  const reviewEventId = String(labelEvent.id);
  const openingReview = labelEvent.opening === true;
  const followsApprovedRevision =
    recorded?.status === "approved" &&
    recorded.revision === revision &&
    timeline.follows(reviewEventId, recorded.reviewEventId);
  const followsAwaitingRevision =
    recorded?.status === "awaiting-review" &&
    recorded.revision === revision &&
    noticePrecedes(
      { comment: previousFeedback, state: recorded },
      labelEvent.created_at,
    ) &&
    timeline.follows(reviewEventId, recorded.observedEventId);
  const followsRevisionNotice =
    followsApprovedRevision || followsAwaitingRevision;
  if (!openingReview && !followsRevisionNotice) {
    return {
      candidate: true,
      valid: false,
      error:
        "Wait for the validator to publish the exact contract revision before applying readiness, then review that revision and apply the label again.",
    };
  }
  return { candidate: true, valid: true, label, reviewer, reviewEventId };
}

function currentApproval(recorded, revision, label, timeline) {
  if (
    recorded?.status !== "approved" ||
    recorded.revision !== revision ||
    recorded.label !== label ||
    !recorded.reviewer ||
    !recorded.reviewEventId ||
    !timeline.isCurrentReview(recorded.reviewEventId, label)
  ) {
    return null;
  }
  return {
    candidate: true,
    valid: true,
    label: recorded.label,
    reviewer: recorded.reviewer,
    reviewEventId: recorded.reviewEventId,
  };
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

function supersedingDeletedBrief(currentEvent, result) {
  if (
    currentEvent.kind !== "commentDeleted" ||
    result.contract.type !== "comment" ||
    !agentBriefHeading(currentEvent.comment?.body ?? "")
  ) {
    return null;
  }
  const deleted = currentEvent.comment;
  return latestAgentBrief([result.contract.comment, deleted]) === deleted
    ? `deleted-comment:${deleted.nodeId ?? deleted.id}`
    : null;
}

// Readiness the factory's triage run applied. It counts when the
// current contract is the Agent Brief the factory's account posted as that
// run's triage result, which names the run on exactly one marked line, and the
// run did not write the issue. An issue the factory's account opened names the
// run that wrote it on one marked line too; without one, the writer is unknown.
// Refusals name `reviewer` as GitHub reports it, not the configured spelling.
function triageAuthority(snapshot, result, reviewer) {
  const { issue, triageResult } = snapshot;
  const { marker } = triageResult;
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
  const runs =
    brief &&
    isFactoryTriageAuthor((brief.user ?? brief.author)?.login, triageResult)
      ? markedRuns(brief.body, marker)
      : [];
  const run = runs.length === 1 ? runs[0] : null;
  if (!run)
    return {
      authorized: false,
      refusal: `@${reviewer}'s readiness is not backed by the factory's triage result for this revision.${attestationNote}`,
    };
  if (!isFactoryTriageAuthor(issue.user?.login, triageResult))
    return { authorized: true, run };
  const writers = markedRuns(issue.body, marker);
  if (writers.length !== 1 || !writers[0])
    return {
      authorized: false,
      refusal: `The factory opened this issue without naming the run that wrote it, so its triage run ${run} cannot accept the brief. A person must review it.`,
    };
  if (writers[0] === run)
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
// be unedited, carry one run marker naming the run it attests, name this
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
  const run = markedRun(comment.body, triageResult.marker);
  const writers = isFactoryTriageAuthor(issue.user?.login, triageResult)
    ? markedRuns(issue.body, triageResult.marker)
    : null;
  const refusal = !edit
    ? "Its edit history was not read, so it cannot be shown unedited."
    : edit.editedAt !== null
      ? "It was edited after posting; post a new attestation instead."
      : !run
        ? `It carries no single line marked \`${triageResult.marker}\` naming its run.`
        : (verifyReviewAttestation(comment.body, {
            repository: snapshot.repository,
            issue: String(issue.node_id ?? issue.nodeId),
            run,
            revision: contract.revision,
            source: contract.source,
          }) ??
          (writers && (writers.length !== 1 || !writers[0])
            ? `The factory opened this issue without naming the run that wrote it, so its triage run ${run} cannot accept it.`
            : writers?.[0] === run
              ? `The factory's triage run ${run} wrote this issue, so it cannot accept it.`
              : null));
  return {
    run: typeof payload?.run === "string" ? payload.run : null,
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

// The run each line of `markdown` marked with the factory's triage-result
// `marker` names, as `<!-- <marker> {"run":"<run>"} -->` on a line of its own,
// or `null` for a marked line that names no run.
function markedRuns(markdown, marker) {
  const prefix = `<!-- ${marker} `;
  return normalizeMarkdown(markdown ?? "")
    .split("\n")
    .filter((line) => line.startsWith(prefix) && line.endsWith(" -->"))
    .map((line) => {
      try {
        const { run } = JSON.parse(line.slice(prefix.length, -4)) ?? {};
        return typeof run === "string" && run.trim() ? run : null;
      } catch {
        return null;
      }
    });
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
function reviewerLogins({ event, comments, issueEvents, validatorLogin }) {
  const logins = new Set();
  for (const candidate of issueEvents) {
    if (isReadinessTransition(candidate) && candidate.actor?.login)
      logins.add(candidate.actor.login);
  }
  const recordedReviewer = feedbackState(
    findFeedback(comments, validatorLogin)?.body,
  )?.reviewer;
  if (recordedReviewer) logins.add(recordedReviewer);
  if (event.kind === "opened" && event.actor?.login)
    logins.add(event.actor.login);
  return [...logins];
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
  return { comment, state: feedbackState(comment?.body) };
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

// The label writes that leave the issue one workflow state: the `kept` states
// when the decision names them, otherwise the non-readiness state applied
// latest. States the timeline cannot order yet all stay. An issue left with
// none gets `state:triage`, whether or not it has carried a state before.
function settledStates(labels, timeline, kept = null) {
  const states = [...labels].filter(isWorkflowLabel);
  const staying =
    kept ??
    timeline.latestApplied(states.filter((label) => !readyLabels.has(label)));
  return {
    removeLabels: states.filter((label) => !staying.includes(label)),
    addLabels: staying.length > 0 ? [] : [fallbackState],
  };
}

// The non-readiness states applied after the review, which supersede it: the
// latest such state when there are several.
function stateAppliedAfterReview(labels, reviewEventId, timeline) {
  return timeline.latestApplied(
    [...labels].filter(
      (label) =>
        isWorkflowLabel(label) &&
        !readyLabels.has(label) &&
        !timeline.isValidatorFallback(label) &&
        timeline.appliedAfter(label, reviewEventId),
    ),
  );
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

// The one owner of every "did A happen after B" question about issue events,
// including which transition is latest and what the creation snapshot holds.
// It follows the one ordering rule: the timeline's order decides when GitHub
// has recorded both events. A carried label whose application it has not
// recorded follows every recorded event only when its latest recorded change
// is a removal or nothing. A label the issue was opened with is the exception.
// A non-readiness workflow state's recorded changes include those recorded
// under a former name that is no longer a live label, before the first change
// recorded under its current name. Timestamps are used only for what has no timeline position (the feedback
// comment and Agent Brief comments) and to recognize labels applied at creation.
// The creation snapshot (this issue's own `opened:` review ID and the labels it
// was opened with) is at position zero and the Nth event at position N. Agent
// Brief comments are ordered among themselves by comment ID, in
// `latestAgentBrief`.
function issueTimeline({
  event,
  issue,
  issueEvents,
  repositoryLabels,
  validatorLogin = actionsValidatorLogin,
}) {
  if (!Array.isArray(issueEvents))
    throw new Error("The snapshot does not include the issue-event timeline.");
  const openingId = openingReviewId(issue);
  const liveLabels = new Set(repositoryLabels);
  // Keep event objects and positions intact, including readiness transitions.
  // Only non-readiness workflow history can belong to an in-place rename.
  const historyLabels = issueEvents.map((candidate, index) => {
    const name = candidate.label?.name;
    const canonical = canonicalLabelName(name);
    if (
      !Array.isArray(repositoryLabels) ||
      !["labeled", "unlabeled"].includes(candidate.event) ||
      name === canonical ||
      !isWorkflowLabel(canonical) ||
      readyLabels.has(canonical) ||
      liveLabels.has(name)
    )
      return name;
    const firstCurrent = issueEvents.findIndex(
      (entry) =>
        ["labeled", "unlabeled"].includes(entry.event) &&
        entry.label?.name === canonical,
    );
    return firstCurrent < 0 || index < firstCurrent ? canonical : name;
  });

  function position(eventId) {
    if (eventId == null) return null;
    if (String(eventId) === openingId) return 0;
    const index = issueEvents.findIndex(
      ({ id }) => String(id) === String(eventId),
    );
    return index < 0 ? null : index + 1;
  }

  function lastApplication(label) {
    const index = issueEvents.findLastIndex(
      (candidate, index) =>
        candidate.event === "labeled" && historyLabels[index] === label,
    );
    return index < 0
      ? null
      : {
          event: issueEvents[index],
          position: index + 1,
          at: issueEvents[index].created_at,
        };
  }

  // Whether a label change carries the issue's creation timestamp, so the
  // label was applied with the issue at its creation.
  function atCreation(time) {
    return Boolean(time) && time === issue.created_at;
  }

  // Whether the run's sender is the issue's opener.
  function sentByOpener() {
    return (
      Boolean(issue.user?.login) && event.actor?.login === issue.user.login
    );
  }

  // Whether a label event is the opener's application of a readiness label
  // in the issue's creation second.
  function isCreationLabel(candidate) {
    return (
      candidate?.event === "labeled" &&
      readyLabels.has(candidate.label?.name) &&
      Boolean(issue.user?.login) &&
      candidate.actor?.login === issue.user.login &&
      atCreation(candidate.created_at)
    );
  }

  // The events after a barrier. No barrier precedes every event, and a
  // barrier the timeline cannot place has none after it: `null`.
  function eventsAfter(barrierEventId) {
    const barrier = barrierEventId == null ? 0 : position(barrierEventId);
    return barrier === null ? null : issueEvents.slice(barrier);
  }

  // Where a carried label was applied, for ordering it against a review: its
  // timeline position, with one applied at the issue's creation at zero.
  function applicationPosition(label) {
    const position = timelinePosition(label);
    return position !== Infinity && atCreation(lastApplication(label)?.at)
      ? 0
      : position;
  }

  // Where a carried label's application stands in the timeline: its position,
  // zero for an unrecorded label the issue was opened with, and after every
  // recorded event for any other label whose latest recorded change is a
  // removal or nothing.
  function timelinePosition(label) {
    if (!latestChangeIsApplication(label))
      return openedWith(label) ? 0 : Infinity;
    return lastApplication(label).position;
  }

  function openedWith(label) {
    return (
      event.kind === "opened" &&
      (event.openingLabels ?? []).some(
        (candidate) => labelName(candidate) === label,
      )
    );
  }

  function latestReadinessTransition() {
    return issueEvents.findLast(isReadinessTransition) ?? null;
  }

  function latestObservedTransition() {
    return (
      issueEvents.findLast((candidate) =>
        isObservedTransition(candidate, validatorLogin),
      ) ?? null
    );
  }

  // Whether the label's latest recorded change is its application.
  function latestChangeIsApplication(label) {
    const latestChange = issueEvents.findLast(
      (candidate, index) =>
        ["labeled", "unlabeled"].includes(candidate.event) &&
        historyLabels[index] === label,
    );
    return latestChange?.event === "labeled";
  }

  return {
    latestReadinessTransition,
    latestObservedTransition,

    // Removing readiness is part of the validator's rejection cleanup, not
    // another review attempt. Every other readiness transition replaces it.
    // The creation review recorded which opener's label it rejected, so that
    // label's creation event, first after no barrier, does not replace it.
    rejectionUnchanged(observedEventId, rejectedCreationLabel) {
      const observed = eventsAfter(observedEventId);
      if (observed === null) return false;
      const transitions = observed.filter(isReadinessTransition);
      const first = transitions[0];
      if (
        observedEventId == null &&
        isCreationLabel(first) &&
        first.label?.name === rejectedCreationLabel
      ) {
        transitions.shift();
      }
      return transitions.every((candidate) =>
        isValidatorRemoval(candidate, validatorLogin),
      );
    },

    // Whether a review event follows an earlier barrier in the timeline. No
    // barrier precedes every review. This issue's own opening is the only
    // `opened:` barrier, and an event the timeline has not recorded follows
    // no barrier.
    follows(laterEventId, earlierEventId) {
      if (earlierEventId == null) return true;
      const earlier = position(earlierEventId);
      const later = position(laterEventId);
      return earlier !== null && later !== null && later > earlier;
    },

    // Whether a recorded review is still the latest readiness transition, or
    // the creation snapshot when the timeline has none.
    isCurrentReview(reviewEventId, label) {
      const latest = latestReadinessTransition();
      if (latest)
        return (
          latest.event === "labeled" &&
          latest.label?.name === label &&
          String(latest.id) === reviewEventId
        );
      return reviewEventId === openingId;
    },

    // The review supplied by the creation snapshot: a readiness transition
    // that is both the first and the latest and applied the same label by the
    // opener. With an opening payload that carries the label, the timeline may
    // not have recorded that transition yet. Without one, the transition must
    // be recorded in the issue's creation second.
    creationReview(label, opener, { openingPayload }) {
      const latest = latestReadinessTransition();
      const first = issueEvents.find(isReadinessTransition) ?? null;
      if (!latest && !openingPayload) return null;
      if (latest && String(first?.id) !== String(latest.id)) return null;
      if (
        latest &&
        (latest.event !== "labeled" ||
          latest.label?.name !== label ||
          latest.actor?.login !== opener?.login)
      ) {
        return null;
      }
      if (!openingPayload && latest.created_at !== issue.created_at)
        return null;
      return {
        id: latest?.id ?? openingId,
        event: "labeled",
        label: { name: label },
        actor: opener,
        opening: true,
      };
    },

    // The validator's fallback only fills a missing state; it never
    // supersedes readiness. A removal followed by an unrecorded application
    // cannot establish the actor, so it still follows the ordering rule.
    isValidatorFallback(label) {
      return (
        label === fallbackState &&
        latestChangeIsApplication(label) &&
        matchesResultAccount(
          lastApplication(label)?.event.actor?.login,
          validatorLogin,
        )
      );
    },

    // Whether the label's application follows the review, whatever its
    // timestamp.
    appliedAfter(label, reviewEventId) {
      const reviewPosition = position(reviewEventId);
      return (
        reviewPosition !== null && applicationPosition(label) > reviewPosition
      );
    },

    // Whether the label's latest application, by anyone, is the sender's,
    // follows the barrier, and is the label's latest recorded change.
    recordsApplication(label, login, barrierEventId) {
      const application = lastApplication(label)?.event;
      return (
        application?.actor?.login === login &&
        Boolean(eventsAfter(barrierEventId)?.includes(application)) &&
        latestChangeIsApplication(label)
      );
    },

    sentByOpener,

    // The label applied latest, or every label tied for latest when the
    // timeline has recorded none of their applications.
    latestApplied(labels) {
      let latest = [];
      let latestPosition = -1;
      for (const label of labels) {
        const position = timelinePosition(label);
        if (position > latestPosition) {
          latest = [label];
          latestPosition = position;
        } else if (position === latestPosition) latest.push(label);
      }
      return latest;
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

function selectedSourceTransition(snapshot, result, previousFeedback) {
  const recorded = feedbackState(previousFeedback?.body);
  if (
    !recorded?.revision ||
    !snapshot.sourceEdits ||
    snapshot.contractSources?.mode === "body"
  )
    return null;
  const current = selectedSourceEvidence(snapshot, result);
  const previous = attestationPayload(
    previousFeedback.body,
    sourceEvidenceMarker,
  );
  const token = (reason) =>
    `source-change:${digest(JSON.stringify({ source: current?.source, edit: current?.edit, reason })).slice(7)}`;
  if (
    previous &&
    (!current ||
      !same(previous.source, current.source) ||
      !same(previous.edit, current.edit))
  )
    return token("authenticated selected-source edit");
  // Existing v1 grants keep their hash. On first observation authenticate that
  // the selected source has not been edited since the recorded evaluation;
  // equal-second edits cannot prove ordering and require fresh review.
  const since =
    previous?.at ??
    recorded.evaluatedAt ??
    previousFeedback.updated_at ??
    previousFeedback.updatedAt;
  if (!current) return token("missing authenticated selected-source edit");
  if (
    !previous &&
    current.edit.editedAt !== null &&
    since &&
    Date.parse(current.edit.editedAt) >= Date.parse(since)
  )
    return token("edit at or after previous evaluation");
  // A direct body is the prepared source throughout an unchanged body edit.
  // Discussion edits cannot displace it. Protected cutoff selection remains
  // solely owned by its receipt/ledger and is never reinterpreted here.
  if (directContractKinds.includes(result.kind) || !since) return null;
  const bodyId = String(snapshot.bodyRevision.id);
  const newerComments = observationComments(
    snapshot.comments,
    snapshot.validatorLogin,
  ).filter(
    (comment) =>
      result.contract.type !== "comment" ||
      BigInt(comment.id) > BigInt(result.contract.comment.id),
  );
  const commentId = (comment) =>
    String(comment.node_id ?? comment.nodeId ?? comment.id);
  const after = (edit) => Date.parse(edit.editedAt) >= Date.parse(since);
  // Bind new redactions to their edit identity before considering other
  // transitions whose reason may already be recorded for this selected source.
  for (const id of [bodyId, ...newerComments.map(commentId)]) {
    const redacted = snapshot.sourceHistory?.[id]?.edits.find(
      (edit) => edit.deletedAt && after(edit),
    );
    if (redacted) return token(`redacted edit ${redacted.id} of source ${id}`);
  }
  const bodyHistory = snapshot.sourceHistory?.[bodyId];
  if (!bodyHistory) return token("missing authenticated body history");
  const readableAfter = (edit) => !edit.deletedAt && after(edit);
  if (
    bodyHistory.edits.some(
      (edit) =>
        readableAfter(edit) &&
        directContractKinds.includes(identifyContractContent(edit.diff)),
    )
  )
    return token("intermediate direct body selected");
  for (const comment of newerComments) {
    const id = commentId(comment);
    const history = snapshot.sourceHistory?.[id];
    if (!history)
      return token(`missing authenticated newer-comment history ${id}`);
    const createdAt = comment.created_at ?? comment.createdAt;
    if (
      !previous?.comments?.includes(id) &&
      history.edits.length &&
      (createdAt
        ? Date.parse(createdAt) >= Date.parse(since)
        : history.edits.some(after))
    )
      // GitHub exposes resulting edit bodies but not the text at creation.
      // A previously unseen edited comment could have begun as a Brief.
      return token(`unobserved initial content of newer comment ${id}`);
    if (
      history.edits.some(
        (edit) => readableAfter(edit) && agentBriefHeading(edit.diff),
      )
    )
      return token(`intermediate newer Brief ${id}`);
  }
  return null;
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

// The published state line. Every result carries every field, in this order,
// with `null` where the evaluation has no value.
function resultLine({
  status,
  kind,
  revision = null,
  source = null,
  label = null,
  reviewer = null,
  reviewEventId = null,
  event,
  evaluatedAt,
  observedEventId,
  sourceInvalidation,
  publishedAt = null,
  rejectionReason = null,
  rejectedCreationLabel = null,
  seamsExemption = null,
  factoryReview = null,
}) {
  // A Seams exemption belongs to an Agent Brief and a review attestation to a
  // direct contract, so a result never carries both.
  const state = JSON.stringify({
    format: seamsExemption
      ? seamsResultFormat
      : factoryReview
        ? reviewResultFormat
        : resultFormat,
    ...(seamsExemption
      ? { baseFormat: resultFormat, seamsExemption }
      : factoryReview
        ? { baseFormat: resultFormat, factoryReview }
        : {}),
    status,
    kind,
    revision,
    source,
    label,
    reviewer,
    reviewEventId,
    event,
    evaluatedAt,
    observedEventId,
    sourceInvalidation,
    publishedAt,
    rejectionReason,
    rejectedCreationLabel: rejectionReason ? rejectedCreationLabel : null,
  });
  return `${feedbackMarker}\n${feedbackStatePrefix}${state} -->`;
}

// The comment rules' Limits: a lead line holds at most 100 characters.
// Seam (deferred): the comment rules' lead-line limit; consumers: 1; wrap at 2.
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
  return `${resultLine({ ...evaluation, status: "needs-attention" })}\n${feedbackNotice(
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

// The readiness labels the validator's previous readiness-removed notice
// names, so a run that keeps its reason publishes the same notice. Earlier
// notices name the removal by their heading, current ones by their lead line.
function removedLabelsIn(feedback) {
  const body = feedback?.body ?? "";
  if (
    !body.includes(`\n${readinessRemovedHeading}\n`) &&
    !body.includes(`\n${readinessRemovedLead} · `)
  )
    return [];
  const line = /^The validator removed (.+) from the /m.exec(body)?.[1] ?? "";
  return [...line.matchAll(/`([^`]+)`/g)]
    .map(([, label]) => label)
    .filter((label) => readyLabels.has(label));
}

// A rejection or supersession that removed readiness leads with that removal
// and names the removed labels: the decision's own writes, or on later runs
// that keep the reason, the labels its previous notice named.
function awaitingReviewFeedback(
  published,
  { reason = null, rejectedCreationLabel = null, removedLabels = [] } = {},
) {
  const state = resultLine({
    ...published,
    status: "awaiting-review",
    rejectionReason: reason,
    rejectedCreationLabel,
  });
  const review =
    "A repository admin, maintainer, or explicitly authorized triage-role collaborator must review this exact revision, then apply `state:ready`. For an Agent Brief, wait for this revision notice before applying the label. Structural validation never grants readiness.";
  const revision = revisionFact(published.revision);
  if (reason && removedLabels.length > 0) {
    const labels = removedLabels.map((label) => `\`${label}\``).join(" and ");
    const lead = readinessRemovedLead;
    return `${state}\n${feedbackNotice({
      lead,
      facts: [revision, shortReason(reason, `${lead} · ${revision}`)],
      summary: `${removedLabels.map((label) => `<code>${label}</code>`).join(" and ")} removed; a fresh authorized review restores readiness`,
      details: [
        `Readiness was removed: ${reason}`,
        `The validator removed ${labels} from the ${published.kind} at revision \`${published.revision}\`, which has the required structure.`,
        `A fresh authorized review is required to restore readiness. ${review}`,
        published.footprint,
      ],
    })}`;
  }
  const structure = `The ${published.kind} has the required structure at revision \`${published.revision}\`.`;
  if (reason) {
    const lead = "❌ **Readiness refused**";
    return `${state}\n${feedbackNotice({
      lead,
      facts: [revision, shortReason(reason, `${lead} · ${revision}`)],
      summary:
        "Readiness refused; this revision needs a fresh authorized review",
      details: [
        `The last readiness attempt was rejected: ${reason}`,
        structure,
        `A fresh authorized review is required. ${review}`,
        published.footprint,
      ],
    })}`;
  }
  return `${state}\n${feedbackNotice({
    lead: "👤 **Awaiting review**",
    facts: [revision, "an authorized reviewer applies `state:ready`"],
    summary: "Structure complete; readiness needs an authorized review",
    details: [
      structure,
      `A fresh authorized review is required. ${review}`,
      published.footprint,
    ],
  })}`;
}

function approvedFeedback(
  published,
  { label, reviewer, reviewEventId, triageRun, reviewAttested },
) {
  const review = triageRun
    ? `was accepted by the factory's triage run ${triageRun}, whose ${reviewAttested ? "review attestation" : "result"} @${reviewer} posted,`
    : `was reviewed by @${reviewer}, whose repository role authorizes triage,`;
  return `${resultLine({ ...published, status: "approved", label, reviewer, reviewEventId })}\n${feedbackNotice(
    {
      lead: "✅ **Readiness recorded**",
      facts: [revisionFact(published.revision), `bound to \`${label}\``],
      summary: `${triageRun ? "The factory's triage run" : `@${reviewer}`} reviewed this revision; editing it removes readiness`,
      details: [
        `The ${published.kind} at revision \`${published.revision}\` ${review} and is bound to \`${label}\`. Editing or replacing the contract or removing readiness invalidates this association.`,
        published.footprint,
      ],
    },
  )}`;
}

function noContractFeedback(evaluation, corrected) {
  const notice = corrected
    ? feedbackNotice({
        lead: "✅ **Structure corrected**",
        summary: "No implementation contract; readiness needs a fresh review",
        details: [
          `The ${evaluation.kind} now has the required structure. A fresh authorized review is still required before restoring readiness.`,
        ],
      })
    : feedbackNotice({
        lead: "⏭️ **Contract not required**",
        summary: "No implementation contract, so no readiness",
        details: [
          `The ${evaluation.kind} has the required structure and carries no implementation contract, so it carries no readiness.`,
        ],
      });
  return `${resultLine({ ...evaluation, status: "no-contract" })}\n${notice}`;
}

// While a human readiness trigger is unrecorded, the adapter re-reads the
// issue events every two seconds, waiting thirty seconds at most in total, then
// decides from the last read. The wait is `node:timers/promises`'s
// `setTimeout`, which the adapter tests replace so they use no real time.
// They replace `now`, the clock that dates each evaluation, likewise.
const triggerWaitInterval = 2000;
const triggerWaitBound = 30000;

// Seam (deferred): Scriptorium configuration reads; consumers: 6; extraction proposed in https://github.com/lutzseverino/repo-canon/issues/967.
// The factory's triage result as the repository's factory configuration names
// it under `triageResult`: the `marker` of the line naming the run and the
// `author` account that posts the result. `null` when the repository has no
// factory configuration or names no triage result, so only people grant
// readiness.
/** @param {string | URL} [path] */
export function factoryTriageResult(
  path = new URL("../../.scriptorium/config.json", import.meta.url),
) {
  let source;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const { triageResult } = JSON.parse(source) ?? {};
  if (triageResult === undefined) return null;
  const { marker, author } = triageResult ?? {};
  if (
    ![marker, author].every(
      (value) => typeof value === "string" && value && value.trim() === value,
    )
  )
    throw new Error(
      `The factory configuration's triageResult needs a non-empty trimmed marker and author.`,
    );
  return { marker, author };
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

export async function runIssueContractValidation(
  event,
  connection,
  resolveIssue,
  pause = wait,
  now = Date.now,
  triageResult = factoryTriageResult(),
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
  const legacyIssue = (issue) => ({
    ...issue,
    node_id: issue.nodeId,
    created_at: issue.createdAt,
    user: issue.author,
    html_url: issue.url,
  });
  const issue = legacyIssue(current);
  if (issue.state === "closed") {
    const decision = decideIssueContract({ issue });
    for (const label of decision.removeLabels)
      await tracker.removeLabel(issueNumber, label);
    console.log(decision.message);
    return;
  }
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
    repositoryLabels: null,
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
      ].some(
        (notice) => feedbackState(notice?.body)?.format === seamsResultFormat,
      ))
  ) {
    try {
      snapshot.seamsBoundary = await resolveBoundary(connection);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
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
  if (facts.mode === "body") {
    snapshot.contractSources = facts;
    snapshot.sourceEdits = await sourceEditIdentities(connection, sourceIds);
    snapshot.bodyRevision.editId = snapshot.sourceEdits[current.nodeId].id;
    if (captureIntake)
      await captureContractIntake(
        connection,
        issueNumber,
        triageResult,
        facts,
        current,
        snapshot.sourceEdits,
      );
    else if (initialRecord)
      // A native contract may mention Agent Brief as context. Preserve its
      // native shape without certifying that text as original triage intake.
      await saveContractSourceRecord(
        connection,
        issueNumber,
        facts,
        initialRecord,
      );
    const selected = selectedSource(snapshot);
    await saveContractSourceRecord(
      connection,
      issueNumber,
      facts,
      selected.record,
    );
  } else if (initialStructure.usesWorkflowState) {
    // Prepared approval requires authenticated source proof before the
    // validator can publish a new result or change workflow labels.
    snapshot.sourceEdits = await sourceEditIdentities(connection, sourceIds);
    snapshot.bodyRevision.editId = snapshot.sourceEdits[current.nodeId].id;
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
    snapshot.repositoryLabels = (await tracker.labels()).map(
      ({ name }) => name,
    );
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
        // read. Let the decision reject readiness and apply its cleanup.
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
  const decision = decideIssueContract(snapshot);
  if (facts.mode === "body" && decision.sourceRecord)
    await saveContractSourceRecord(
      connection,
      issueNumber,
      facts,
      decision.sourceRecord,
    );
  for (const label of decision.removeLabels)
    await tracker.removeLabel(issueNumber, label);
  if (decision.addLabels.length)
    await tracker.addLabels(issueNumber, decision.addLabels);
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
  if (facts.mode === "body" && decision.feedback && facts.record) {
    const notice = {
      id: writtenFeedback?.id ?? decision.feedback.commentId,
      body: decision.feedback.body,
      user: { login: validatorLogin },
      updated_at: writtenFeedback?.updatedAt ?? snapshot.evaluatedAt,
    };
    const record = {
      ...facts.record,
      notice,
    };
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

// Repository-facing cutoff input. Uses the same selector, revision and result
// reader as live validation; inventory inclusion never implies approval.
export async function contractCutoffInventory(connection) {
  const resultAccount = await readTrustedResultAccount(connection);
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
export function issueContractObservation(snapshot) {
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
  return digest(
    JSON.stringify({
      issue: node,
      body: issue.body,
      bodyEdit: snapshot.sourceEdits?.[node] ?? null,
      labels: issue.labels.map(labelName).sort(),
      comments,
      observedEventId: snapshot.issueEvents
        ? eventId(issueTimeline(snapshot).latestObservedTransition())
        : observedChangeId(snapshot.events ?? [], snapshot.validatorLogin),
    }),
  );
}

export async function readIssueContractObservation(
  connection,
  issue,
  comments,
  events,
  validatorLogin = actionsValidatorLogin,
) {
  const sourceEdits = await sourceEditIdentities(connection, [
    issue.nodeId,
    ...observationComments(comments, validatorLogin).map(
      (comment) => comment.nodeId,
    ),
  ]);
  return issueContractObservation({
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
