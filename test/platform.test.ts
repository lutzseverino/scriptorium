import { holdKeys } from "../src/hold-comments.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  connect,
  PlatformError,
  type ConnectionWithLinkAdditions,
  type IssueTracker,
  type Comment,
} from "@lutzseverino/postern";
import { relationshipSections, repositoryPlatform } from "../src/platform.ts";
import { closes, readinessExclusion } from "../src/readiness.ts";
import {
  grantObservation,
  grantVerdictReadiness,
  isGrantVerdict,
  matchingGrantApplication,
  type GrantVerdict,
} from "../src/contract-result-v5.ts";
import v5 from "./fixtures/issue-contract-v5.json" with { type: "json" };
import {
  briefComment,
  contractResult,
  recordedLine,
  resultComment,
  resultState,
} from "./contract-result-fixture.ts";

// One repository's platform reads and writes, through Postern's GitHub
// adapter over a fake `fetch` that answers as GitHub's API, and through a
// fake connection that fails a write part way.
const labels = {
  ready: "ready-for-agent",
  running: "factory:running",
  failed: "factory:failed",
  needsInput: "factory:needs-input",
  paused: "factory:paused",
};
const configuration = { labels, contractResult };

type Answer = { status: number; data?: unknown };

// GitHub's API for acme/widgets, answering each request as `answer` does
// and recording each as `<method> <path>`, or a GraphQL query's name. Every
// request must carry the token.
function github(
  answer: (request: string, body: any) => Answer | undefined,
  token = "ghs_widgets",
  repository = "acme/widgets",
) {
  const base = `/repos/${repository}`;
  const requests: string[] = [];
  const modeRequests: string[] = [];
  const modeAnswers = new Map<string, Answer>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const request =
      url.pathname === "/graphql"
        ? /^(?:query|mutation) (\w+)/.exec(body.query)![1]
        : `${init?.method ?? "GET"} ${url.pathname}`;
    // Existing platform fixtures use a verified pre-cutoff repository. Body
    // protocol transport is exercised by the dedicated publication fixture.
    const modeRead =
      request === `GET ${base}`
        ? { default_branch: "main" }
        : request === `GET ${base}/git/ref/heads/main`
          ? { object: { sha: "a".repeat(40) } }
          : undefined;
    const modeAnswer =
      modeAnswers.get(request) ??
      (modeRead && { status: 200, data: modeRead }) ??
      (request === `GET ${base}/contents/.github/issue-contracts.json`
        ? { status: 404, data: { message: "Not found" } }
        : undefined);
    (modeAnswer ? modeRequests : requests).push(request);
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      `Bearer ${token}`,
    );
    const answered = modeAnswer ?? answer(request, body);
    assert.ok(answered, `GitHub has an answer for ${request}`);
    return new Response(
      answered.data === undefined ? null : JSON.stringify(answered.data),
      { status: answered.status },
    );
  };
  const connection = connect(`https://github.com/${repository}.git`, {
    credential: () => token,
    relationshipSections,
    fetch,
  });
  return { requests, connection, modeRequests, modeAnswers };
}

const page = (nodes: unknown[]) => ({
  nodes,
  pageInfo: { hasNextPage: false, endCursor: null },
});

const reference = (nameWithOwner: string, number: number, state = "OPEN") => ({
  number,
  state,
  repository: { nameWithOwner },
});

function inventoryPage(total: unknown, nodes: unknown[], next?: string) {
  return {
    subIssuesSummary: { total, completed: total },
    subIssues: {
      ...page(nodes),
      totalCount: total,
      ...(next && { pageInfo: { hasNextPage: true, endCursor: next } }),
    },
  };
}

// An open issue node as GitHub's GraphQL API answers it. Its body names a
// parent and a blocker that no native link has.
function issueNode(number: number, details: Record<string, unknown> = {}) {
  return {
    number,
    fullDatabaseId: String(1000 + number),
    id: `I_${number}`,
    url: `https://github.com/acme/widgets/issues/${number}`,
    state: "OPEN",
    title: `Issue ${number}`,
    body: "### Parent\n\n#90\n\n### Blocked by\n\n#91\n",
    createdAt: "2026-10-01T00:00:00Z",
    lastEditedAt: null,
    author: { __typename: "User", login: "owner" },
    labels: page([{ name: "ready-for-agent" }]),
    parent: null,
    subIssues: page([]),
    blockedBy: page([]),
    timelineItems: { nodes: [] },
    ...details,
  };
}

function labeled(id: number, actor: unknown, at: string, label = labels.ready) {
  return {
    id,
    event: "labeled",
    label: { name: label },
    actor,
    created_at: at,
  };
}

const user = (login: string) => ({ login, type: "User" });

test("contract result and evidence share one mode read per repository pass", async () => {
  const answer = (request: string): Answer | undefined => {
    if (request === "PosternIssues") {
      return {
        status: 200,
        data: { data: { repository: { issues: page([issueNode(4)]) } } },
      };
    }
    if (request.endsWith("/events"))
      return {
        status: 200,
        data: [labeled(1, user("owner"), "2026-10-09T12:00:00Z")],
      };
    if (request.endsWith("/comments")) return { status: 200, data: [] };
    if (request === "FactoryCommentDeletions")
      return {
        status: 200,
        data: { data: { repository: { issue: { timelineItems: page([]) } } } },
      };
    if (request.endsWith("/collaborators/owner/permission"))
      return { status: 200, data: { permission: "admin" } };
    if (request === "PosternIssue")
      return {
        status: 200,
        data: { data: { repository: { issue: issueNode(4) } } },
      };
    if (request === "ContractSourceEdits")
      return {
        status: 200,
        data: {
          data: {
            nodes: [
              {
                id: "I_4",
                lastEditedAt: null,
                userContentEdits: { nodes: [] },
              },
            ],
          },
        },
      };
    if (request.endsWith("/git/ref/heads/repo-canon/issue-contracts"))
      return { status: 200, data: { object: { sha: "c".repeat(40) } } };
    if (request.endsWith("/commits")) return { status: 200, data: [] };
  };
  const api = github(answer);
  const other = github(answer, "ghs_gadgets", "acme/gadgets");
  const first = repositoryPlatform(api.connection, configuration);
  const second = repositoryPlatform(other.connection, configuration);
  const at = new Date("2026-10-09T12:01:00Z");
  await Promise.all([
    first.readIssues(at),
    first.readIssues(at),
    second.readIssues(at),
  ]);
  await first.readIssues(at);
  assert.equal(api.modeRequests.length, 3);
  assert.equal(other.modeRequests.length, 3);

  const modeFile =
    "GET /repos/acme/widgets/contents/.github/issue-contracts.json";
  const file = (value: object): Answer => {
    const bytes = Buffer.from(JSON.stringify(value));
    return {
      status: 200,
      data: {
        type: "file",
        encoding: "base64",
        sha: "d".repeat(40),
        size: bytes.length,
        content: bytes.toString("base64"),
      },
    };
  };
  api.modeAnswers.set(modeFile, file({ mode: "body", cutoff: "b".repeat(40) }));
  api.modeAnswers.set(
    "GET /repos/acme/widgets/contents/cutoff.json",
    file({
      format: "repo-canon/issue-contract-cutoff/v1",
      repository: "acme/widgets",
      complete: true,
      publicationFrozen: true,
      release: "v0.24.0",
      sha: "a".repeat(40),
      epoch: "2026-10-08T00:00:00Z",
      issues: [],
    }),
  );
  const next = repositoryPlatform(api.connection, configuration);
  await Promise.all([next.readIssues(at), next.readIssues(at)]);
  assert.equal(api.modeRequests.length, 7);
  assert.equal(
    api.requests.filter((request) => request === "ContractSourceEdits").length,
    2,
  );
  assert.equal(
    api.requests.filter((request) =>
      request.endsWith("/git/ref/heads/repo-canon/issue-contracts"),
    ).length,
    2,
  );

  api.modeAnswers.set(modeFile, {
    status: 403,
    data: { message: "Access forbidden" },
  });
  const refused = repositoryPlatform(api.connection, configuration);
  const [unreadable] = await refused.readIssues(at);
  assert.match(
    unreadable.contractHold?.reason ?? "",
    /could not be read this pass/,
  );
  assert.equal(api.modeRequests.length, 10);
});

test("native cross-repository parent references retain the platform's open and closed state without reading the parent", async () => {
  const { connection, requests } = github((request) => {
    if (request === "PosternIssues")
      return {
        status: 200,
        data: {
          data: {
            repository: {
              issues: page([
                issueNode(1, {
                  labels: page([]),
                  parent: reference("Acme/Plans", 8),
                }),
                issueNode(2, {
                  labels: page([]),
                  parent: reference("acme/unserved", 9, "CLOSED"),
                }),
              ]),
            },
          },
        },
      };
  });
  const issues = await repositoryPlatform(
    connection,
    configuration,
  ).readIssues();
  assert.deepEqual(
    issues.map(({ nativeParent, nativeParentState }) => ({
      nativeParent,
      nativeParentState,
    })),
    [
      { nativeParent: "Acme/Plans#8", nativeParentState: "open" },
      { nativeParent: "acme/unserved#9", nativeParentState: "closed" },
    ],
  );
  assert.deepEqual(requests, ["PosternIssues"]);
});

function restComment(comment: Comment) {
  return {
    id: comment.id,
    node_id: comment.nodeId,
    html_url: comment.url,
    user: comment.author && {
      login: comment.author.login,
      type: comment.author.bot ? "Bot" : "User",
    },
    body: comment.body,
    created_at: comment.createdAt,
    updated_at: comment.updatedAt,
  };
}

// One ready triaged request, issue 1, with `comments`, or a comment read
// failing with that status, as the validator's result is read from them. The
// owner labelled it `bug` on October 1 and applied readiness in event 42 on
// October 5; `events` follow those. `deletion` is the latest comment
// deletion, or the status that read fails with.
async function resultIssues(
  comments: Comment[] | number,
  {
    details = {},
    events = [],
    deletion = null,
    role = "admin",
    missingReady = false,
    now = new Date(),
  }: {
    details?: Readonly<Record<string, unknown>>;
    events?: readonly unknown[];
    deletion?: string | null | number;
    role?: string;
    missingReady?: boolean;
    now?: Date;
  } = {},
) {
  const { connection } = github((request) => {
    if (request === "FactoryCommentDeletions")
      return typeof deletion === "number"
        ? {
            status: deletion,
            data: { message: "Deletion history unavailable" },
          }
        : {
            status: 200,
            data: {
              data: {
                repository: {
                  issue: {
                    timelineItems: {
                      nodes: deletion === null ? [] : [{ createdAt: deletion }],
                    },
                  },
                },
              },
            },
          };
    if (request === "PosternIssues")
      return {
        status: 200,
        data: {
          data: {
            repository: {
              issues: page([
                issueNode(1, {
                  labels: page([{ name: labels.ready }, { name: "bug" }]),
                  ...details,
                }),
              ]),
            },
          },
        },
      };
    if (request.endsWith("/events"))
      return {
        status: 200,
        data: [
          labeled(40, user("owner"), "2026-10-01T00:00:00Z", "bug"),
          ...(!missingReady
            ? [labeled(42, user("owner"), "2026-10-05T00:00:00Z")]
            : []),
          ...events,
        ],
      };
    if (request.endsWith("/permission"))
      return {
        status: 200,
        data: { permission: role, role_name: role },
      };
    if (request.endsWith("/comments"))
      return typeof comments === "number"
        ? { status: comments, data: { message: "Comments unavailable" } }
        : { status: 200, data: comments.map(restComment) };
  });
  return repositoryPlatform(connection, configuration).readIssues(now);
}

const policy = {
  ready: labels.ready,
  authorizedRoles: ["admin"],
  neverAuthorize: [],
};

const held = async (...args: Parameters<typeof resultIssues>) =>
  (await resultIssues(...args))[0].contractHold;

const grantLabels = {
  ...labels,
  ready: "state:ready",
  triage: "state:triage",
  reporter: "state:reporter",
  owner: "state:owner",
  grill: "state:grill",
  carried: "state:carried",
  wontfix: "wontfix",
};

function v5Platform(
  example: (typeof v5.examples)[number],
  options: {
    line?: string;
    parent?: boolean;
    linkActor?: string;
    author?: string;
    children?: ReturnType<typeof reference>[];
    inventory?: (after: string | null) => Answer;
  } = {},
) {
  const { facts, latestReadyApplication } = example.live;
  const verdict = JSON.parse(
    example.line.slice(`<!-- ${contractResult.marker} `.length, -4),
  );
  const application = verdict.grant.application;
  const children =
    options.children ??
    (options.parent ? [reference("acme/widgets", 2, "CLOSED")] : []);
  const node = issueNode(1, {
    id: facts.issue,
    body: facts.body,
    lastEditedAt: facts.bodyEdit.editedAt,
    labels: page(facts.labels.map((name) => ({ name }))),
    subIssues: page(children),
  });
  const reply = (data: unknown): Answer => ({ status: 200, data });
  const commentNodes = facts.comments.map((comment) => ({
    id: Number(comment.id),
    node_id: comment.edit.id.startsWith("created:")
      ? comment.edit.id.slice("created:".length)
      : `COMMENT_${comment.id}`,
    html_url: `https://github.com/acme/widgets/issues/1#issuecomment-${comment.id}`,
    user: user(comment.author),
    body: comment.body,
    created_at: comment.editedAt,
    updated_at: comment.editedAt,
  }));
  return github((request, body) => {
    if (request === "PosternIssues")
      return reply({
        data: {
          repository: { issues: page([node]) },
        },
      });
    if (request === "FactoryCommentDeletions")
      return reply({
        data: {
          repository: { issue: { timelineItems: { nodes: [] } } },
        },
      });
    if (request === "FactorySubIssueInventory")
      return (
        options.inventory?.(body.variables.after) ??
        reply({
          data: {
            repository: { issue: inventoryPage(children.length, children) },
          },
        })
      );
    if (request === "PosternSubIssueLinkAdditions")
      return reply({
        data: {
          repository: {
            issue: {
              timelineItems: page(
                options.linkActor
                  ? [
                      {
                        createdAt: "2026-11-26T19:31:00Z",
                        actor: { __typename: "User", login: options.linkActor },
                        subIssue: reference("acme/widgets", 2),
                      },
                    ]
                  : [],
              ),
            },
          },
        },
      });
    if (request.endsWith("/permission") && options.linkActor)
      return reply({ permission: "write", role_name: "write" });
    if (request.endsWith("/events")) {
      if (latestReadyApplication)
        return reply([
          labeled(
            Number(latestReadyApplication),
            user(application?.actor ?? "maintainer"),
            application?.at ?? "2026-11-26T19:30:00Z",
            grantLabels.ready,
          ),
        ]);
      return reply(
        facts.observedEventId
          ? [
              {
                ...labeled(
                  Number(facts.observedEventId),
                  user(application.actor),
                  verdict.grant.endedBy.at,
                  grantLabels.ready,
                ),
                event: "unlabeled",
              },
            ]
          : [],
      );
    }
    if (request.endsWith("/comments"))
      return reply([
        ...commentNodes,
        {
          id: 9000,
          node_id: "VERDICT",
          html_url:
            "https://github.com/acme/widgets/issues/1#issuecomment-9000",
          user: { login: options.author ?? contractResult.author, type: "Bot" },
          body: `<!-- repo-canon:issue-contract-feedback -->\n${options.line ?? example.line}`,
          created_at: "2026-11-26T20:01:00Z",
          updated_at: "2026-11-26T20:01:00Z",
        },
      ]);
    if (request === "ContractSourceEdits") {
      const pairs = [
        [facts.issue, facts.bodyEdit] as const,
        ...facts.comments.map(
          (comment, index) =>
            [commentNodes[index].node_id, comment.edit] as const,
        ),
      ];
      return reply({
        data: {
          nodes: body.variables.ids.map((id: string) => {
            const edit = pairs.find(([nodeId]) => id === nodeId)?.[1];
            assert.ok(edit, `edit facts for ${id}`);
            return {
              id,
              lastEditedAt: edit.editedAt,
              userContentEdits: { nodes: edit.editedAt ? [edit] : [] },
            };
          }),
        },
      });
    }
  });
}

test("v5 verdicts follow the published grant, latest application and live source observations", async (t) => {
  for (const example of v5.examples)
    await t.test(example.name, async () => {
      assert.ok(
        isGrantVerdict(
          JSON.parse(
            example.line.slice(`<!-- ${contractResult.marker} `.length, -4),
          ),
        ),
        "accepts the published verdict as valid wire data",
      );
      const { connection, requests } = v5Platform(example);
      const [issue] = await repositoryPlatform(connection, {
        labels: grantLabels,
        contractResult,
      }).readIssues();
      const policy = {
        ready: grantLabels.ready,
        authorizedRoles: [],
        neverAuthorize: ["maintainer"],
      };
      const ready =
        issue.labels.includes(policy.ready) &&
        readinessExclusion(issue, [issue], policy) === null;
      assert.equal(
        ready,
        example.live.expectedReady,
        issue.contractHold?.reason,
      );
      if (issue.labels.includes(policy.ready))
        assert.equal(
          requests.some((call) => call.endsWith("/permission")),
          false,
        );
    });
});

test("v5 requires the configured verdict author and the full schema", async () => {
  const example = v5.examples[0];
  const untrusted = v5Platform(example, { author: "untrusted[bot]" });
  const result = JSON.parse(
    example.line.slice(`<!-- ${contractResult.marker} `.length, -4),
  );
  result.grant.endedBy = {
    kind: "source-changed",
    id: "SOURCE_CHANGE",
    at: "2026-11-26T19:55:00Z",
  };
  const malformed = v5Platform(example, {
    line: `<!-- ${contractResult.marker} ${JSON.stringify(result)} -->`,
  });
  const config = { labels: grantLabels, contractResult };
  const [untrustedIssue] = await repositoryPlatform(
    untrusted.connection,
    config,
  ).readIssues();
  const [malformedIssue] = await repositoryPlatform(
    malformed.connection,
    config,
  ).readIssues();
  assert.match(
    untrustedIssue.contractHold!.reason,
    /no contract result from @github-actions/,
  );
  assert.match(
    malformedIssue.contractHold!.reason,
    /latest v5 verdict is malformed/,
  );

  const invalid = v5.examples.find(
    ({ name }) => name === "relationship-only invalid keeps grant",
  )!;
  const invalidVerdict: GrantVerdict = JSON.parse(
    invalid.line.slice(`<!-- ${contractResult.marker} `.length, -4),
  );
  for (const field of ["revision", "source"] as const)
    assert.equal(
      isGrantVerdict({
        ...invalidVerdict,
        contract: { ...invalidVerdict.contract, [field]: null },
      }),
      false,
      `a current grant requires a selected contract ${field}`,
    );
});

test("v5 requires a valid contract for matching a current application and readiness", async () => {
  const example = v5.examples.find(({ name }) => name === "person grant")!;
  const { connection } = v5Platform(example);
  const tracker = connection.issueTracker;
  const [issue] = await tracker.issues();
  const changes = await tracker.labelChanges(issue.number);
  const comments = await tracker.comments(issue.number);
  const live = await grantObservation(
    connection,
    issue,
    comments,
    changes,
    contractResult.author,
  );
  const valid: GrantVerdict = JSON.parse(
    example.line.slice(`<!-- ${contractResult.marker} `.length, -4),
  );
  const match = (verdict: GrantVerdict) =>
    matchingGrantApplication(verdict, issue, changes, live, grantLabels.ready);
  const readiness = (verdict: GrantVerdict) =>
    grantVerdictReadiness(verdict, issue, changes, live, grantLabels);
  assert.deepEqual(match(valid), valid.grant.application);
  assert.deepEqual(readiness(valid), { at: valid.grant.application!.at });
  for (const status of ["invalid", "absent"] as const) {
    const verdict = { ...valid, contract: { ...valid.contract, status } };
    assert.equal(match(verdict), null, status);
    assert.deepEqual(readiness(verdict), {
      reason: `is held: the validator reports its contract as ${status}`,
      waiting: false,
      ...(status === "invalid" && { retryable: true }),
    });
  }
  assert.deepEqual(
    grantVerdictReadiness(
      { ...valid, contract: { ...valid.contract, status: "invalid" } },
      { ...issue, labels: [...issue.labels, grantLabels.owner] },
      changes,
      live,
      grantLabels,
    ),
    { reason: "is held by state:owner", waiting: false },
  );
});

test("an ended v5 grant waits for an unseen ready application and holds visibly otherwise", () => {
  const example = v5.examples.find(({ name }) => name === "withdrawn grant")!;
  const verdict = JSON.parse(
    example.line.slice(`<!-- ${contractResult.marker} `.length, -4),
  );
  const readiness = (observedEventId: string, ready = grantLabels.ready) =>
    grantVerdictReadiness(
      verdict,
      { labels: [ready] } as Parameters<typeof grantVerdictReadiness>[1],
      [],
      { facts: { observedEventId } } as Parameters<
        typeof grantVerdictReadiness
      >[3],
      { ...grantLabels, ready },
    );
  assert.deepEqual(readiness(verdict.evaluation.observedEventId), {
    reason: `is held: the validator's readiness grant is withdrawn; obtain a current grant for ${grantLabels.ready}`,
    waiting: false,
  });
  assert.deepEqual(readiness("103"), {
    reason:
      "waits: the v5 verdict predates the latest ready application; automatic evaluation must refresh its decision",
    waiting: true,
  });
  assert.deepEqual(readiness("103", "ready-for-agent"), {
    reason:
      "is held: v5 grant verdicts name state:ready; map labels.ready to it",
    waiting: false,
  });
});

test("v5 keeps parent links as a separate gate and requires readiness for closure", async () => {
  const example = v5.examples[0];
  const { connection, requests } = v5Platform(example, {
    parent: true,
    linkActor: "linker",
  });
  const config = { labels: grantLabels, contractResult };
  const [parent] = await repositoryPlatform(connection, config).readIssues();
  const policy = {
    ready: grantLabels.ready,
    authorizedRoles: ["admin"],
    neverAuthorize: ["maintainer"],
  };
  assert.equal(closes(parent, policy), true);
  assert.equal(closes({ ...parent, labels: [] }, policy), false);
  const child = {
    ...parent,
    number: 2,
    subIssues: [],
    nativeParent: parent.number,
  };
  assert.match(
    readinessExclusion(child, [parent, child], policy)!.reason,
    /ticket #2 was linked by @linker, whose repository role write is not authorized/,
  );
  assert.equal(
    readinessExclusion(child, [parent, child], {
      ...policy,
      authorizedRoles: ["write"],
    }),
    null,
  );
  assert.deepEqual(
    requests.filter((call) => call.endsWith("/permission")),
    ["GET /repos/acme/widgets/collaborators/linker/permission"],
  );
});

test("GitHub's native sub-issue inventory must be complete and consistent across pages", async (t) => {
  const local = reference("acme/widgets", 2, "CLOSED");
  const remote = reference("acme/gadgets", 2, "CLOSED");
  const open = reference("acme/gadgets", 2);
  const visible = Array.from({ length: 10 }, (_, index) =>
    reference("acme/widgets", index + 10, "CLOSED"),
  );
  const policy = {
    ready: grantLabels.ready,
    authorizedRoles: ["admin"],
    neverAuthorize: [],
  };
  const partial = inventoryPage(13, visible);
  partial.subIssues.totalCount = 10;
  const valid = inventoryPage(2, [local, remote]);
  const first = inventoryPage(2, [local], "next");
  const cases = [
    {
      name: "visible connection ends at 10 of 13 completed children",
      children: visible,
      pages: [partial],
    },
    {
      name: "zero children returned for a positive total",
      children: [],
      pages: [inventoryPage(13, [])],
    },
    {
      name: "complete pages include equal numbers in different repositories",
      pages: [first, inventoryPage(2, [remote])],
      complete: true,
      close: true,
    },
    {
      name: "complete inventory includes an open cross-repository child",
      children: [local, open],
      pages: [inventoryPage(2, [local, open])],
      complete: true,
    },
    { name: "missing summary", pages: [{ subIssues: valid.subIssues }] },
    { name: "malformed total", pages: [inventoryPage("2", [local, remote])] },
    { name: "unreadable issue", pages: [null] },
    { name: "unavailable response", pages: [], unavailable: true },
    {
      name: "GraphQL errors alongside data",
      pages: [valid],
      errors: [{ message: "Partial response" }],
    },
    {
      name: "contradictory visible count",
      pages: [{ ...valid, subIssues: { ...valid.subIssues, totalCount: 1 } }],
    },
    {
      name: "contradictory child state",
      pages: [inventoryPage(2, [local, open])],
    },
    { name: "changing total", pages: [first, inventoryPage(3, [remote])] },
    { name: "truncated pagination", pages: [inventoryPage(2, [local])] },
    {
      name: "duplicate repository-qualified child",
      pages: [
        first,
        inventoryPage(2, [reference("Acme/Widgets", 2, "CLOSED")]),
      ],
    },
    {
      name: "missing cursor",
      pages: [
        {
          ...first,
          subIssues: {
            ...first.subIssues,
            pageInfo: { hasNextPage: true, endCursor: null },
          },
        },
      ],
    },
    {
      name: "repeated cursor",
      children: visible,
      pages: [
        inventoryPage(10, [visible[0]], "next"),
        inventoryPage(10, [visible[1]], "next"),
      ],
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const { connection } = v5Platform(v5.examples[0], {
        children: scenario.children ?? [local, remote],
        inventory: (after) =>
          scenario.unavailable
            ? { status: 503, data: { message: "Unavailable" } }
            : {
                status: 200,
                data: {
                  errors: scenario.errors,
                  data: {
                    repository: {
                      issue: scenario.pages[after === null ? 0 : 1],
                    },
                  },
                },
              },
      });
      const [parent] = await repositoryPlatform(connection, {
        labels: grantLabels,
        contractResult,
      }).readIssues();
      assert.equal(parent.subIssuesComplete, scenario.complete);
      assert.equal(closes(parent, policy), scenario.close === true);
    });
  }

  await t.test("a refused read fails the pass", async () => {
    const { connection } = v5Platform(v5.examples[0], {
      children: [local, remote],
      inventory: () => ({
        status: 403,
        data: { message: "Resource not accessible by integration" },
      }),
    });
    await assert.rejects(
      repositoryPlatform(connection, {
        labels: grantLabels,
        contractResult,
      }).readIssues(),
      { name: "PlatformError", reason: "forbidden" },
    );
  });
});

test("v5 current grants on invalid parents hold ready children and prevent parent closure", async () => {
  const config = { labels: grantLabels, contractResult };
  const policy = {
    ready: grantLabels.ready,
    authorizedRoles: ["write"],
    neverAuthorize: [],
  };
  const read = async (name: string) => {
    const example = v5.examples.find((example) => example.name === name)!;
    const { connection } = v5Platform(example, {
      parent: true,
      linkActor: "linker",
    });
    const [parent] = await repositoryPlatform(connection, config).readIssues();
    return parent;
  };
  const invalid = await read("relationship-only invalid keeps grant");
  const restored = await read("restored valid contract keeps grant");
  const child = {
    ...restored,
    number: 2,
    subIssues: [],
    nativeParent: restored.number,
  };
  assert.equal(closes(invalid, policy), false);
  assert.match(
    readinessExclusion(child, [invalid, child], policy)!.reason,
    /whose readiness .*contract as invalid/,
  );
  assert.equal(closes(restored, policy), true);
  assert.equal(readinessExclusion(child, [restored, child], policy), null);
});

test("observed stops are informational and the host applies only its configured roles", async () => {
  const example = v5.examples.find(
    ({ name }) => name === "kept grant beside wontfix",
  )!;
  const { connection } = v5Platform(example);
  const [issue] = await repositoryPlatform(connection, {
    labels: { ...grantLabels, wontfix: undefined },
    contractResult,
  }).readIssues();
  assert.deepEqual(issue.labels, example.live.facts.labels);
  assert.equal(issue.contractHold, null);
});

const later = "2026-10-06T00:00:00Z";
const refused = (reason: RegExp) => ({ reason, waiting: false });

function assertHold(
  actual: { reason: string; waiting: boolean } | null,
  expected: { reason: RegExp; waiting: boolean },
  message?: string,
) {
  assert.ok(actual, message);
  assert.match(actual.reason, expected.reason, message);
  assert.equal(actual.waiting, expected.waiting, message);
}

test("a missing ready event approved by the validator waits silently until the backstop", async () => {
  for (const [now, waiting] of [
    ["2026-10-05T00:00:01Z", true],
    ["2026-10-05T01:00:00Z", true],
    ["2026-10-05T01:00:01Z", false],
    ["2026-10-05T02:00:01Z", false],
  ] as const) {
    const issues = await resultIssues([briefComment, resultComment()], {
      missingReady: true,
      now: new Date(now),
    });
    assert.equal(issues[0].ready, null);
    const hold = readinessExclusion(issues[0], issues, policy);
    assert.ok(hold);
    assert.equal(hold.waiting, waiting);
    assert.equal(hold.key, waiting ? undefined : holdKeys.readiness);
    assert.equal(
      hold.reason,
      waiting
        ? "its readiness waits: the validator approved event `42`, but the factory's read of the issue's events doesn't show it yet"
        : "its readiness is held: the validator approved event `42`, but the factory's read of the issue's events doesn't show it after 60 minutes; check the platform's event history before re-applying readiness",
    );
  }
});

test("a validator-approved re-add missing from the read waits despite an older ready event", async () => {
  const comments = [
    briefComment,
    resultComment(resultState({ reviewEventId: "44" })),
  ];
  const removal = {
    ...labeled(
      43,
      { login: "github-actions[bot]", type: "Bot" },
      "2026-10-05T00:00:00Z",
    ),
    event: "unlabeled",
  };
  for (const [now, waiting] of [
    ["2026-10-05T00:10:00Z", true],
    ["2026-10-05T01:00:01Z", false],
  ] as const) {
    const issues = await resultIssues(comments, {
      events: [removal],
      role: "read",
      now: new Date(now),
    });
    assert.equal(issues[0].ready, null);
    const hold = readinessExclusion(issues[0], issues, policy);
    assert.ok(hold);
    assert.equal(hold.waiting, waiting);
    assert.equal(hold.key, waiting ? undefined : holdKeys.readiness);
    assert.equal(
      hold.reason,
      waiting
        ? "its readiness waits: the validator approved event `44`, but the factory's read of the issue's events doesn't show it yet"
        : "its readiness is held: the validator approved event `44`, but the factory's read of the issue's events doesn't show it after 60 minutes; check the platform's event history before re-applying readiness",
    );
  }
  const caughtUp = [
    removal,
    labeled(44, user("owner"), "2026-10-05T00:00:00Z"),
  ];
  for (const role of ["read", "admin"]) {
    const issues = await resultIssues(comments, {
      events: caughtUp,
      role,
      now: new Date("2026-10-05T00:10:00Z"),
    });
    assert.ok(issues[0].ready);
    assert.equal(issues[0].contractHold, null);
    const hold = readinessExclusion(issues[0], issues, policy);
    if (role === "admin") assert.equal(hold, null);
    else {
      assert.ok(hold);
      assert.equal(hold.waiting, false);
      assert.match(hold.reason, /role read is not authorized/);
    }
  }
});

test("a missing ready event without a current authenticated approval keeps the ordinary refusal", async () => {
  const now = new Date("2026-10-05T00:30:00Z");
  for (const [name, comments, options] of [
    ["no result", [], {}],
    ["unreadable comments", 502, {}],
    ["unreadable history", [briefComment, resultComment()], { deletion: 502 }],
    [
      "untrusted author",
      [
        briefComment,
        resultComment(resultState(), {
          author: { login: "other[bot]", bot: true },
        }),
      ],
      {},
    ],
    [
      "unknown format",
      [briefComment, resultComment(resultState({ format: "unknown" }))],
      {},
    ],
    [
      "no approved event",
      [briefComment, resultComment(resultState({ reviewEventId: null }))],
      {},
    ],
    [
      "empty approved event",
      [briefComment, resultComment(resultState({ reviewEventId: "" }))],
      {},
    ],
    [
      "wrong label",
      [briefComment, resultComment(resultState({ label: "other" }))],
      {},
    ],
    [
      "latest result disapproves",
      [
        briefComment,
        resultComment(),
        resultComment(resultState({ status: "needs-attention" }), { id: 12 }),
      ],
      {},
    ],
    [
      "new discussion",
      [
        briefComment,
        resultComment(),
        { ...briefComment, id: 12, updatedAt: "2026-10-05T00:10:00Z" },
      ],
      {},
    ],
    [
      "body changed",
      [briefComment, resultComment()],
      { details: { lastEditedAt: "2026-10-05T00:10:00Z" } },
    ],
    [
      "comment deleted",
      [briefComment, resultComment()],
      { deletion: "2026-10-05T00:10:00Z" },
    ],
    ["source missing", [resultComment()], {}],
    [
      "source edited",
      [{ ...briefComment, updatedAt: "2026-10-03T00:00:00Z" }, resultComment()],
      {},
    ],
    [
      "unreadable source",
      [briefComment, resultComment(resultState({ source: null }))],
      {},
    ],
  ] as const) {
    const issues = await resultIssues(
      typeof comments === "number" ? comments : [...comments],
      {
        ...options,
        missingReady: true,
        now,
      },
    );
    assert.equal(issues[0].contractHold, null, name);
    assert.deepEqual(
      readinessExclusion(issues[0], issues, policy),
      {
        reason:
          "its readiness is refused: no event applying ready-for-agent was found; remove and re-apply ready-for-agent",
        waiting: false,
        key: holdKeys.readiness,
        ...(issues[0].contractUnreadable && { retryable: true }),
      },
      name,
    );
  }
});

test("a lagging parent read waits without holding its sub-issues", async () => {
  for (const [now, waiting] of [
    ["2026-10-05T00:30:00Z", true],
    ["2026-10-05T01:00:01Z", false],
  ] as const) {
    for (const events of [
      [],
      [labeled(41, user("owner"), "2026-10-04T00:00:00Z")],
    ]) {
      const [parent] = await resultIssues([briefComment, resultComment()], {
        missingReady: true,
        events,
        now: new Date(now),
      });
      parent.subIssues = [{ number: 2, state: "open" }];
      const child = {
        ...parent,
        number: 2,
        nativeParent: 1,
        subIssues: [],
        contractHold: null,
        ready: {
          at: "2026-10-05T00:00:00Z",
          actor: { kind: "user" as const, login: "owner", role: "admin" },
        },
      };
      const hold = readinessExclusion(child, [parent, child], policy);
      assert.ok(hold);
      assert.equal(hold.waiting, waiting);
      assert.equal(hold.key, waiting ? undefined : holdKeys.parentReadiness);
      assert.match(
        hold.reason,
        /^sub-issue of #1, whose readiness (waits|is held): the validator approved event `42`/,
      );
    }
  }
});

test("a current result approving the ready-label event lets readiness count, for a Brief or an issue body", async () => {
  const issues = await resultIssues([briefComment, resultComment()]);
  assert.equal(issues[0].contractHold, null);
  assert.equal(readinessExclusion(issues[0], issues, policy), null);
  // Platform logins ignore case.
  assert.equal(
    await held([
      briefComment,
      resultComment(undefined, {
        author: { login: "GitHub-Actions[bot]", bot: true },
      }),
    ]),
    null,
  );
  // A directly authored ticket's body, never edited or edited before review.
  for (const editedAt of [null, "2026-10-04T00:00:00Z"])
    assert.equal(
      await held(
        [
          resultComment(
            resultState({
              kind: "implementation ticket",
              source: { type: "issue-body", editedAt },
            }),
          ),
        ],
        { details: { lastEditedAt: editedAt } },
      ),
      null,
      `body edited at ${editedAt}`,
    );
});

test("a missing result holds with a hold comment; only the configured author's marked line is a result", async () => {
  const missing = refused(
    /^is refused: no contract result from @github-actions\[bot\] was found on the issue; remove and re-apply ready-for-agent once the issue-contract validator has evaluated the issue$/,
  );
  for (const [name, comments] of [
    ["no comments", []],
    ["a Brief alone", [briefComment]],
    [
      "a person's copy",
      [
        briefComment,
        resultComment(undefined, { author: { login: "owner", bot: false } }),
      ],
    ],
    [
      "another bot's copy",
      [
        briefComment,
        resultComment(undefined, {
          author: { login: "other[bot]", bot: true },
        }),
      ],
    ],
    [
      "the feedback marker without a state line",
      [
        briefComment,
        {
          ...resultComment(),
          body: "<!-- repo-canon:issue-contract-feedback -->\nApproved.",
        },
      ],
    ],
    [
      "a state line inside other text",
      [
        briefComment,
        {
          ...resultComment(),
          body: `Quoted: ${resultComment().body.split("\n")[1]}`,
        },
      ],
    ],
  ] as const)
    assertHold(await held([...comments]), missing, name);
  const issues = await resultIssues([]);
  assert.equal(
    readinessExclusion(issues[0], issues, policy)?.key,
    holdKeys.readiness,
  );
});

test("an unknown format version or an unreadable result holds with a hold comment", async () => {
  for (const [state, reason] of [
    [
      // The earlier line without a format, which Scriptorium's own
      // validator still posts.
      {
        status: "approved",
        revision: "sha256:0",
        label: "ready-for-agent",
        reviewer: "owner",
        reviewEventId: "42",
        sourceInvalidation: null,
      },
      /^is refused: the latest contract result from @github-actions\[bot\] has no format version, and this factory reads only repo-canon\/issue-contract-state\/v1, repo-canon\/issue-contract-state\/v2, repo-canon\/issue-contract-state\/v3, repo-canon\/issue-contract-state\/v4 and repo-canon\/issue-contract-state\/v5; update the factory or the repository's issue-contract validator so they share a result format$/,
    ],
    [
      resultState({ format: "repo-canon/issue-contract-state/v6" }),
      /has format repo-canon\/issue-contract-state\/v6, and this factory reads only repo-canon\/issue-contract-state\/v1/,
    ],
    ['{"format":', /result from @github-actions\[bot\] is unreadable/],
    ["null", /is unreadable/],
    ["[]", /is unreadable/],
  ] as const) {
    const issues = await resultIssues([briefComment, resultComment(state)]);
    assertHold(issues[0].contractHold, refused(reason), String(reason));
    assert.equal(
      readinessExclusion(issues[0], issues, policy)?.key,
      holdKeys.readiness,
    );
  }
});

test("a current result that does not approve the ready-label event holds with a hold comment", async () => {
  // The recorded result, which approves nothing.
  assertHold(
    await held([
      briefComment,
      resultComment(
        recordedLine.slice(
          "<!-- repo-canon:issue-contract-state ".length,
          -" -->".length,
        ),
      ),
    ]),
    refused(
      /^is refused: the validator's latest contract result, awaiting-review, does not approve the current ready-for-agent event; review the current contract, then remove and re-apply ready-for-agent/,
    ),
  );
  for (const fields of [
    { status: "needs-attention" },
    { status: "no-contract" },
    { label: "ready-for-human" },
    { reviewEventId: "40" },
    { reviewEventId: 42 },
    { reviewEventId: "opened:1" },
  ])
    assertHold(
      await held([briefComment, resultComment(resultState(fields))]),
      refused(/does not approve the current ready-for-agent event/),
      JSON.stringify(fields),
    );
  // A pseudo-ID names no event the read can show, so a missing event keeps
  // the ordinary refusal instead of waiting.
  const opened = await resultIssues(
    [briefComment, resultComment(resultState({ reviewEventId: "opened:1" }))],
    { missingReady: true },
  );
  assert.equal(opened[0].contractHold, null);
  assert.match(
    readinessExclusion(opened[0], opened, policy)?.reason ?? "",
    /is refused: no event applying ready-for-agent was found/,
  );
  // An approval of a visible older application is not evidence of a missing re-add.
  assertHold(
    await held([briefComment, resultComment()], {
      events: [labeled(43, user("owner"), "2026-10-05T00:00:00Z")],
    }),
    refused(/does not approve the current ready-for-agent event/),
  );
  // The latest marked comment by the author is the result, not an earlier
  // approval.
  assertHold(
    await held([
      briefComment,
      resultComment(),
      resultComment(resultState({ status: "awaiting-review" }), {
        id: 12,
        nodeId: "IC_12",
      }),
    ]),
    refused(/, awaiting-review, does not approve/),
  );
});

test("a result older than a comment, edit, deletion or label change waits for the validator's next result", async () => {
  const waits = {
    reason:
      /^waits: the issue changed after the validator's latest contract result at 2026-10-05T00:00:01Z; the validator's next result decides it$/,
    waiting: true,
  };
  const comment = {
    ...briefComment,
    id: 12,
    nodeId: "IC_12",
    body: "A question.",
    createdAt: later,
    updatedAt: later,
  };
  const removed = (id: number, label: string, at = later) => ({
    ...labeled(id, user("owner"), at, label),
    event: "unlabeled",
  });
  for (const [name, comments, options] of [
    ["a newer comment", [briefComment, resultComment(), comment], {}],
    [
      "an older comment edited since",
      [
        briefComment,
        resultComment(),
        { ...comment, createdAt: "2026-10-04T00:00:00Z" },
      ],
      {},
    ],
    [
      "a newer Brief edit",
      [{ ...briefComment, updatedAt: later }, resultComment()],
      {},
    ],
    ["a newer deletion", [briefComment, resultComment()], { deletion: later }],
    [
      "a newer body edit",
      [briefComment, resultComment()],
      { details: { lastEditedAt: later } },
    ],
    [
      "a removed category label",
      [briefComment, resultComment()],
      { events: [removed(44, "bug")] },
    ],
    [
      "re-applied readiness",
      [briefComment, resultComment()],
      {
        events: [removed(44, labels.ready), labeled(45, user("owner"), later)],
      },
    ],
    [
      "a model label",
      [briefComment, resultComment()],
      { events: [labeled(44, user("owner"), later, "model:gpt-5.5")] },
    ],
  ] as const) {
    const issues = await resultIssues([...comments], options);
    assertHold(issues[0].contractHold, waits, name);
    // A wait is log-only: it has no hold comment.
    assert.equal(
      readinessExclusion(issues[0], issues, policy)?.key,
      undefined,
      name,
    );
  }
  // The validator writes its result after its own label writes, so a change
  // in the result's second is not newer.
  assert.equal(
    await held(
      [
        briefComment,
        resultComment(),
        { ...comment, updatedAt: "2026-10-05T00:00:01Z" },
      ],
      {
        events: [removed(43, "needs-triage", "2026-10-05T00:00:01Z")],
      },
    ),
    null,
  );
});

test("a triaged request whose body is edited after readiness runs once the validator posts a newer approving result", async () => {
  const edited = { details: { lastEditedAt: later } };
  assert.equal(
    (await held([briefComment, resultComment()], edited))?.waiting,
    true,
  );
  assert.equal(
    await held(
      [
        briefComment,
        resultComment(undefined, { updatedAt: "2026-10-07T00:00:00Z" }),
      ],
      edited,
    ),
    null,
  );
  // A removed category's newer result needs attention and approves nothing.
  assertHold(
    await held(
      [
        briefComment,
        resultComment(resultState({ status: "needs-attention" }), {
          updatedAt: "2026-10-07T00:00:00Z",
        }),
      ],
      {
        events: [
          {
            ...labeled(44, user("owner"), later, "bug"),
            event: "unlabeled",
          },
        ],
      },
    ),
    refused(/, needs-attention, does not approve/),
  );
});

test("the factory's own hold comments and configured label writes do not make the result stale", async () => {
  const hold = (body: string, at = later): Comment => ({
    ...briefComment,
    id: 13,
    nodeId: "IC_13",
    author: { login: "factory[bot]", bot: true },
    body,
    createdAt: at,
    updatedAt: at,
  });
  const factoryLabels = [
    labeled(44, { login: "factory[bot]", type: "Bot" }, later, labels.running),
    {
      ...labeled(
        45,
        { login: "factory[bot]", type: "Bot" },
        later,
        labels.paused,
      ),
      event: "unlabeled",
    },
    labeled(46, user("owner"), later, labels.failed),
    labeled(47, user("owner"), later, labels.needsInput),
  ];
  for (const comment of [
    hold(
      "<!-- scriptorium:hold:readiness -->\nThe factory is holding this issue: its readiness is refused: a reason.",
    ),
    hold(
      "<!-- scriptorium:hold:model-label -->\nResolved: this reason no longer holds the issue.",
    ),
  ])
    assert.equal(
      await held([briefComment, resultComment(), comment], {
        events: factoryLabels,
      }),
      null,
    );
  // Anything else under a hold marker is a change the validator evaluates.
  for (const body of [
    "<!-- scriptorium:hold:readiness -->\nThe factory is holding this issue: a reason.\n\n## Agent Brief",
    "<!-- scriptorium:hold:readiness -->\n## Agent Brief",
    "Note\n<!-- scriptorium:hold:readiness -->\nResolved: this reason no longer holds the issue.",
  ])
    assert.equal(
      (await held([briefComment, resultComment(), hold(body)]))?.waiting,
      true,
      body,
    );
});

test("posting or editing the factory's run, action and hold comments never makes a ready issue wait on the validator", async () => {
  const factory = (id: number, body: string, bot = true): Comment => ({
    ...briefComment,
    id,
    nodeId: `IC_${id}`,
    author: bot
      ? { login: "factory[bot]", bot: true }
      : { login: "owner", bot: false },
    body,
    createdAt: later,
    updatedAt: later,
  });
  const run = (id: number, bot?: boolean) =>
    factory(
      id,
      '**Factory run: in progress**\n\n- [ ] Implement: running\n<!-- scriptorium:run {"phases":{"implement":{"state":"running"}}} -->',
      bot,
    );
  const action = (id: number, bot?: boolean) =>
    factory(
      id,
      'The factory waits in `state:owner` for an answer. See [the run comment](https://github.com/acme/widgets/issues/1#issuecomment-13).\n<!-- scriptorium:action {"run":13,"occasion":"stop:a"} -->',
      bot,
    );
  const hold = factory(
    15,
    "<!-- scriptorium:hold:readiness -->\nThe factory is holding this issue: a reason.",
  );
  assert.equal(
    await held([briefComment, resultComment(), run(13), action(14), hold]),
    null,
  );
  // Every other comment, and anyone else's marked one, still waits.
  for (const comment of [
    run(13, false),
    action(14, false),
    factory(16, "A factory note without its marker."),
  ])
    assertHold(
      await held([briefComment, resultComment(), comment]),
      { reason: /^waits: the issue changed after/, waiting: true },
      comment.body,
    );
  // So do body edits, deletions and brief-source edits beside them.
  for (const [comments, options] of [
    [
      [briefComment, resultComment(), run(13)],
      { details: { lastEditedAt: later } },
    ],
    [[briefComment, resultComment(), run(13)], { deletion: later }],
    [[{ ...briefComment, updatedAt: later }, resultComment(), run(13)], {}],
  ] as const)
    assertHold(await held([...comments], options), {
      reason: /^waits: /,
      waiting: true,
    });
});

test("the contract source the result names must be present and unedited", async () => {
  const waits =
    /^waits: the issue changed after the validator's latest contract result/;
  for (const [name, comments, options] of [
    ["a deleted Brief", [resultComment()], {}],
    [
      "a Brief edited before the result",
      [{ ...briefComment, updatedAt: "2026-10-03T00:00:00Z" }, resultComment()],
      {},
    ],
    [
      "a body edited before the result",
      [
        resultComment(
          resultState({ source: { type: "issue-body", editedAt: null } }),
        ),
      ],
      { details: { lastEditedAt: "2026-10-04T00:00:00Z" } },
    ],
  ] as const)
    assertHold(
      await held([...comments], options),
      { reason: waits, waiting: true },
      name,
    );
  for (const source of [
    null,
    { type: "comment", id: 10, editedAt: briefComment.updatedAt },
    { type: "comment", id: "10" },
    { type: "pull-request", editedAt: null },
  ])
    assertHold(
      await held([briefComment, resultComment(resultState({ source }))]),
      refused(/names no readable contract source/),
      JSON.stringify(source),
    );
});

test("the host's role policy still applies to an approved result, naming the refused role", async () => {
  const issues = await resultIssues([briefComment, resultComment()], {
    role: "write",
  });
  assert.equal(issues[0].contractHold, null);
  const exclusion = readinessExclusion(issues[0], issues, policy);
  assert.match(
    exclusion!.reason,
    /ready-for-agent was applied by @owner, whose repository role write is not authorized/,
  );
  assert.equal(exclusion!.key, holdKeys.readiness);
});

test("unreadable comments or deletion history wait with an actionable reason", async () => {
  for (const [comments, deletion] of [
    [502, null],
    [[briefComment, resultComment()], 502],
  ] as const)
    assertHold(
      await held(typeof comments === "number" ? comments : [...comments], {
        deletion,
      }),
      {
        reason:
          /^waits: the issue-contract validator's result or trusted history\/mode could not be read this pass; restore access and retry$/,
        waiting: true,
      },
    );
});

// A comment GitHub's REST API created on the issue.
const created = (issue: number) => ({
  status: 201,
  data: {
    id: 1,
    node_id: "IC_1",
    html_url: `https://github.com/acme/widgets/issues/${issue}#issuecomment-1`,
    user: user("factory"),
    body: "comment",
    created_at: "2026-10-09T12:00:00Z",
    updated_at: "2026-10-09T12:00:00Z",
  },
});

test("open issues reach the core with their readiness, links and times, and without their bodies", async () => {
  const children = [
    reference("acme/widgets", 2),
    reference("acme/gadgets", 6, "CLOSED"),
  ];
  const { connection, requests } = github((request) => {
    if (request === "FactorySubIssueInventory")
      return {
        status: 200,
        data: { data: { repository: { issue: inventoryPage(2, children) } } },
      };
    if (request === "PosternSubIssueLinkAdditions")
      return {
        status: 200,
        data: {
          data: {
            repository: {
              issue: {
                timelineItems: page([
                  {
                    createdAt: "2026-10-03T00:00:00Z",
                    actor: { __typename: "User", login: "casey" },
                    subIssue: reference("Acme/Widgets", 2),
                  },
                  {
                    createdAt: "2026-10-06T00:00:00Z",
                    actor: { __typename: "User", login: "owner" },
                    subIssue: reference("acme/gadgets", 6, "CLOSED"),
                  },
                  {
                    createdAt: "2026-10-07T00:00:00Z",
                    actor: { __typename: "User", login: "casey" },
                    subIssue: reference("acme/widgets", 2),
                  },
                  {
                    createdAt: "2026-10-07T12:00:00Z",
                    actor: null,
                    subIssue: null,
                  },
                  {
                    createdAt: "2026-10-08T00:00:00Z",
                    actor: { __typename: "Bot", login: "release-bot[bot]" },
                    subIssue: null,
                  },
                  {
                    createdAt: "2026-10-09T00:00:00Z",
                    actor: { __typename: "User", login: "morgan" },
                    subIssue: null,
                  },
                ]),
              },
            },
          },
        },
      };
    if (request === "PosternIssues")
      return {
        status: 200,
        data: {
          data: {
            repository: {
              issues: page([
                issueNode(1, {
                  lastEditedAt: "2026-10-02T00:00:00Z",
                  subIssues: page(children),
                  timelineItems: {
                    nodes: [{ createdAt: "2026-10-03T00:00:00Z" }],
                  },
                }),
                issueNode(2, {
                  parent: reference("Acme/Widgets", 1),
                  blockedBy: page([
                    reference("acme/widgets", 3, "CLOSED"),
                    reference("acme/gadgets", 7),
                  ]),
                }),
                issueNode(3, { labels: page([]) }),
                issueNode(4),
                issueNode(5),
                issueNode(8),
                issueNode(9),
              ]),
            },
          },
        },
      };
    const events = {
      1: [
        labeled(1, user("owner"), "2026-10-01T00:00:00Z"),
        {
          id: 2,
          event: "unlabeled",
          label: { name: labels.ready },
          actor: user("owner"),
          created_at: "2026-10-04T00:00:00Z",
        },
        labeled(3, user("owner"), "2026-10-05T00:00:00Z"),
        labeled(4, user("casey"), "2026-10-06T00:00:00Z", "question"),
      ],
      2: [labeled(5, user("casey"), "2026-10-05T00:00:00Z")],
      4: [
        labeled(
          6,
          { login: "release-bot[bot]", type: "Bot" },
          "2026-10-05T00:00:00Z",
        ),
      ],
      5: [labeled(7, null, "2026-10-05T00:00:00Z")],
      8: [labeled(8, user("morgan"), "2026-10-05T00:00:00Z")],
      9: [
        {
          id: 9,
          event: "commented",
          actor: user("owner"),
          created_at: "2026-10-05T00:00:00Z",
        },
      ],
    } as Record<string, unknown[]>;
    const issue = /^GET \/repos\/acme\/widgets\/issues\/(\d+)\/events$/.exec(
      request,
    );
    if (issue) return { status: 200, data: events[issue[1]] };
    // Each ready issue's current result approves its readiness.
    const commented =
      /^GET \/repos\/acme\/widgets\/issues\/(\d+)\/comments$/.exec(request);
    if (commented) {
      if (commented[1] === "9") return { status: 200, data: [] };
      const [eventId, editedAt] = (
        {
          1: [3, "2026-10-02T00:00:00Z"],
          2: [5, null],
          4: [6, null],
          5: [7, null],
          8: [8, null],
        } as Record<string, [number, string | null]>
      )[commented[1]];
      return {
        status: 200,
        data: [
          restComment(
            resultComment(
              resultState({
                source: { type: "issue-body", editedAt },
                reviewEventId: String(eventId),
              }),
              { updatedAt: "2026-10-10T00:00:00Z" },
            ),
          ),
        ],
      };
    }
    if (request === "FactoryCommentDeletions")
      return {
        status: 200,
        data: {
          data: { repository: { issue: { timelineItems: { nodes: [] } } } },
        },
      };
    const role = /\/collaborators\/(\w+)\/permission$/.exec(request);
    if (role?.[1] === "owner")
      return { status: 200, data: { permission: "admin", role_name: "admin" } };
    if (role?.[1] === "casey")
      return { status: 200, data: { permission: "none", role_name: "" } };
    if (role?.[1] === "morgan")
      return { status: 502, data: { message: "Server Error" } };
  });
  const issues = await repositoryPlatform(
    connection,
    configuration,
  ).readIssues();
  // Each keeps the title and link the platform returned.
  assert.deepEqual(issues, [
    {
      number: 1,
      title: "Issue 1",
      url: "https://github.com/acme/widgets/issues/1",
      createdAt: "2026-10-01T00:00:00Z",
      labels: [labels.ready],
      ready: {
        at: "2026-10-05T00:00:00Z",
        actor: { kind: "user", login: "owner", role: "admin" },
      },
      editedAt: "2026-10-02T00:00:00Z",
      contractHold: null,
      nativeParent: null,
      latestLink: { ticket: null, at: "2026-10-03T00:00:00Z" },
      linkAdditions: [
        {
          ticket: 2,
          at: "2026-10-03T00:00:00Z",
          actor: { kind: "user", login: "casey", role: null },
        },
        {
          ticket: "acme/gadgets#6",
          at: "2026-10-06T00:00:00Z",
          actor: { kind: "user", login: "owner", role: "admin" },
        },
        {
          ticket: 2,
          at: "2026-10-07T00:00:00Z",
          actor: { kind: "user", login: "casey", role: null },
        },
        {
          ticket: null,
          at: "2026-10-07T12:00:00Z",
          actor: { kind: "unknown" },
        },
        {
          ticket: null,
          at: "2026-10-08T00:00:00Z",
          actor: { kind: "bot", login: "release-bot[bot]" },
        },
        {
          ticket: null,
          at: "2026-10-09T00:00:00Z",
          actor: { kind: "unreadable", login: "morgan" },
        },
      ],
      subIssues: [
        { number: 2, state: "open" },
        { number: "acme/gadgets#6", state: "closed" },
      ],
      subIssuesComplete: true,
      blockedBy: [],
    },
    {
      number: 2,
      title: "Issue 2",
      url: "https://github.com/acme/widgets/issues/2",
      createdAt: "2026-10-01T00:00:00Z",
      labels: [labels.ready],
      ready: {
        at: "2026-10-05T00:00:00Z",
        actor: { kind: "user", login: "casey", role: null },
      },
      editedAt: null,
      contractHold: null,
      nativeParent: 1,
      nativeParentState: "open",
      latestLink: null,
      linkAdditions: null,
      subIssues: [],
      blockedBy: [
        { number: 3, state: "closed" },
        { number: "acme/gadgets#7", state: "open" },
      ],
    },
    ...[
      [3, [], null],
      [4, [labels.ready], { kind: "bot", login: "release-bot[bot]" }],
      [5, [labels.ready], { kind: "unknown" }],
      [8, [labels.ready], { kind: "unreadable", login: "morgan" }],
      [9, [labels.ready], undefined],
    ].map(([number, issueLabels, actor]) => ({
      number,
      title: `Issue ${number}`,
      url: `https://github.com/acme/widgets/issues/${number}`,
      createdAt: "2026-10-01T00:00:00Z",
      labels: issueLabels,
      ...(number === 9 && { contractUnreadable: true }),
      ready:
        actor === null || actor === undefined
          ? null
          : { at: "2026-10-05T00:00:00Z", actor },
      editedAt: null,
      contractHold: null,
      nativeParent: null,
      latestLink: null,
      linkAdditions: null,
      subIssues: [],
      blockedBy: [],
    })),
  ]);
  // Only ready issues' label changes and results are read, and each role
  // once.
  assert.deepEqual(
    requests.filter((request) => request !== "PosternIssues"),
    [
      "GET /repos/acme/widgets/issues/1/events",
      "GET /repos/acme/widgets/issues/1/comments",
      "FactoryCommentDeletions",
      "GET /repos/acme/widgets/collaborators/owner/permission",
      "FactorySubIssueInventory",
      "PosternSubIssueLinkAdditions",
      "GET /repos/acme/widgets/collaborators/casey/permission",
      "GET /repos/acme/widgets/collaborators/morgan/permission",
      "GET /repos/acme/widgets/issues/2/events",
      "GET /repos/acme/widgets/issues/2/comments",
      "FactoryCommentDeletions",
      "GET /repos/acme/widgets/issues/4/events",
      "GET /repos/acme/widgets/issues/4/comments",
      "FactoryCommentDeletions",
      "GET /repos/acme/widgets/issues/5/events",
      "GET /repos/acme/widgets/issues/5/comments",
      "FactoryCommentDeletions",
      "GET /repos/acme/widgets/issues/8/events",
      "GET /repos/acme/widgets/issues/8/comments",
      "FactoryCommentDeletions",
      "GET /repos/acme/widgets/issues/9/events",
      "GET /repos/acme/widgets/issues/9/comments",
      "FactoryCommentDeletions",
    ],
  );
});
test("link history distinguishes unsupported, empty, unknown-time and failed reads", async () => {
  const setup = () =>
    github((request) => {
      if (request === "PosternIssues")
        return {
          status: 200,
          data: {
            data: {
              repository: {
                issues: page([
                  issueNode(1, {
                    subIssues: page([reference("acme/widgets", 2)]),
                    timelineItems: {
                      nodes: [{ createdAt: "2026-10-06T00:00:00Z" }],
                    },
                  }),
                ]),
              },
            },
          },
        };
      if (request.endsWith("/events"))
        return {
          status: 200,
          data: [labeled(1, user("owner"), "2026-10-05T00:00:00Z")],
        };
      if (request.endsWith("/permission"))
        return {
          status: 200,
          data: { permission: "admin", role_name: "admin" },
        };
    }).connection;
  const unsupported = setup();
  const { subIssueLinkAdditions: _history, ...capabilities } =
    unsupported.issueTracker.capabilities;
  const legacy = repositoryPlatform(
    {
      ...unsupported,
      issueTracker: { ...unsupported.issueTracker, capabilities },
    },
    configuration,
  );
  const [fallback] = await legacy.readIssues();
  assert.equal(fallback.linkAdditions, null);
  assert.deepEqual(fallback.latestLink, {
    ticket: null,
    at: "2026-10-06T00:00:00Z",
  });

  const original = setup();
  const connection = {
    ...original,
    issueTracker: { ...original.issueTracker },
  };
  connection.issueTracker.subIssueLinkAdditions = async () => [];
  assert.deepEqual(
    (await repositoryPlatform(connection, configuration).readIssues())[0]
      .linkAdditions,
    [],
  );
  connection.issueTracker.subIssueLinkAdditions = async () => [
    { subIssue: null, actor: null, time: null },
  ];
  assert.deepEqual(
    (await repositoryPlatform(connection, configuration).readIssues())[0]
      .linkAdditions,
    [{ ticket: null, actor: { kind: "unknown" }, at: null }],
  );
  connection.issueTracker.subIssueLinkAdditions = async () => {
    throw new PlatformError("unavailable", "history unavailable");
  };
  await assert.rejects(
    repositoryPlatform(connection, configuration).readIssues(),
    {
      reason: "unavailable",
    },
  );
});

test("existing state labels are left as they are, and another refusal fails the pass", async () => {
  const known = new Set([labels.running, labels.paused, labels.failed]);
  const label = (name: string) => ({ name, color: "000000", description: "" });
  let forbidden = false;
  const api = github((request, body) => {
    if (request.startsWith("GET"))
      return { status: 200, data: [...known].map(label) };
    if (forbidden)
      return {
        status: 403,
        data: { message: "Resource not accessible by integration" },
      };
    if (known.has(body.name))
      return { status: 422, data: { errors: [{ code: "already_exists" }] } };
    known.add(body.name);
    return { status: 201, data: body };
  });
  const provision = (settings = configuration) =>
    repositoryPlatform(api.connection, settings).createStateLabels();
  await provision();
  assert.deepEqual(api.requests.splice(0), [
    "GET /repos/acme/widgets/labels",
    "POST /repos/acme/widgets/labels",
  ]);
  await provision();
  assert.deepEqual(api.requests.splice(0), ["GET /repos/acme/widgets/labels"]);

  known.delete(labels.paused);
  forbidden = true;
  await assert.rejects(provision(), {
    name: "PlatformError",
    reason: "forbidden",
  });
  assert.ok(!known.has(labels.paused));
  forbidden = false;
  await provision();
  assert.ok(known.has(labels.paused));
  await provision({
    ...configuration,
    labels: { ...labels, running: "worker:running" },
  });
  assert.ok(known.has("worker:running"));
});

test("removing a label the issue lacks succeeds, and a new state label is added before old ones are removed", async () => {
  const { connection, requests } = github((request) =>
    request.endsWith("/comments")
      ? created(4)
      : request.endsWith("factory%3Apaused")
        ? { status: 404, data: { message: "Label does not exist" } }
        : { status: 200, data: [] },
  );
  await repositoryPlatform(connection, configuration).transition(4, "fail");
  assert.deepEqual(requests, [
    "POST /repos/acme/widgets/issues/4/labels",
    "DELETE /repos/acme/widgets/issues/4/labels/factory%3Arunning",
    "DELETE /repos/acme/widgets/issues/4/labels/factory%3Apaused",
  ]);
});

test("releasing an observed issue removes only the claim labels still present", async () => {
  const { connection, requests } = github(() => ({ status: 204 }));
  await repositoryPlatform(connection, configuration).transition(4, "release", [
    labels.paused,
  ]);
  for (let pass = 0; pass < 2; pass++)
    await repositoryPlatform(connection, configuration).transition(
      4,
      "release",
      [labels.needsInput],
    );
  assert.deepEqual(requests, [
    "DELETE /repos/acme/widgets/issues/4/labels/factory%3Apaused",
  ]);
});

test("a failure mentions the repository's owner, read once through GraphQL, only when the owner is a user", async () => {
  for (const [typename, mentioned] of [
    ["User", "**@acme** "],
    ["Organization", ""],
  ] as const) {
    const posted: string[] = [];
    const { connection, requests } = github((request, body) => {
      if (request === "FactoryRepositoryOwner") {
        assert.deepEqual(body.variables, { owner: "acme", name: "widgets" });
        return {
          status: 200,
          data: {
            data: {
              repository: { owner: { __typename: typename, login: "acme" } },
            },
          },
        };
      }
      if (request === "GET /repos/acme/widgets/issues/4/comments")
        return { status: 200, data: [] };
      if (request === "POST /repos/acme/widgets/issues/4/comments") {
        posted.push(body.body);
        return created(4);
      }
      return undefined;
    });
    const platform = repositoryPlatform(connection, configuration);
    for (const key of ["failed:a", "failed:b"])
      await platform.comments.write(
        4,
        {
          phase: "implement",
          facts: { state: "failed", reason: "no pull request" },
          final: true,
          mention: "maintainers",
        },
        { key, failed: labels.failed, reason: "no pull request" },
      );
    assert.equal(
      requests.filter((request) => request === "FactoryRepositoryOwner").length,
      1,
    );
    assert.ok(
      posted.some((body) =>
        body.startsWith(`❌ ${mentioned}The factory run failed`),
      ),
      `${typename}: ${posted.join("\n---\n")}`,
    );
  }
});

test("a closing issue gets its comment, then closes", async () => {
  const { connection, requests } = github((request) =>
    request.endsWith("/comments") ? created(1) : { status: 200, data: {} },
  );
  await repositoryPlatform(connection, configuration).close(1, [
    2,
    "acme/gadgets#6",
  ]);
  assert.deepEqual(requests, [
    "POST /repos/acme/widgets/issues/1/comments",
    "GET /repos/acme/widgets/issues/1",
    "PATCH /repos/acme/widgets/issues/1",
  ]);
});

test("a run's pull request is its repository's own, from a closing reference or its branch", async () => {
  const pull = (number: number, state: string, details = {}) => ({
    number,
    fullDatabaseId: String(2000 + number),
    id: `PR_${number}`,
    url: `https://github.com/acme/widgets/pull/${number}`,
    state,
    title: "Change",
    body: "",
    createdAt: "2026-10-09T12:00:00Z",
    author: { __typename: "Bot", login: "factory" },
    headRefName: "factory/issue-4",
    headRefOid: "a".repeat(40),
    baseRefName: "main",
    isCrossRepository: false,
    repository: { nameWithOwner: "acme/widgets" },
    ...details,
  });
  const answers = (closing: unknown[], branch: unknown[], viewerStatus = 200) =>
    github((request, body) => {
      if (request === "FactoryFilingAccount")
        return {
          status: viewerStatus,
          data:
            viewerStatus === 200
              ? { data: { viewer: { login: "factory", __typename: "Bot" } } }
              : { message: "Resource not accessible by integration" },
        };
      if (request === "FactoryPullRequestDraft")
        return {
          status: 200,
          data: { data: { repository: { pullRequest: { isDraft: true } } } },
        };
      if (request === "PosternClosingPullRequests") {
        assert.equal(body.variables.number, 4);
        return {
          status: 200,
          data: {
            data: {
              repository: {
                issue: { closedByPullRequestsReferences: page(closing) },
              },
            },
          },
        };
      }
      if (request === "PosternPullRequestsByHead") {
        assert.equal(body.variables.branch, "factory/issue-4");
        return {
          status: 200,
          data: { data: { repository: { pullRequests: page(branch) } } },
        };
      }
    });
  const observed = async (
    closing: unknown[],
    branch: unknown[],
    viewerStatus = 200,
  ) => {
    const { pullRequests: context, ...observation } = await repositoryPlatform(
      answers(closing, branch, viewerStatus).connection,
      configuration,
    ).pullRequestObservation(4);
    assert.ok(Array.isArray(context));
    return observation;
  };
  const candidate = {
    number: 2,
    headCommit: "a".repeat(40),
    headBranch: "factory/issue-4",
    baseBranch: "main",
    createdAt: "2026-10-09T12:00:00Z",
  };
  assert.deepEqual(
    await observed(
      [
        pull(1, "OPEN", {
          headRefName: "human",
          author: { __typename: "User", login: "person" },
        }),
      ],
      [pull(2, "OPEN")],
    ),
    { state: "open", ownedPullRequests: [2], mergeCandidate: candidate },
    "count owned PRs, not all closing candidates",
  );
  assert.deepEqual(
    await observed([pull(2, "OPEN")], [pull(2, "OPEN")]),
    { state: "open", ownedPullRequests: [2], mergeCandidate: candidate },
    "deduplicate candidates",
  );
  assert.deepEqual(
    await observed([pull(2, "OPEN", { headRefName: "other" })], []),
    {
      state: "open",
      ownedPullRequests: [2],
      mergeCandidate: { ...candidate, headBranch: "other" },
    },
    "verified factory author qualifies",
  );
  for (const author of ["person", "arbitrary[bot]"])
    assert.deepEqual(
      await observed(
        [
          pull(2, "OPEN", {
            headRefName: "other",
            author: { __typename: "Bot", login: author },
          }),
        ],
        [],
      ),
      { state: "open", ownedPullRequests: [] },
    );
  assert.deepEqual(
    await observed([], [pull(2, "OPEN"), pull(3, "OPEN")]),
    { state: "open", ownedPullRequests: [2, 3] },
    "two owned open PRs are ambiguous",
  );
  assert.deepEqual(
    await observed(
      [
        pull(1, "OPEN", {
          headRefName: "human",
          author: { __typename: "User", login: "person" },
        }),
      ],
      [pull(2, "OPEN")],
      403,
    ),
    { state: "open", ownedPullRequests: [2], mergeCandidate: candidate },
    "installation-token viewer failure preserves branch ownership",
  );
  assert.deepEqual(
    await observed([pull(2, "OPEN", { headRefName: "other" })], [], 403),
    { state: "open", ownedPullRequests: [] },
    "unreadable identity grants no author ownership",
  );
  assert.deepEqual(await observed([pull(2, "MERGED")], []), {
    state: "merged",
    ownedPullRequests: [],
    closesIssue: true,
  });
  assert.deepEqual(await observed([], [pull(2, "MERGED")]), {
    state: "merged",
    ownedPullRequests: [],
  });
  assert.deepEqual(
    await observed([pull(2, "MERGED", { isCrossRepository: true })], []),
    { state: "none", ownedPullRequests: [] },
  );
  const context = await repositoryPlatform(
    answers([], [pull(2, "CLOSED")]).connection,
    configuration,
  ).pullRequestObservation(4);
  assert.deepEqual(context.pullRequests, [
    {
      number: 2,
      headBranch: "factory/issue-4",
      headCommit: candidate.headCommit,
      state: "closed",
      createdAt: "2026-10-09T12:00:00Z",
    },
  ]);
  const earlier = await repositoryPlatform(
    answers([], [pull(2, "OPEN")]).connection,
    configuration,
  ).pullRequestObservation(4, "2026-10-09T12:00:01Z", true);
  assert.deepEqual(earlier, {
    state: "open",
    ownedPullRequests: [2],
    pullRequests: [
      {
        number: 2,
        headBranch: "factory/issue-4",
        headCommit: candidate.headCommit,
        state: "open",
        createdAt: "2026-10-09T12:00:00Z",
      },
    ],
    mergeCandidate: { ...candidate, draft: true },
  });
  const authored = await repositoryPlatform(
    answers([pull(2, "OPEN", { headRefName: "other" })], []).connection,
    configuration,
  ).pullRequestObservation(4, "2026-10-09T12:00:01Z");
  assert.equal(authored.state, "open");
  assert.deepEqual(authored.ownedPullRequests, [2]);
  assert.deepEqual(authored.mergeCandidate, {
    ...candidate,
    headBranch: "other",
  });

  for (const [state, details, viewerStatus] of [
    ["CLOSED", {}, 200],
    ["MERGED", {}, 200],
    [
      "OPEN",
      { headRefName: "other", author: { __typename: "User", login: "person" } },
      200,
    ],
    ["OPEN", { headRefName: "other" }, 403],
    ["OPEN", { isCrossRepository: true }, 200],
  ] as const) {
    const excluded = await repositoryPlatform(
      answers([pull(2, state, details)], [], viewerStatus).connection,
      configuration,
    ).pullRequestObservation(4, "2026-10-09T12:00:01Z");
    assert.deepEqual(excluded, {
      state: "none",
      ownedPullRequests: [],
      pullRequests: [],
    });
  }
  const ambiguous = await repositoryPlatform(
    answers([], [pull(2, "OPEN"), pull(3, "OPEN")]).connection,
    configuration,
  ).pullRequestObservation(4, "2026-10-09T12:00:01Z");
  assert.equal(ambiguous.state, "open");
  assert.deepEqual(ambiguous.ownedPullRequests, [2, 3]);
  assert.equal(ambiguous.mergeCandidate, undefined);
  assert.equal(context.state, "closed");
});

test("closed claims include needs-input-only issues across every page with configured labels", async () => {
  const configured = {
    ...labels,
    running: "worker:active",
    paused: "worker:paused",
    needsInput: "worker:question",
  };
  const { connection } = github((request, body) => {
    assert.equal(request, "PosternIssues");
    assert.deepEqual(body.variables.states, ["CLOSED"]);
    const numbers = {
      [configured.running]: [3, 4],
      [configured.paused]: [4, 5],
      [configured.needsInput]: [6, 7],
    }[body.variables.labels[0] as string]!;
    const nodes = numbers.map((number) =>
      issueNode(number, { state: "CLOSED" }),
    );
    // Each label's first page holds one issue, and its second the next.
    return {
      status: 200,
      data: {
        data: {
          repository: {
            issues:
              body.variables.after === null
                ? {
                    nodes: [nodes[0]],
                    pageInfo: { hasNextPage: true, endCursor: "next" },
                  }
                : page([nodes[1]]),
          },
        },
      },
    };
  });
  assert.deepEqual(
    await repositoryPlatform(connection, {
      labels: configured,
      contractResult,
    }).readClosedClaims(),
    [3, 4, 5, 6, 7],
  );
});

// A connection to one issue whose label writes succeed until the write
// numbered `failAt`, counting from 0, which fails.
function failing(issueLabels: string[], failAt: number) {
  const writes: string[] = [];
  const fail = () => {
    if (writes.length === failAt + 1)
      throw new PlatformError("unavailable", "GitHub answered with 502");
  };
  const issueTracker: Partial<IssueTracker> = {
    async addLabels(_number, names) {
      writes.push(`add ${names.join(" ")}`);
      fail();
      issueLabels.push(...names);
    },
    async removeLabel(_number, label) {
      writes.push(`remove ${label}`);
      fail();
      if (!issueLabels.includes(label))
        throw new PlatformError("notFound", "Label does not exist");
      issueLabels.splice(issueLabels.indexOf(label), 1);
    },
  };
  const connection = {
    repository: {
      platform: "github",
      host: "github.com",
      path: "acme/widgets",
    },
    issueTracker,
  } as unknown as ConnectionWithLinkAdditions;
  return { platform: repositoryPlatform(connection, configuration), writes };
}

test("a state transition that fails part way leaves its claimed issue a state label", async () => {
  const state = [labels.running, labels.paused, labels.failed];
  for (const [transition, before, after] of [
    ["fail", [labels.running], [labels.failed]],
    ["fail", [labels.paused], [labels.failed]],
    ["pause", [labels.running], [labels.paused]],
    ["unpause", [labels.paused], [labels.running]],
  ] as const) {
    const complete = failing([labels.ready, ...before], Infinity);
    await complete.platform.transition(4, transition);
    const steps = complete.writes.length;
    for (let failAt = 0; failAt < steps; failAt++) {
      const issueLabels = [labels.ready, ...before];
      const { platform, writes } = failing(issueLabels, failAt);
      await assert.rejects(platform.transition(4, transition), {
        reason: "unavailable",
      });
      assert.ok(
        issueLabels.some((label) => state.includes(label)),
        `${transition} from ${before} failing at ${writes.at(-1)} keeps a state label: ${issueLabels}`,
      );
    }
    const issueLabels = [labels.ready, ...before];
    await failing(issueLabels, Infinity).platform.transition(4, transition);
    assert.deepEqual(issueLabels, [labels.ready, ...after], transition);
  }
});

test("closed-issue cleanup preserves unrelated labels and can resume after any failed removal", async () => {
  const unrelated = [
    labels.ready,
    labels.failed,
    "model:gpt-6.1-sol",
    "factory:skip",
  ];
  for (const active of [
    [labels.running],
    [labels.needsInput],
    [labels.running, labels.needsInput, labels.paused],
    [labels.paused],
    [],
  ]) {
    for (let failAt = 0; failAt < 3; failAt++) {
      const issueLabels = [...unrelated, ...active];
      await assert.rejects(
        failing(issueLabels, failAt).platform.transition(4, "closed"),
        {
          reason: "unavailable",
        },
      );
      const recovered = failing(issueLabels, Infinity).platform;
      await recovered.transition(4, "closed");
      await recovered.transition(4, "closed");
      assert.deepEqual(issueLabels, unrelated);
    }
  }
});

test("release holds read all open labelled PR numbers through authenticated pages", async () => {
  const { connection, requests } = github((request, body) => {
    assert.equal(request, "FactoryReleaseHold");
    assert.deepEqual(body.variables, {
      owner: "acme",
      name: "widgets",
      label: "release-hold",
      after: requests.length === 1 ? null : "next",
    });
    assert.match(body.query, /states: OPEN/);
    assert.match(body.query, /labels: \[\$label\]/);
    return {
      status: 200,
      data: {
        data: {
          repository: {
            pullRequests: {
              totalCount: 2,
              nodes: [{ number: requests.length === 1 ? 40 : 41 }],
              pageInfo: {
                hasNextPage: requests.length === 1,
                endCursor: requests.length === 1 ? "next" : null,
              },
            },
          },
        },
      },
    };
  });
  assert.deepEqual(
    await repositoryPlatform(connection, configuration).readReleaseHold(),
    [],
  );
  assert.equal(requests.length, 0);
  assert.deepEqual(
    await repositoryPlatform(connection, {
      labels: {
        ...labels,
        releaseHold: "release-hold",
      },
      contractResult,
    }).readReleaseHold(),
    [40, 41],
  );
});

test("unreadable or incomplete release holds never imply no hold", async () => {
  for (const response of [
    { status: 503, data: {} },
    { status: 200, data: { errors: [{ message: "unavailable" }] } },
    { status: 200, data: { data: { repository: null } } },
    ...[
      { totalCount: 1, nodes: [], pageInfo: { hasNextPage: false } },
      {
        totalCount: 1,
        nodes: [{ number: "40" }],
        pageInfo: { hasNextPage: false },
      },
      {
        totalCount: 1,
        nodes: [{ number: 40 }],
        pageInfo: { hasNextPage: true, endCursor: null },
      },
    ].map((pullRequests) => ({
      status: 200,
      data: { data: { repository: { pullRequests } } },
    })),
  ]) {
    const { connection } = github(() => response);
    await assert.rejects(
      repositoryPlatform(connection, {
        labels: {
          ...labels,
          releaseHold: "release-hold",
        },
        contractResult,
      }).readReleaseHold(),
    );
  }
});

// An open skipped issue's closing references, as GitHub reports them.
const skippedIssuePage = (
  closedBy: Record<string, unknown>[],
  totalCount = closedBy.length,
) => ({
  status: 200,
  data: {
    data: {
      repository: {
        issues: {
          totalCount: 1,
          nodes: [
            {
              number: 7,
              closedByPullRequestsReferences: { totalCount, nodes: closedBy },
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  },
});

const closingPullRequest = (
  number: number,
  state = "OPEN",
  repository = "acme/widgets",
  isCrossRepository = false,
) => ({
  number,
  headRefName: "hand/fix-7",
  isCrossRepository,
  state,
  repository: { nameWithOwner: repository },
});

test("PR skip admission reads open and closed unmerged targets, with local branches, over every page", async () => {
  const { connection, requests } = github((request, body) => {
    if (request === "FactorySkippedIssues") {
      assert.match(
        body.query,
        /issues\(first: 100, after: \$after, states: OPEN/,
      );
      assert.match(
        body.query,
        /closedByPullRequestsReferences\(first: 100, includeClosedPrs: true\)/,
      );
      assert.equal(body.variables.label, "manual-delivery");
      return skippedIssuePage([
        closingPullRequest(50),
        closingPullRequest(51, "MERGED"),
        closingPullRequest(52, "OPEN", "acme/gadgets"),
        closingPullRequest(53, "CLOSED", "ACME/Widgets", true),
      ]);
    }
    assert.equal(request, "FactorySkippedPullRequests");
    assert.match(body.query, /states: \[OPEN, CLOSED\]/);
    assert.match(
      body.query,
      /nodes \{ number headRefName isCrossRepository \}/,
    );
    assert.equal(body.variables.label, "manual-delivery");
    const after = body.variables.after;
    assert.ok(after === null || after === "page-2");
    return {
      status: 200,
      data: {
        data: {
          repository: {
            pullRequests: {
              totalCount: 2,
              nodes:
                after === null
                  ? [
                      {
                        number: 41,
                        headRefName: "factory/issue-4",
                        isCrossRepository: true,
                      },
                    ]
                  : [
                      {
                        number: 40,
                        headRefName: "factory/issue-4",
                        isCrossRepository: false,
                      },
                    ],
              pageInfo: {
                hasNextPage: after === null,
                endCursor: after === null ? "page-2" : null,
              },
            },
          },
        },
      },
    };
  });
  const platform = repositoryPlatform(connection, {
    ...configuration,
    labels: { ...labels, skip: "manual-delivery" },
  });
  // An open issue carrying skip excludes its run branch and its unmerged
  // closing PRs from this repository, which name that issue.
  assert.deepEqual(await platform.readSkippedPullRequests(), [
    { number: 40, headBranch: "factory/issue-4" },
    { number: 41 },
    { headBranch: "factory/issue-7", issue: 7 },
    { number: 50, headBranch: "hand/fix-7", issue: 7 },
    { number: 53, issue: 7 },
  ]);
  assert.deepEqual(requests, [
    "FactorySkippedPullRequests",
    "FactorySkippedPullRequests",
    "FactorySkippedIssues",
  ]);
});

test("an incomplete closing-reference set makes the skip inventory unreadable", async () => {
  for (const page of [
    skippedIssuePage([closingPullRequest(50)], 101),
    skippedIssuePage([{ ...closingPullRequest(50), repository: undefined }]),
  ]) {
    const { connection } = github((request) =>
      request === "FactorySkippedIssues"
        ? page
        : {
            status: 200,
            data: {
              data: {
                repository: {
                  pullRequests: {
                    totalCount: 0,
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
    );
    await assert.rejects(
      repositoryPlatform(connection, {
        ...configuration,
        labels: { ...labels, skip: "manual-delivery" },
      }).readSkippedPullRequests(),
      { reason: "invalidResponse" },
    );
  }
});

test("a missing PR head makes the skip inventory unreadable", async () => {
  const { connection } = github(() => ({
    status: 200,
    data: {
      data: {
        repository: {
          pullRequests: {
            totalCount: 1,
            nodes: [{ number: 41, isCrossRepository: false }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  }));
  await assert.rejects(
    repositoryPlatform(connection, {
      ...configuration,
      labels: { ...labels, skip: "manual-delivery" },
    }).readSkippedPullRequests(),
    { reason: "invalidResponse" },
  );
});

test("a factory hold reads every open labelled issue and PR through authenticated pages", async () => {
  const answered: Record<string, number[][]> = {
    FactoryHoldIssues: [[12], [7, 30]],
    FactoryHoldPullRequests: [[30, 41]],
  };
  const { connection, requests } = github((request, body) => {
    const pages = answered[request];
    assert.ok(pages, `no ${request} read`);
    const kind = request === "FactoryHoldIssues" ? "issues" : "pullRequests";
    assert.match(body.query, new RegExp(`${kind}\\(first: 100`));
    assert.match(body.query, /states: OPEN/);
    assert.match(body.query, /labels: \[\$label\]/);
    const index = requests.filter((name) => name === request).length - 1;
    assert.deepEqual(body.variables, {
      owner: "acme",
      name: "widgets",
      label: "factory:hold",
      after: index === 0 ? null : `next-${index}`,
    });
    const more = index < pages.length - 1;
    return {
      status: 200,
      data: {
        data: {
          repository: {
            [kind]: {
              totalCount: pages.flat().length,
              nodes: pages[index].map((number) => ({ number })),
              pageInfo: {
                hasNextPage: more,
                endCursor: more ? `next-${index + 1}` : null,
              },
            },
          },
        },
      },
    };
  });
  assert.deepEqual(
    await repositoryPlatform(connection, configuration).readHold(),
    [],
  );
  assert.equal(requests.length, 0);
  assert.deepEqual(
    await repositoryPlatform(connection, {
      labels: {
        ...labels,
        releaseHold: "release-hold",
        hold: "factory:hold",
      },
      contractResult,
    }).readHold(),
    [7, 12, 30, 41],
  );
  assert.deepEqual(requests, [
    "FactoryHoldIssues",
    "FactoryHoldIssues",
    "FactoryHoldPullRequests",
  ]);
});

test("an unreadable or incomplete factory hold never implies no hold", async () => {
  const valid = {
    totalCount: 0,
    nodes: [],
    pageInfo: { hasNextPage: false, endCursor: null },
  };
  for (const failing of ["FactoryHoldIssues", "FactoryHoldPullRequests"])
    for (const broken of [
      { status: 503, data: {} },
      { status: 200, data: { errors: [{ message: "unavailable" }] } },
      { status: 200, data: { data: { repository: null } } },
      ...[
        { totalCount: 1, nodes: [], pageInfo: { hasNextPage: false } },
        {
          totalCount: 1,
          nodes: [{ number: "40" }],
          pageInfo: { hasNextPage: false },
        },
        {
          totalCount: 1,
          nodes: [{ number: 40 }],
          pageInfo: { hasNextPage: true, endCursor: null },
        },
      ].map((connection) => ({
        status: 200,
        data: {
          data: {
            repository: {
              [failing === "FactoryHoldIssues" ? "issues" : "pullRequests"]:
                connection,
            },
          },
        },
      })),
    ]) {
      const { connection } = github((request) =>
        request === failing
          ? broken
          : {
              status: 200,
              data: {
                data: {
                  repository: {
                    [request === "FactoryHoldIssues"
                      ? "issues"
                      : "pullRequests"]: valid,
                  },
                },
              },
            },
      );
      await assert.rejects(
        repositoryPlatform(connection, {
          labels: {
            ...labels,
            hold: "factory:hold",
          },
          contractResult,
        }).readHold(),
      );
    }
});

// The factory's triage run applies readiness as its own account, which counts
// only when its triage result is the brief the validator approved.
const factoryAccount = "lz-scriptorium[bot]";
const triageResult = { marker: "scriptorium:run", author: factoryAccount };
const triageBrief = (body: string, login = factoryAccount): Comment => ({
  ...briefComment,
  author: { login, bot: login.endsWith("[bot]") },
  body: `> *This was generated by AI during triage.*\n\n## Agent Brief\n\n${body}`,
});

async function triagedIssue(
  brief: Comment,
  {
    applier = factoryAccount,
    triage = triageResult as typeof triageResult | null,
    triaging = true,
    events = [] as unknown[],
  } = {},
) {
  const { connection } = github((request) => {
    if (request === "FactoryCommentDeletions")
      return {
        status: 200,
        data: {
          data: { repository: { issue: { timelineItems: { nodes: [] } } } },
        },
      };
    if (request === "PosternIssues")
      return {
        status: 200,
        data: {
          data: {
            repository: {
              issues: page([
                issueNode(1, { labels: page([{ name: labels.ready }]) }),
              ]),
            },
          },
        },
      };
    if (request.endsWith("/events"))
      return {
        status: 200,
        data: [
          labeled(
            42,
            {
              login: applier,
              type: applier.endsWith("[bot]") ? "Bot" : "User",
            },
            "2026-10-05T00:00:00Z",
          ),
          ...events,
        ],
      };
    if (request.endsWith("/permission"))
      return { status: 200, data: { permission: "admin", role_name: "admin" } };
    if (request.endsWith("/comments"))
      return {
        status: 200,
        data: [brief, resultComment()].map(restComment),
      };
  });
  const [issue] = await repositoryPlatform(connection, {
    labels,
    contractResult,
    ...(triage && { triageResult: triage }),
    ...(triaging && {
      runKinds: { triage: { skill: "triage", arguments: "#{issue}" } },
    }),
  }).readIssues();
  return { issue, hold: readinessExclusion(issue, [issue], policy) };
}

test("readiness the factory's triage run applied counts when its result is the approved brief", async () => {
  const backed = await triagedIssue(
    triageBrief('Brief.\n\n<!-- scriptorium:run {"run":"triage-7"} -->'),
  );
  assert.equal(backed.issue.ready?.triage, true);
  assert.equal(backed.hold, null);
});

test("false or stale triage evidence grants no readiness", async () => {
  const marked = 'Brief.\n\n<!-- scriptorium:run {"run":"triage-7"} -->';
  for (const [name, brief, options] of [
    ["no triage result configured", triageBrief(marked), { triage: null }],
    ["triage turned off", triageBrief(marked), { triaging: false }],
    ["a brief by another account", triageBrief(marked, "owner"), {}],
    ["another bot's readiness", triageBrief(marked), { applier: "other[bot]" }],
    [
      "another marker",
      triageBrief('<!-- other:run {"run":"triage-7"} -->'),
      {},
    ],
    ["no run named", triageBrief("<!-- scriptorium:run {} -->"), {}],
    [
      "two runs named",
      triageBrief(`${marked}\n<!-- scriptorium:run {"run":"triage-8"} -->`),
      {},
    ],
  ] as const) {
    const { issue, hold } = await triagedIssue(brief, options);
    assert.equal(issue.ready?.triage, undefined, name);
    assertHold(hold, refused(/bot or app, which never authorizes/), name);
  }
  // A change after the validator's result waits for its next one.
  const { issue, hold } = await triagedIssue(triageBrief(marked), {
    events: [labeled(43, user("owner"), later, "bug")],
  });
  assert.equal(issue.ready?.triage, true);
  assertHold(hold, { reason: /waits: the issue changed/, waiting: true });
});

test("a triage label's latest application reaches the core with its actor", async () => {
  const { connection } = github((request) => {
    if (request === "PosternIssues")
      return {
        status: 200,
        data: {
          data: {
            repository: {
              issues: page([
                issueNode(3, { labels: page([{ name: "state:triage" }]) }),
              ]),
            },
          },
        },
      };
    if (request.endsWith("/events"))
      return {
        status: 200,
        data: [
          labeled(50, user("owner"), "2026-10-04T00:00:00Z", "state:triage"),
          labeled(51, user("casey"), "2026-10-05T00:00:00Z", "state:triage"),
        ],
      };
    if (request.endsWith("/permission"))
      return { status: 200, data: { permission: "read", role_name: "read" } };
  });
  const [issue] = await repositoryPlatform(connection, {
    labels: { ...labels, triage: "state:triage" },
    contractResult,
  }).readIssues();
  assert.deepEqual(issue.triage, {
    at: "2026-10-05T00:00:00Z",
    actor: { kind: "user", login: "casey", role: "read" },
  });
  assert.equal(issue.ready, null);
});

test("a review's draft state and the gated PRs are read through authenticated GraphQL", async () => {
  const { connection, requests } = github((request, body) => {
    if (request === "FactoryPullRequestDraft") {
      assert.deepEqual(body.variables, {
        owner: "acme",
        name: "widgets",
        number: 42,
      });
      return {
        status: 200,
        data: { data: { repository: { pullRequest: { isDraft: true } } } },
      };
    }
    if (request === "FactoryGatedPullRequests")
      return {
        status: 200,
        data: {
          data: {
            repository: {
              pullRequests: {
                totalCount: 1,
                nodes: [
                  { number: body.variables.label === "gate:a" ? 42 : 43 },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      };
  });
  const platform = repositoryPlatform(connection, {
    labels: { ...labels, ownerReview: "gate:a", majorRelease: "gate:b" },
    contractResult,
  });
  assert.deepEqual(await platform.readGated(), [42, 43]);
  assert.deepEqual(requests, [
    "FactoryGatedPullRequests",
    "FactoryGatedPullRequests",
  ]);
  const broken = repositoryPlatform(
    github(() => ({ status: 200, data: { data: { repository: null } } }))
      .connection,
    { labels: { ...labels, ownerReview: "gate:a" }, contractResult },
  );
  await assert.rejects(broken.readGated(), { reason: "invalidResponse" });
});

test("reporter replies use the issue author and comment creation time, ignoring other authors and edits", async () => {
  const comments = [
    {
      id: 1,
      author: { login: "REPORTER", bot: false },
      body: "facts",
      createdAt: "2026-10-06T00:00:00Z",
      updatedAt: "2026-10-06T00:00:00Z",
      nodeId: "IC_1",
      url: "https://github.com/acme/widgets/issues/3#issuecomment-1",
    },
    {
      id: 2,
      author: { login: "other", bot: false },
      body: "noise",
      createdAt: "2026-10-07T00:00:00Z",
      updatedAt: "2026-10-07T00:00:00Z",
      nodeId: "IC_1",
      url: "https://github.com/acme/widgets/issues/3#issuecomment-1",
    },
    {
      id: 3,
      author: { login: "reporter", bot: false },
      body: "old edited",
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-08T00:00:00Z",
      nodeId: "IC_1",
      url: "https://github.com/acme/widgets/issues/3#issuecomment-1",
    },
  ];
  const { connection } = github((request) => {
    if (request === "PosternIssues")
      return {
        status: 200,
        data: {
          data: {
            repository: {
              issues: page([
                issueNode(3, {
                  author: { __typename: "User", login: "reporter" },
                  labels: page([{ name: "state:reporter" }]),
                  body: '<!-- scriptorium:filing-run {"run":"r1"} -->',
                }),
              ]),
            },
          },
        },
      };
    if (request.endsWith("/events"))
      return {
        status: 200,
        data: [
          labeled(51, user("owner"), "2026-10-05T00:00:00Z", "state:reporter"),
        ],
      };
    if (request.endsWith("/comments"))
      return { status: 200, data: comments.map(restComment) };
    if (request.endsWith("/owner/permission"))
      return { status: 200, data: { permission: "admin", role_name: "admin" } };
    if (request.endsWith("/reporter/permission"))
      return { status: 200, data: { permission: "read", role_name: "read" } };
  });
  const platform = repositoryPlatform(connection, {
    labels: { ...labels, triage: "state:triage", reporter: "state:reporter" },
    contractResult,
  });
  let [issue] = await platform.readIssues();
  assert.deepEqual(issue.author, {
    kind: "user",
    login: "reporter",
    role: "read",
  });
  assert.equal(issue.authorReply, "2026-10-06T00:00:00Z");
  assert.equal(issue.reporter?.actor.kind, "user");
  assert.equal(issue.filingRun, "r1");
  comments.shift();
  [issue] = await platform.readIssues();
  assert.equal(issue.authorReply, null);
});

test("the filing identity is read with the supplied installation credential through GraphQL", async () => {
  const { connection, requests } = github((request) => {
    assert.equal(request, "FactoryFilingAccount");
    return {
      status: 200,
      data: { data: { viewer: { login: "factory[bot]" } } },
    };
  });
  assert.equal(
    await repositoryPlatform(connection, configuration).filingAccount(),
    "factory[bot]",
  );
  assert.deepEqual(requests, ["FactoryFilingAccount"]);
});

test("PR inventory includes every page and preserves labels, draft state, author roles and explicit targets", async () => {
  const prNode = (number: number) => ({
    number,
    fullDatabaseId: String(number),
    id: `PR_${number}`,
    url: `https://github.com/acme/widgets/pull/${number}`,
    state: "OPEN",
    title: "Decision",
    body: "The specification",
    createdAt: "2026-10-01T00:00:00Z",
    author: { __typename: "User", login: "owner" },
    headRefName: "grill/design",
    headRefOid: "a".repeat(40),
    baseRefName: "main",
    isCrossRepository: false,
    repository: { nameWithOwner: "acme/widgets" },
  });
  const { connection, requests } = github((request, body) => {
    if (request === "FactoryReviewPullRequests") {
      const first = body.variables.after === null;
      return {
        status: 200,
        data: {
          data: {
            repository: {
              pullRequests: {
                totalCount: 2,
                nodes: [
                  {
                    number: first ? 42 : 43,
                    isDraft: first,
                    labels: {
                      totalCount: 1,
                      nodes: [{ name: "gate:owner-review" }],
                    },
                  },
                ],
                pageInfo: {
                  hasNextPage: first,
                  endCursor: first ? "next" : null,
                },
              },
            },
          },
        },
      };
    }
    if (request === "PosternPullRequest")
      return {
        status: 200,
        data: {
          data: { repository: { pullRequest: prNode(body.variables.number) } },
        },
      };
    if (request.endsWith("/permission"))
      return { status: 200, data: { permission: "admin", role_name: "admin" } };
    if (request === "FactoryPullRequestDraft")
      return {
        status: 200,
        data: { data: { repository: { pullRequest: { isDraft: true } } } },
      };
    if (request === "PosternPullRequestsByHead")
      return {
        status: 200,
        data: { data: { repository: { pullRequests: page([]) } } },
      };
    if (request === "GET /user") return { status: 200, data: user("factory") };
  });
  const platform = repositoryPlatform(connection, configuration);
  const issues = await platform.readPullRequests(new Set());
  assert.deepEqual(
    issues.map((item) => [
      item.number,
      item.pullRequest?.draft,
      item.author,
      item.labels,
    ]),
    [
      [
        42,
        true,
        { kind: "user", login: "owner", role: "admin" },
        ["gate:owner-review"],
      ],
      [
        43,
        false,
        { kind: "user", login: "owner", role: "admin" },
        ["gate:owner-review"],
      ],
    ],
  );
  assert.equal(
    requests.filter((request) => request.endsWith("/permission")).length,
    1,
  );
  const observation = await platform.pullRequestObservation(
    42,
    "2026-10-09T00:00:00Z",
    true,
    42,
  );
  assert.equal(observation.state, "open");
  assert.equal(observation.mergeCandidate?.number, 42);
  assert.equal(observation.mergeCandidate?.draft, true);
  assert.deepEqual(observation.ownedPullRequests, [42]);
  assert.ok(!requests.includes("PosternClosingPullRequests"));
});

test("a ready PR returns to draft by its node ID, and a refused or unconfirmed conversion fails", async () => {
  const pullRequest = {
    number: 42,
    fullDatabaseId: "42",
    id: "PR_42",
    url: "https://github.com/acme/widgets/pull/42",
    state: "OPEN",
    title: "Decision",
    body: "The specification",
    createdAt: "2026-10-01T00:00:00Z",
    author: { __typename: "User", login: "owner" },
    headRefName: "grill/design",
    headRefOid: "a".repeat(40),
    baseRefName: "main",
    isCrossRepository: false,
    repository: { nameWithOwner: "acme/widgets" },
  };
  for (const converted of [
    { data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } },
    {
      data: { convertPullRequestToDraft: null },
      errors: [
        {
          type: "FORBIDDEN",
          message: "Resource not accessible by integration",
        },
      ],
    },
    {
      data: { convertPullRequestToDraft: { pullRequest: { isDraft: false } } },
    },
  ]) {
    const ids: string[] = [];
    const { connection, requests } = github((request, body) => {
      if (request === "PosternPullRequest")
        return {
          status: 200,
          data: { data: { repository: { pullRequest } } },
        };
      if (request === "FactoryPullRequestToDraft") {
        ids.push(body.variables.id);
        return { status: 200, data: converted };
      }
    });
    const conversion = repositoryPlatform(
      connection,
      configuration,
    ).returnToDraft(42);
    if (converted.data.convertPullRequestToDraft?.pullRequest.isDraft)
      await conversion;
    else await assert.rejects(conversion, { reason: "invalidResponse" });
    assert.deepEqual(requests, [
      "PosternPullRequest",
      "FactoryPullRequestToDraft",
    ]);
    assert.deepEqual(ids, ["PR_42"]);
  }
});

test("incomplete or unreadable PR inventories never become trusted draft triggers", async () => {
  for (const pullRequests of [
    null,
    { totalCount: 1, nodes: [], pageInfo: { hasNextPage: false } },
    {
      totalCount: 1,
      nodes: [
        {
          number: 42,
          isDraft: true,
          labels: { totalCount: 2, nodes: [{ name: "one" }] },
        },
      ],
      pageInfo: { hasNextPage: false },
    },
    {
      totalCount: 0,
      nodes: [],
      pageInfo: { hasNextPage: true, endCursor: null },
    },
  ]) {
    const { connection } = github(() => ({
      status: 200,
      data: { data: { repository: { pullRequests } } },
    }));
    await assert.rejects(
      repositoryPlatform(connection, configuration).readPullRequests(new Set()),
      { reason: "invalidResponse" },
    );
  }
});
