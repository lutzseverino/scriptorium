import { createHash, randomUUID } from "node:crypto";
import { holdingReview, readReview } from "./review-outcome.mjs";
import { ownerGates } from "./owner-gates.mjs";
import {
  reviewIsLater,
  verifyOwnerApproval,
  verifyOwnerStates,
} from "./land-owner.mjs";
import { attemptJobs } from "./required-checks.mjs";
import { pages, requestData } from "./platform.mjs";
import { runtimeModule } from "./runtime-module.mjs";
import { credentialRefused, LandingStop } from "./land-deadline.mjs";

const { marked } =
  /** @type {typeof import("../../../vendor/marked/marked.esm.js")} */ (
    await import(runtimeModule("vendor/marked/marked.esm.js"))
  );

const { interpretMarkdown, markdownTokenSpans } =
  /** @type {typeof import("../../../operations/lib/rendered-markdown.mjs")} */ (
    await import(runtimeModule("operations/lib/rendered-markdown.mjs"))
  );

import {
  evaluatePullRequestMetadata,
  metadataEditAnnotation,
  metadataEditDigest,
} from "./runtime/.github/scripts/validate-pr-metadata.mjs";

export function validateDeliveryBody(pull) {
  const { errors } = evaluatePullRequestMetadata(pull);
  if (errors.length)
    throw new LandingStop(
      "failed",
      `Edited PR metadata failed: ${errors.join(" ")}`,
      pull.url,
    );
}

// Use Markdown to locate the real headings, then work on the original lines.
function deliverySection(body) {
  const normalized = body.replace(/\r\n?/g, "\n");
  const original = body.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g);
  let spans;
  try {
    spans = markdownTokenSpans(normalized);
  } catch {
    throw new LandingStop(
      "owner",
      "The PR's Markdown could not be located without changing its bytes.",
    );
  }
  const lineOf = (offset) => normalized.slice(0, offset).split("\n").length - 1;
  let section = "";
  let seen = false;
  let inDelivery = false;
  const items = [];
  for (const { token, index } of spans) {
    if (token.type === "heading") {
      if (token.depth <= 2) section = token.depth === 2 ? token.text : "";
      if (token.depth <= 3) inDelivery = false;
      if (
        token.depth === 3 &&
        token.text === "Delivery" &&
        section === "Evidence"
      ) {
        if (seen)
          throw new LandingStop(
            "owner",
            "The PR has multiple Delivery subsections.",
          );
        seen = inDelivery = true;
      }
    } else if (inDelivery && token.type === "list" && !token.ordered) {
      let offset = index;
      for (const item of token.items) {
        const start = normalized.indexOf(item.raw, offset);
        if (start < offset || start >= index + token.raw.length)
          throw new LandingStop(
            "owner",
            "A Delivery field's source could not be verified.",
          );
        offset = start + item.raw.length;
        const line = lineOf(start);
        const last = lineOf(start + item.raw.trimEnd().length);
        items.push({ line, last, source: item.raw, markdown: item.text });
      }
    }
  }
  if (!seen)
    throw new LandingStop(
      "owner",
      "Add a Delivery subsection under Evidence before landing.",
    );
  return { original, items };
}

const field = (name) => new RegExp(`^(?:- \\*\\*${name}:\\*\\*)[ \\t]+`);
const lineEnd = /(?:\r\n|\r|\n)$/;
const editMarker = / <!-- repo-canon:delivery-edit (.*?) -->$/;
const boundMarker = /^[0-9a-f-]{36}:([0-9a-f]{64})$/;

const revisionDigest = ({ id, count }) =>
  createHash("sha256").update(JSON.stringify([id, count])).digest("hex");

// GitHub can materialize the creation snapshot when the first body edit lands.
export function precedingRevision(edit) {
  if (edit.includesCreatedEdit && edit.count === 2) return { id: null, count: 0 };
  return { id: edit.previous?.id ?? null, count: edit.count - 1 };
}

function deliveryFields(items) {
  return Object.fromEntries(
    ["Head", "Required checks", "Validation", "Findings"].map((name) => {
      const matches = items.filter(({ source }) => field(name).test(source));
      if (matches.length !== 1)
        throw new LandingStop(
          "owner",
          `Delivery needs exactly one ${name} field.`,
        );
      return [name, matches[0]];
    }),
  );
}

export function currentDeliveryEdit(pull, revision, edit) {
  const fields = deliveryFields(deliverySection(pull.body).items);
  const checks = fields["Required checks"].source.trimEnd();
  const marker = editMarker.exec(checks);
  // A marker on stale Delivery claims nothing; the rewrite replaces it.
  if (
    !marker ||
    !checks.slice(0, marker.index).endsWith(` · declaration ${revision}`) ||
    fields.Head.source.replace(field("Head"), "").trim() !== pull.headCommit
  )
    return false;
  const binding = boundMarker.exec(marker[1])?.[1];
  if (!edit.id || binding !== revisionDigest(precedingRevision(edit)))
    throw new LandingStop(
      "owner",
      "The Delivery marker does not identify the current PR body revision. Inspect the edit history before retrying.",
      pull.url,
    );
  return true;
}
const code = (value) => {
  const ticks = "`".repeat(
    Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length)) + 1,
  );
  return `${ticks}${value.includes("`") ? ` ${value} ` : value}${ticks}`;
};
const markdown = (value) => value.replace(/[\\[\]<>*_]/g, "\\$&");
const checksPage = (pull) => `${pull.url}/checks`;

export function deliveryBody(
  pull,
  configuration,
  validation,
  command,
  updates,
  priorRevision,
) {
  const { original, items } = deliverySection(pull.body);
  const fields = deliveryFields(items);
  const required = fields["Required checks"];
  const recorded = marked.Lexer.lexInline(required.markdown);
  const requiredCommands = recorded.filter((token, index) => {
    if (token.type !== "codespan") return false;
    const previous = recorded[index - 1];
    const isDeclaration =
      previous?.type === "text" &&
      /(?:^| · )[ \t]*declaration[ \t]+$/.test(previous.raw) &&
      /^[0-9a-f]{40}$/i.test(token.text);
    return !isDeclaration;
  });
  if (
    fields.Head.line !== fields.Head.last ||
    required.line !== required.last ||
    requiredCommands.length !== 1 ||
    !requiredCommands[0].text.trim()
  )
    throw new LandingStop(
      "owner",
      "Record the repository's required check command in the Delivery field before landing.",
    );
  const checkLines = configuration.requiredChecks.map((name) => {
    const found = validation.checks.filter((check) => check.name === name);
    return found
      .map((check) => {
        const target = /^https:\/\/[^\s<>]+$/.test(check.link ?? "")
          ? check.link
          : checksPage(pull);
        return `[${markdown(name)}](<${target}>) ${check.state === "pass" ? "passed" : check.state}`;
      })
      .join(", ");
  });
  const put = (name, value) => {
    const index = fields[name].line;
    const line = original[index];
    original[index] =
      `${field(name).exec(line)[0]}${value}${lineEnd.exec(line)?.[0] ?? ""}`;
  };
  put("Head", pull.headCommit);
  const marker = editMarker.exec(required.source.trimEnd())?.[0] ?? "";
  const requiredChecks = `${checkLines.join(", ")} · ${configuration.location} · ${requiredCommands[0].raw} · declaration ${configuration.revision}`;
  put("Required checks", requiredChecks + marker);
  if (updates.length) {
    const lastValidationLine = fields.Validation.last;
    const ending = lineEnd.exec(original[lastValidationLine])?.[0];
    const separator =
      ending ?? lineEnd.exec(original[fields.Validation.line])?.[0] ?? "\n";
    const localCommand = code(command.replace(/\s*[\r\n]+\s*/g, " "));
    const sentences = updates.map(
      (head) =>
        `  Patch identity verified for this branch update and local validation (${localCommand}) passed on ${head}.`,
    );
    const append =
      (ending ? "" : separator) + sentences.join(separator) + (ending ?? "");
    original.splice(lastValidationLine + 1, 0, append);
  }
  // The nonce gives the workflow unique bytes. Binding it to the preceding
  // revision prevents the same bytes from authorizing a restored edit on retry.
  if (original.join("") !== pull.body)
    put(
      "Required checks",
      `${requiredChecks} <!-- repo-canon:delivery-edit ${randomUUID()}:${revisionDigest(priorRevision)} -->`,
    );
  return original.join("");
}

export async function prRevision(connection, pull) {
  const [owner, name] = connection.repository.path.split("/");
  const response = await requestData(connection, {
    method: "POST",
    path: "/graphql",
    body: {
      query: `query BabysitDeliveryRevision($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) { pullRequest(number: $number) {
          headRefOid title body isDraft createdAt includesCreatedEdit lastEditedAt editor { __typename login }
          userContentEdits(first: 2) { totalCount nodes { id editedAt deletedAt } }
        } }
      }`,
      variables: { owner, name, number: pull.number },
    },
  });
  const one = response?.data?.repository?.pullRequest;
  const edits = one?.userContentEdits;
  const [edit, previous] = Array.isArray(edits?.nodes) ? edits.nodes : [];
  const creationIsPrevious = one?.includesCreatedEdit && edits?.totalCount === 2;
  if (one?.headRefOid && one.headRefOid !== pull.headCommit)
    throw new LandingStop(
      "review-needed",
      "PR head changed. Review the live head.",
    );
  if (
    response?.errors?.length ||
    one?.headRefOid !== pull.headCommit ||
    one.body !== pull.body ||
    one.title !== pull.title ||
    !Number.isSafeInteger(edits?.totalCount) ||
    edits.totalCount < 0 ||
    !Array.isArray(edits.nodes) ||
    typeof one.isDraft !== "boolean" ||
    typeof one.includesCreatedEdit !== "boolean" ||
    (one.lastEditedAt === null
      ? edits.nodes.length !== 0 ||
        edits.totalCount !== 0 ||
        one.includesCreatedEdit
      : edits.totalCount < 1 ||
        (one.includesCreatedEdit && edits.totalCount < 2) ||
        edits.nodes.length !== Math.min(edits.totalCount, 2) ||
        !Number.isFinite(Date.parse(one.lastEditedAt)) ||
        typeof edit?.id !== "string" ||
        !edit.id ||
        edit.deletedAt !== null ||
        edit.editedAt !== one.lastEditedAt ||
        (edits.totalCount >= 2 &&
          (typeof previous?.id !== "string" ||
            !previous.id ||
            previous.id === edit.id ||
            previous.deletedAt !== null ||
            !Number.isFinite(Date.parse(previous.editedAt)) ||
            Date.parse(previous.editedAt) > Date.parse(edit.editedAt) ||
            (creationIsPrevious &&
              Date.parse(previous.editedAt) !== Date.parse(one.createdAt)))))
  )
    throw new LandingStop(
      "owner",
      "The PR body or its exact edit identity could not be confirmed.",
    );
  if (one.isDraft)
    throw new LandingStop(
      "review-needed",
      "The PR is a draft. The reviewer must authorize delivery.",
    );
  const editor = one.editor?.login;
  return {
    id: edit?.id ?? null,
    editedAt: one.lastEditedAt,
    includesCreatedEdit: one.includesCreatedEdit,
    count: edits.totalCount,
    previous,
    editor:
      editor && one.editor.__typename === "Bot" && !editor.endsWith("[bot]")
        ? `${editor}[bot]`
        : editor,
  };
}

// The run title identifies the event type. The annotation covers the full body,
// including the unique marker already checked against the live edit history.
export async function metadataEvidence(
  connection,
  validation,
  { previousRuns, attestedRunId },
  edit,
  pull,
) {
  const editedAt = Date.parse(edit.editedAt);
  if (!edit.id || !edit.editor) return { state: "unavailable" };
  const metadataWorkflow = ".github/workflows/pr-metadata.yml";
  // Required-check selection can prefer another run of the same workflow.
  // Edit proof belongs to the matching run and that run's current attempt.
  const candidates = validation.runs.filter(
    (run) =>
      !previousRuns?.has(run.id) &&
      run.event === "pull_request_target" &&
      run.path?.split("@")[0] === metadataWorkflow &&
      run.head_sha === pull.headCommit &&
      run.actor?.login?.toLowerCase() === edit.editor?.toLowerCase() &&
      Date.parse(run.created_at) >= editedAt &&
      Number.isFinite(
        Date.parse(
          /^Repo Canon PR body edit (.+)$/.exec(run.display_title ?? "")?.[1],
        ),
      ) &&
      (!run.pull_requests?.length ||
        run.pull_requests.some(
          (reference) => reference.number === pull.number,
        )),
  );
  const digest = metadataEditDigest({
    number: pull.number,
    head: pull.headCommit,
    title: pull.title,
    body: pull.body,
  });
  for (const run of candidates) {
    if (run.status !== "completed" || run.conclusion !== "success") continue;
    const jobs = attemptJobs(await validation.readAttemptJobs(run), run);
    const check = validation.rollup.find(
      (item) =>
        item.__typename === "CheckRun" &&
        item.name === "PR metadata" &&
        item.status === "COMPLETED" &&
        item.conclusion === "SUCCESS" &&
        item.detailsUrl?.startsWith(`${run.html_url}/job/`) &&
        jobs.get(Number(item.detailsUrl.split("/").at(-1))) === item.name,
    );
    if (!check) continue;
    const job = check.detailsUrl.split("/").at(-1);
    const annotations = (
      await pages(
        connection,
        `/repos/${connection.repository.path}/check-runs/${job}/annotations?per_page=100`,
      )
    )
      .flat()
      .filter(({ title }) => title === metadataEditAnnotation);
    if (
      annotations.length === 1 &&
      annotations[0].annotation_level === "notice" &&
      annotations[0].message === digest
    )
      return {
        state: "verified",
        runId: run.id,
        attempt: run.run_attempt,
        link: check.detailsUrl,
      };
  }
  // An earlier edit's run can first appear after the Delivery write. On
  // initial delivery, authenticated history can rule that out for the first
  // edit, provided the run explicitly names this PR. Otherwise only a
  // matching digest can identify the run whose completion ends the wait.
  const settled =
    attestedRunId === undefined
      ? previousRuns &&
        precedingRevision(edit).count === 0 &&
        candidates.every(({ status }) => status === "completed") &&
        candidates.find((run) =>
          run.pull_requests?.some(({ number }) => number === pull.number),
        )
      : candidates.find(
          ({ id, status }) => id === attestedRunId && status === "completed",
        );
  return settled
    ? { state: "unavailable", link: settled.html_url }
    : { state: "pending" };
}

const standing = (review) =>
  review.submittedAt &&
  review.author?.login &&
  !["PENDING", "DISMISSED"].includes(review.state);
const relatedIssues = (pull) => {
  const sections = interpretMarkdown(pull.body, {
    additionalNonRenderedElements: ["blockquote", "pre", "code"],
  }).sections(["related issue"], {
    hierarchy: "matching",
    nameSource: "rendered",
    stripTrailingColon: true,
  });
  const issueUrl =
    /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)\b/gi;
  const issueRef = /(?<![\w/.-])(?:([\w.-]+\/[\w.-]+))?#([1-9]\d*)\b/g;
  return (sections.get("related issue") ?? []).flatMap(({ content }) =>
    content.elements.flatMap((element) => {
      const link = [...(element.target ?? "").matchAll(issueUrl)].find(
        ({ index }) => index === 0,
      );
      const text = element.text ?? "";
      const matches = link
        ? [link]
        : [
            ...text.matchAll(issueUrl),
            ...text.replace(issueUrl, " ").matchAll(issueRef),
          ];
      return matches.map(([, repository, number]) => ({
        repository: repository ?? pull.repository,
        number: Number(number),
      }));
    }),
  );
};

export async function reviewEvidence(
  connection,
  pull,
  original,
  carried,
  ownerApproval,
  replacements = [],
) {
  const { issues, gates } = await ownerGates(
    connection,
    pull.number,
    relatedIssues(pull),
  ).catch((error) => {
    if (credentialRefused(error)) throw error;
    throw new LandingStop(
      "owner",
      `Could not establish linked issue and owner gate evidence: ${error.message}`,
      pull.url,
    );
  });
  if (gates.length)
    throw new LandingStop(
      "held",
      `Live gate: ${gates.join(", ")}. Resume after clearance.`,
    );
  verifyOwnerStates(issues);
  const allReviews = await connection.pullRequests.reviews(pull.number);
  await verifyOwnerApproval(connection, pull, allReviews, ownerApproval);
  const reviews = allReviews.filter(standing);
  const source = reviews.find((review) => String(review.id) === original.id);
  if (
    !source ||
    source.commit !== original.head ||
    !holdingReview(source.body, original.head) ||
    source.state === "CHANGES_REQUESTED"
  )
    throw new LandingStop(
      "review-needed",
      "The supplied review does not hold on the reviewed head.",
      original.url,
    );
  // Unchanged-patch replacements carry findings on any head of this attempt.
  const eligible = new Set([original.head, ...replacements, pull.headCommit]);
  const laterFindings = reviews.some(
    (review) =>
      eligible.has(review.commit) &&
      reviewIsLater(review, source) &&
      (review.state === "CHANGES_REQUESTED" ||
        (review.body.trim() &&
          (review.state !== "APPROVED" || readReview(review.body) !== null) &&
          !holdingReview(review.body, review.commit))),
  );
  if (laterFindings)
    throw new LandingStop(
      "review-needed",
      "A later review needs disposition before delivery.",
      pull.url,
    );
  if (
    carried &&
    !reviews.some(
      (review) =>
        String(review.id) === carried &&
        review.commit === pull.headCommit &&
        holdingReview(review.body, pull.headCommit),
    )
  )
    throw new LandingStop(
      "review-needed",
      "The carried review no longer holds on the replacement head.",
      pull.url,
    );

  const threads = await connection.pullRequests.reviewThreads(pull.number);
  if (threads.some((thread) => !thread.resolved))
    throw new LandingStop(
      "review-needed",
      "Resolve open pull request review threads before delivery.",
      pull.url,
    );

  return { source };
}

export async function carryReview(
  connection,
  pull,
  original,
  integrated,
  previous,
) {
  const round =
    /\bround ([1-9]\d*)\s*·\s*head /.exec(original.source.body)?.[1] ?? "1";
  // A fresh internal record names the replacement; the original review
  // (including any fixed or filed findings) remains available by permalink.
  const body = [
    `✅ **Round ${round} holds: no findings.** Merging.`,
    "",
    "**Standards** ✅ Pass · **Spec** ✅ Pass",
    "",
    `Completed [holding review](${original.url}) carried after branch-update verified a non-overlapping advance and unchanged full patch.`,
    "",
    `Reviewed base/head: \`${original.base}\` / \`${original.head}\`. Previous integrated base/head: \`${previous.base}\` / \`${previous.head}\`. Replacement base/head: \`${integrated.base}\` / \`${integrated.head}\`.`,
    "",
    `<sub>Generated by AI · round ${round} · head ${integrated.head}</sub>`,
  ].join("\n");
  if (
    !holdingReview(body, integrated.head) ||
    !readReview(original.source.body)?.holds
  )
    throw new Error("Could not construct a completed carried review.");
  const response = await requestData(connection, {
    method: "POST",
    path: `/repos/${connection.repository.path}/pulls/${pull.number}/reviews`,
    body: { commit_id: integrated.head, event: "COMMENT", body },
  });
  if (
    !/^\d+$/.test(String(response?.id)) ||
    response.commit_id !== integrated.head ||
    response.state !== "COMMENTED" ||
    response.body !== body
  )
    throw new LandingStop(
      "owner",
      "The carried-review write could not be confirmed. Verify the review on GitHub.",
    );
  return String(response.id);
}
