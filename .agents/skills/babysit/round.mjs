#!/usr/bin/env node

// Own-review facts govern review writes and readiness. The shared attempt
// allowance is read independently of the acting account. The report also
// gives implementation rounds across accounts and added-line growth, measured
// from each head's merge-base with the current PR base commit; run it in the
// target checkout with those immutable commits fetched first.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { stopCard } from "./stop-card.mjs";
import { connectionFor, executedAsScript, requestData } from "./platform.mjs";
import { readReview, reviewTemplate } from "./review-outcome.mjs";
import { ownerGates } from "./owner-gates.mjs";

const usage =
  "Usage: round.mjs <number> [--issue <number>]... [--post <file> | --reassess <file> | --ready | --continue | --stop <reason>] [--repo <owner/name>]";
const positive = /^[1-9]\d*$/;
const fullHead = /^[0-9a-f]{40}$/;
const attemptLimit = 2;

// The account this command runs as, the identity whose holding review it
// trusts. GraphQL's viewer serves App installation tokens too; it names a Bot
// without the `[bot]` suffix that REST review authors carry.
const viewerQuery = "query ReviewRoundViewer { viewer { __typename login } }";

const readyMutation = `mutation ReviewRoundReady($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } }
}`;

function options(argv) {
  const [number, ...flags] = argv;
  if (!positive.test(number ?? "")) throw new Error(usage);
  const parsed = { number: Number(number), issues: [], action: null };
  for (let index = 0; index < flags.length; index++) {
    const flag = flags[index];
    const value = flags[index + 1];
    if (flag === "--issue" && positive.test(value ?? "")) {
      parsed.issues.push(Number(value));
      index++;
    } else if (
      ["--post", "--reassess", "--stop"].includes(flag) &&
      value?.trim() &&
      !parsed.action
    ) {
      parsed.action = flag.slice(2);
      parsed.argument = value;
      index++;
    } else if (["--ready", "--continue"].includes(flag) && !parsed.action) {
      parsed.action = flag.slice(2);
    } else if (flag === "--repo" && value) {
      parsed.repository = value;
      index++;
    } else throw new Error(usage);
  }
  return parsed;
}

// A complete review names its own head, the commit it was posted on; count it
// against that head.
function completedAssessments(reviews) {
  return reviews.flatMap((review) => {
    const assessment = readReview(review.body);
    return assessment?.complete &&
      fullHead.test(assessment.head) &&
      review.commit === assessment.head
      ? [{ review, head: assessment.head, holds: assessment.holds }]
      : [];
  });
}

async function viewerLogin(connection) {
  const response = await requestData(connection, {
    method: "POST",
    path: "/graphql",
    body: { query: viewerQuery },
  });
  const viewer = response?.data?.viewer;
  if (
    response?.errors?.length ||
    !["User", "Bot"].includes(viewer?.__typename) ||
    !viewer.login?.trim()
  )
    throw new Error("Could not read the account this command runs as.");
  return viewer.__typename === "Bot" && !viewer.login.endsWith("[bot]")
    ? `${viewer.login}[bot]`
    : viewer.login;
}

const gitRead = (...args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

// Read immutable objects from the target checkout; never substitute working-tree
// stats or GitHub's file-limited comparison. Missing history stops the reader.
function additions(git, base, head) {
  const ancestor = git("merge-base", base, head).trim();
  if (!fullHead.test(ancestor)) throw new Error("Unreadable PR merge-base.");
  const entries = git(
    "diff",
    "--numstat",
    "-z",
    "--find-renames",
    ancestor,
    head,
    "--",
  ).split("\0");
  if (entries.at(-1) !== "")
    throw new Error("Unreadable PR added-line statistics.");
  let total = 0;
  for (let index = 0; index < entries.length - 1; index++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(entries[index]);
    if (!match) throw new Error("Unreadable PR added-line statistics.");
    // With -z a rename has an empty path followed by two NUL-delimited paths.
    if (match[3] === "") {
      if (!entries[index + 1] || !entries[index + 2])
        throw new Error("Unreadable PR rename statistics.");
      index += 2;
    }
    total += match[1] === "-" ? 0 : Number(match[1]);
  }
  return total;
}

function simplifyFacts(pull, assessments, git) {
  const base = pull.base?.sha;
  if (!fullHead.test(base ?? "")) throw new Error("Unreadable PR base.");
  const head = pull.head.sha;
  const first = assessments[0]?.head ?? head;
  const latestByHead = new Map(assessments.map((entry) => [entry.head, entry]));
  // Initial implementation plus completed non-holding heads followed by another
  // implementation. Reassessment and reviewer-only holding heads add no attempt.
  const implementRounds =
    1 +
    [...latestByHead.values()].filter(
      (entry) => !entry.holds && entry.head !== head,
    ).length;
  const firstAdded = additions(git, base, first);
  const currentAdded = first === head ? firstAdded : additions(git, base, head);
  const growth =
    firstAdded === 0
      ? currentAdded === 0
        ? "0%"
        : "unbounded"
      : `${((currentAdded - firstAdded) * 100) / firstAdded}%`;
  return {
    implementRounds,
    first,
    firstAdded,
    currentAdded,
    growth,
    simplify: implementRounds >= 3 || currentAdded * 100 > firstAdded * 130,
  };
}

async function readPull(connection, number, action) {
  const repository = connection.repository.path;
  const pull = await requestData(connection, {
    method: "GET",
    path: `/repos/${repository}/pulls/${number}`,
  });
  if (!fullHead.test(pull?.head?.sha ?? ""))
    throw new Error(`Pull request #${number} has no readable head.`);
  const readsHistory = action === "continue" || action === "stop";
  if (
    pull.state !== "open" &&
    !(readsHistory && pull.state === "closed" && pull.merged === false)
  )
    throw new Error(`Pull request #${number} is not open.`);
  return pull;
}

async function readAssessments(connection, number) {
  try {
    const reviews = await connection.pullRequests.reviews(number);
    return completedAssessments(
      reviews.filter(({ state }) => state !== "PENDING"),
    );
  } catch (error) {
    throw new Error(
      `Could not read the reviews of PR #${number}. ${error.message}`,
      {
        cause: error,
      },
    );
  }
}

function attemptFacts(assessments) {
  // GitHub returns reviews in submission order. A later complete assessment
  // replaces the result for that head while retaining its place in the series.
  const latestByHead = new Map(
    assessments.map(({ head, holds }) => [head, holds]),
  );
  const attemptHeads = [...latestByHead]
    .filter(([, holds]) => !holds)
    .map(([head]) => head);
  return { attemptHeads, firstReviewed: assessments[0]?.head };
}

async function round(
  connection,
  { number, issues: extra },
  pull,
  submitted,
  git,
) {
  const head = pull.head.sha;
  const { issues, gates } = await ownerGates(connection, number, extra);
  const viewer = (await viewerLogin(connection)).toLowerCase();
  const standing = submitted.filter(
    ({ review }) => review.state !== "DISMISSED",
  );
  const assessments = standing.filter(
    ({ review }) => review.author?.login?.toLowerCase() === viewer,
  );
  const heads = new Set(assessments.map((entry) => entry.head));
  const latest = assessments.at(-1);
  return {
    round: heads.size + (heads.has(head) ? 0 : 1),
    reviewed: heads.has(head),
    held: latest?.head === head && latest.holds,
    latest,
    previous: standing.findLast((entry) => entry.head !== head)?.head,
    issues,
    gates,
    ...simplifyFacts(pull, standing, git),
  };
}

const reportAttempts = ({ attemptHeads }) => [
  `attempts ${attemptHeads.length}/${attemptLimit}`,
  `attempt-heads ${attemptHeads.join(" ") || "none"}`,
];

function afterReview(holds) {
  if (holds) return "Run --ready, then deliver. Recheck gates before merge.";
  return [
    "Keep the draft. Run --continue before hand-back.",
    "At exit 4 publish the stop card. For a repeated criterion use --stop with the criterion and route the question to state:grill.",
    "With allowance left, use --stop for a contract question (state:grill) or a later large finding (nonconvergence).",
    "Hand back a first large finding once with the review link. End this run for fresh implementation and independent delivery.",
  ].join("\n");
}

function nextSteps(facts) {
  if (facts.held) return afterReview(true);
  const steps = [];
  if (facts.reviewed) {
    steps.push(afterReview(false));
    if (facts.latest?.head !== facts.head) return steps.join("\n");
    steps.push(
      "Only if a grill settled the contract without code changes, recheck both conclusions against the accepted revision and decision. Link the decision in the Spec note.",
    );
  }
  if (facts.round > 1 || facts.attemptHeads.length) {
    steps.push(
      "Limit the check to prior Open findings, regressions since the last reviewed head and acceptance on real host or adopter inputs.",
      "Compare criteria with Open rows in the preceding head's latest complete review across accounts. A repeat needs a contract decision. File other observations as follow-up issues.",
    );
    if (facts.previous) steps.push(`git diff ${facts.previous} ${facts.head}`);
  }
  if (facts.simplify) {
    steps.push(
      "Before holding, simplify the whole change once. Record additions against this base, tests and required checks before and after. Preserve behavior and coverage.",
      "Remove unnecessary code, justify removed tests, push actual changes and verify the resulting diff, or explain why nothing could go. Keep original findings and evidence.",
    );
  }
  steps.push(
    `Write round ${facts.round} of ${facts.head} to a file and run --${facts.reviewed ? "reassess" : "post"} <file>.`,
    "Give each finding a row that starts with its criterion or `Criterion: none.`, or leave the table out. An axis fails exactly when it has an Open row. Replace every placeholder:",
    "",
    ...reviewTemplate(facts.head),
  );
  return steps.join("\n");
}

const report = (facts) =>
  [
    `head ${facts.head}`,
    `base ${facts.pull.base.sha}`,
    `round ${facts.round}`,
    ...reportAttempts(facts),
    `reviewed ${facts.reviewed ? "yes" : "no"}`,
    `held ${facts.held ? "yes" : "no"}`,
    `draft ${facts.pull.draft ? "yes" : "no"}`,
    `implement-rounds ${facts.implementRounds}`,
    `first-reviewed-head ${facts.first}`,
    `first-added-lines ${facts.firstAdded}`,
    `added-lines ${facts.currentAdded}`,
    `growth ${facts.growth}`,
    `simplify ${facts.simplify ? "yes" : "no"}`,
    `issues ${facts.issues.map(({ number }) => `#${number}`).join(" ") || "none"}`,
    `gates ${facts.gates.join(", ") || "none"}`,
    "",
    nextSteps(facts),
  ].join("\n") + "\n";

export const main = async (
  argv = process.argv.slice(2),
  connection,
  git = gitRead,
) => {
  let parsed;
  let pull;
  let attempts;
  try {
    parsed = options(argv);
    const { number, action } = parsed;
    connection ??= connectionFor(parsed.repository);
    pull = await readPull(connection, number, action);
    const { sha: head } = pull.head;
    const submitted = await readAssessments(connection, number);
    attempts = attemptFacts(submitted);
    if (action === "stop") {
      process.stdout.write(
        stopCard(number, pull, attempts, attemptLimit, parsed.argument),
      );
      return 0;
    }
    if (action === "continue") {
      if (attempts.attemptHeads.length >= attemptLimit) {
        const reason =
          "The pull request exhausted its two implementation attempts.";
        process.stderr.write(
          stopCard(number, pull, attempts, attemptLimit, reason),
        );
        return 4;
      }
      process.stdout.write(
        [`head ${head}`, ...reportAttempts(attempts), ""].join("\n"),
      );
      return 0;
    }
    const facts = {
      pull,
      head,
      ...attempts,
      ...(await round(connection, parsed, pull, submitted, git)),
    };
    if (action === null) {
      process.stdout.write(report(facts));
      return 0;
    }
    if (action === "ready") {
      if (!facts.held) {
        process.stderr.write(
          `round.mjs: the review of ${facts.head} has not held for this account; a round holds only once this account's review, posted with --post, leaves no open finding.\n`,
        );
        return 2;
      }
      if (facts.pull.draft)
        await requestData(connection, {
          method: "POST",
          path: "/graphql",
          body: {
            query: readyMutation,
            variables: { id: facts.pull.node_id },
          },
        }).then((response) => {
          if (
            response?.errors?.length ||
            response?.data?.markPullRequestReadyForReview?.pullRequest
              ?.isDraft !== false
          )
            throw new Error(`Could not mark #${number} ready for review.`);
        });
      process.stdout.write(`${facts.head}: #${number} is ready for review\n`);
      return 0;
    }
    const body = readFileSync(parsed.argument, "utf8");
    const assessment = readReview(body);
    if (!assessment?.complete || assessment.head !== facts.head) {
      process.stderr.write(
        `round.mjs: the file is not a complete review of ${facts.head}; fill every placeholder of the template round.mjs prints for that head.\n`,
      );
      return 2;
    }
    if (action === "reassess") {
      const latest = facts.latest;
      if (latest?.head !== facts.head || !latest.review.id || latest.holds) {
        process.stderr.write(
          `round.mjs: no latest complete non-holding review of ${facts.head} for this account to reassess.\n`,
        );
        return 3;
      }
      const previous = latest.review;
      const history = previous.body
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join("\n");
      const updated = await requestData(connection, {
        method: "PUT",
        path: `/repos/${connection.repository.path}/pulls/${number}/reviews/${previous.id}`,
        body: {
          body: `${body}\n\nPrevious assessment (retained for traceability):\n\n${history}\n`,
        },
      });
      process.stdout.write(
        `${facts.head}: reassessed round ${facts.round} review ${updated?.html_url ?? ""}\n${afterReview(assessment.holds)}\n`,
      );
      return 0;
    }
    if (facts.reviewed) {
      process.stderr.write(
        `round.mjs: ${facts.head} already has this account's review; post none for it.\n`,
      );
      return 3;
    }
    const posted = await requestData(connection, {
      method: "POST",
      path: `/repos/${connection.repository.path}/pulls/${number}/reviews`,
      body: { commit_id: facts.head, body, event: "COMMENT" },
    });
    process.stdout.write(
      `${facts.head}: posted round ${facts.round} review ${posted?.html_url ?? ""}\n${afterReview(assessment.holds)}\n`,
    );
    return 0;
  } catch (error) {
    if (["continue", "stop"].includes(parsed?.action)) {
      const reason =
        parsed.action === "stop"
          ? `${parsed.argument} ${error.message}`
          : error.message;
      process.stderr.write(
        stopCard(parsed.number, pull, attempts, attemptLimit, reason),
      );
    } else process.stderr.write(`round.mjs: ${error.message}\n`);
    return 1;
  }
};

if (import.meta.main ?? executedAsScript(import.meta.url)) {
  process.exitCode = await main();
}
