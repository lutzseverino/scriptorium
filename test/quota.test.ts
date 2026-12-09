import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connect } from "@lutzseverino/postern";
import { createGitHubQuotaObservation } from "../src/github-quota-observation.ts";
import { repositoryPlatform } from "../src/platform.ts";
import { createQuota, QuotaHeld } from "../src/quota.ts";
import { contractResult } from "./contract-result-fixture.ts";

test("observed frozen Postern ports pass calls and capabilities through", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "scriptorium-quota-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const base = connect("https://github.com/acme/widgets.git", {
    credential: () => "test-token",
  });
  const connection = {
    ...base,
    issueTracker: Object.freeze({
      ...base.issueTracker,
      issues: async () => [],
    }),
    pullRequests: Object.freeze({
      ...base.pullRequests,
      byHeadBranch: async (branch: string) => {
        assert.equal(branch, "fix/quota");
        return [];
      },
    }),
    releaseSource: Object.freeze({
      ...base.releaseSource,
      tagCommit: async (tag: string) => {
        assert.equal(tag, "scriptorium-v4.4.0");
        return "1746c54";
      },
    }),
    access: Object.freeze({
      ...base.access,
      request: async () => ({ status: 200, headers: {}, data: "available" }),
    }),
  };
  const quota = createQuota({
    repositories: ["acme/widgets"],
    connect: () => connection,
    now: () => new Date("2026-11-19T16:00:00Z"),
    path: join(directory, "quota.json"),
    report: assert.fail,
  });
  const observed = quota.observe("acme/widgets", connection);

  assert.deepEqual(await observed.issueTracker.issues(), []);
  assert.deepEqual(await observed.pullRequests.byHeadBranch("fix/quota"), []);
  assert.equal(
    await observed.releaseSource.tagCommit("scriptorium-v4.4.0"),
    "1746c54",
  );
  assert.deepEqual(await observed.access.request({ path: "/rate_limit" }), {
    status: 200,
    headers: {},
    data: "available",
  });
  for (const key of [
    "issueTracker",
    "pullRequests",
    "releaseSource",
    "access",
  ] as const) {
    assert.equal(observed[key].capabilities, connection[key].capabilities);
    assert.deepEqual(Object.keys(observed[key]), Object.keys(connection[key]));
  }
});

for (const [resource, status, raw, retryAfter] of [
  ["graphql", 200, true],
  ["graphql", 200, true, "3600"],
  ["graphql", 200, true, "Sat, 05 Dec 2026 18:00:00 GMT"],
  ["graphql", 200],
  ["graphql", 403],
  ["core", 403],
] as const) {
  const deadline = retryAfter ? ` with Retry-After ${retryAfter}` : "";
  test(`a ${raw ? "raw " : ""}${resource} ${status} hold${deadline} keeps the failing response and preserves the existing probe`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "scriptorium-quota-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const repository = "acme/widgets";
    const path = resource === "graphql" ? "/graphql" : "/repos/acme/widgets";
    const now = new Date("2026-12-05T17:00:00Z");
    const reset = Date.parse("2026-12-05T18:00:00Z") / 1000;
    async function exercise(enabled: boolean) {
      const calls: string[] = [];
      const reports: string[] = [];
      const report = (line: string) => reports.push(line);
      const observation = enabled
        ? createGitHubQuotaObservation(report)
        : undefined;
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new URL(String(input));
        calls.push(`${init?.method} ${request.pathname}`);
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          "Bearer synthetic-auth-secret",
        );
        return request.pathname === "/rate_limit"
          ? Response.json(
              { resources: { core: { remaining: 10 } } },
              {
                headers: {
                  "x-ratelimit-resource": "core",
                  "x-ratelimit-reset": String(reset + 60),
                  "x-github-request-id": "probe-id",
                },
              },
            )
          : Response.json(
              status === 200
                ? {
                    ...(raw && { data: { repository: null } }),
                    errors: [
                      ...(raw
                        ? [{ type: "NOT_FOUND", message: "Missing" }]
                        : []),
                      {
                        type: "RATE_LIMITED",
                        message: raw
                          ? "synthetic-body-secret"
                          : "API rate limit exceeded",
                      },
                    ],
                    secret: "synthetic-body-secret",
                  }
                : {
                    message: "API rate limit exceeded",
                    secret: "synthetic-body-secret",
                  },
              {
                status,
                headers: {
                  "x-ratelimit-resource": resource,
                  "x-ratelimit-remaining": "0",
                  "x-ratelimit-reset": String(retryAfter ? reset + 60 : reset),
                  "x-github-request-id": "failing-id",
                  ...(retryAfter && { "retry-after": retryAfter }),
                },
              },
            );
      };
      const connection = connect(`https://github.com/${repository}`, {
        credential: () => "synthetic-auth-secret",
        fetch: observation?.fetch(repository, fetch) ?? fetch,
      });
      const quota = createQuota({
        repositories: [repository],
        connect: () => connection,
        observation,
        now: () => now,
        path: join(directory, `${enabled}.json`),
        report,
      });
      const observed = quota.observe(repository, connection);
      const read = () =>
        resource === "graphql" && raw
          ? observed.access.request({
              path: `${path}?operation=Viewer`,
              method: "post",
              body: { query: "{ viewer { login } }" },
            })
          : resource === "graphql"
            ? observed.issueTracker.issues()
            : observed.access.request({ path });
      await assert.rejects(read(), {
        reason: "rateLimited",
        status,
        retryAt: "2026-12-05T18:00:00.000Z",
        ...(raw && {
          message:
            "GitHub answered POST /graphql with 200: rate limit exceeded",
        }),
      });
      await assert.rejects(read(), QuotaHeld);
      return { calls, reports, hold: quota.hold(repository) };
    }
    const original = await exercise(false);
    const observed = await exercise(true);
    assert.deepEqual(observed.calls, [
      `${resource === "graphql" ? "POST" : "GET"} ${path}`,
      "GET /rate_limit",
    ]);
    assert.deepEqual(observed.calls, original.calls);
    assert.deepEqual(observed.hold, original.hold);
    const holdLine = observed.reports.find((line) =>
      line.includes("quota held until"),
    );
    assert.ok(
      holdLine?.includes(
        `resource=${resource} reset=${retryAfter ? "2026-12-05T18:01:00.000Z" : "2026-12-05T18:00:00.000Z"} requestId=failing-id`,
      ),
      holdLine,
    );
    assert.doesNotMatch(
      observed.reports.join("\n"),
      /synthetic-(auth|body)-secret/,
    );
  });
}

for (const enabled of [false, true]) {
  test(`raw GraphQL quota holds apply to platform reads with diagnostics ${enabled ? "enabled" : "disabled"}`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "scriptorium-quota-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const repositories = ["acme/widgets", "acme/shared", "acme/available"];
    const [limited, shared, available] = repositories;
    const reset = "2026-12-05T18:00:00.000Z";
    let now = new Date("2026-12-05T17:00:00Z");
    const reports: string[] = [];
    const report = (line: string) => reports.push(line);
    const observation = enabled
      ? createGitHubQuotaObservation(report)
      : undefined;
    const probes: string[] = [];
    let graphQLReads = 0;
    const graphQLHeaders = { "x-ratelimit-remaining": "0" };
    const successfulInventory = {
      data: {
        repository: {
          pullRequests: {
            totalCount: 0,
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    };
    const graphQLResponses = [
      Response.json(successfulInventory, { headers: graphQLHeaders }),
      Response.json(
        { errors: [{ type: "FORBIDDEN", message: "Unavailable" }] },
        { headers: graphQLHeaders },
      ),
      Response.json(
        { message: "Resource not accessible by integration" },
        { status: 403 },
      ),
      Response.json({ errors: [{ type: "RATE_LIMITED" }] }),
      Response.json(successfulInventory),
      Response.json({ errors: [{ type: "RATE_LIMITED" }] }),
    ];
    const connections = new Map(
      repositories.map((name) => {
        const credential = () => `test-token:${name}`;
        const fetch: typeof globalThis.fetch = async (input, init) => {
          const path = new URL(String(input)).pathname;
          assert.equal(
            new Headers(init?.headers).get("authorization"),
            `Bearer ${credential()}`,
          );
          if (path === "/rate_limit") {
            probes.push(name);
            return Response.json({
              resources: {
                graphql: {
                  remaining:
                    name !== available && now < new Date(reset) ? 0 : 10,
                  reset: Date.parse(reset) / 1000,
                },
              },
            });
          }
          assert.equal(path, "/graphql");
          assert.equal(name, limited);
          return graphQLResponses[graphQLReads++];
        };
        return [
          name,
          connect(`https://github.com/${name}`, {
            credential,
            fetch: observation?.fetch(name, fetch) ?? fetch,
          }),
        ] as const;
      }),
    );
    const quota = createQuota({
      repositories,
      connect: (name) => connections.get(name) ?? null,
      now: () => now,
      path: join(directory, "quota.json"),
      observation,
      report,
    });
    const platform = repositoryPlatform(
      quota.observe(limited, connections.get(limited)!),
      {
        labels: {
          ready: "ready",
          running: "running",
          failed: "failed",
          needsInput: "needs-input",
          paused: "paused",
          skip: "factory:skip",
        },
        contractResult,
      },
    );

    assert.deepEqual(await platform.readSkippedPullRequests(), []);
    await assert.rejects(platform.readSkippedPullRequests(), {
      reason: "invalidResponse",
    });
    await assert.rejects(platform.readSkippedPullRequests(), {
      reason: "forbidden",
      status: 403,
    });
    assert.deepEqual(probes, []);
    assert.equal(quota.hold(limited), null);

    await assert.rejects(platform.readSkippedPullRequests(), {
      reason: "rateLimited",
      status: 200,
    });
    assert.deepEqual(probes, repositories);
    assert.equal(quota.hold(limited)?.until, reset);
    assert.equal(quota.hold(shared)?.until, reset);
    assert.equal(quota.hold(available), null);
    await assert.rejects(platform.readSkippedPullRequests(), QuotaHeld);
    await quota.refresh();
    assert.deepEqual(probes, repositories);
    assert.equal(graphQLReads, 4);

    now = new Date(reset);
    await quota.refresh();
    assert.deepEqual(probes, [...repositories, ...repositories]);
    assert.deepEqual(await platform.readSkippedPullRequests(), []);

    await assert.rejects(platform.readSkippedPullRequests(), {
      reason: "rateLimited",
      status: 200,
    });
    assert.equal(quota.hold(limited)?.until, "2026-12-05T18:15:00.000Z");
    assert.equal(quota.hold(shared), null);
  });
}

test("a refused quota probe logs the reason and status without its response message", async (t) => {
  const repository = "acme/widgets";
  const directory = mkdtempSync(join(tmpdir(), "scriptorium-quota-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const logs: string[] = [];
  const report = (line: string) => logs.push(line);
  const observation = createGitHubQuotaObservation(report);
  const connection = connect(`https://github.com/${repository}`, {
    credential: () => "test-token",
    fetch: observation.fetch(repository, async (input) => {
      assert.equal(new URL(String(input)).pathname, "/rate_limit");
      return Response.json(
        {
          message:
            "Resource not accessible by integration: synthetic-probe-body-token",
        },
        { status: 403 },
      );
    }),
  });
  const quota = createQuota({
    repositories: [repository],
    connect: () => connection,
    now: () => new Date("2026-12-05T17:00:00Z"),
    path: join(directory, "quota.json"),
    observation,
    report,
  });
  await observation.pass("poll", [repository], () => quota.probe());
  assert.equal(quota.hold(repository), null);
  assert.ok(
    logs.includes(
      `${repository} quota could not be read: forbidden (HTTP 403)`,
    ),
  );
  assert.doesNotMatch(logs.join("\n"), /synthetic-probe-body-token/);
});

test("host pass counts each page and records only response quota facts", async () => {
  const repository = "acme/widgets";
  const logs: string[] = [];
  const observation = createGitHubQuotaObservation((line) => logs.push(line));
  const requests: string[] = [];
  const transport: typeof fetch = async (input, init) => {
    const request = new URL(String(input));
    const target = request.pathname + request.search;
    requests.push(target);
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer synthetic-auth-secret",
    );
    switch (request.pathname) {
      case "/graphql":
        return Response.json(
          {
            data: { rateLimit: { cost: 0 }, private: "synthetic-body-secret" },
          },
          {
            headers: {
              "x-ratelimit-resource": "graphql",
              "x-ratelimit-remaining": "42",
            },
          },
        );
      case "/repos/acme/widgets/contents/.github/issue-contracts.json":
        return Response.json(
          { message: "synthetic-body-secret" },
          { status: 404 },
        );
      case "/repos/acme/widgets/labels":
        return Response.json(
          { name: "synthetic-body-secret" },
          { status: 201 },
        );
      case "/repos/acme/widgets/issues/4/comments":
        return Response.json([]);
      case "/repos/acme/widgets/issues/4/labels/synthetic-path-secret":
        throw new Error("synthetic-transport-secret");
      default:
        return request.searchParams.has("page")
          ? Response.json({ message: "synthetic-body-secret" }, { status: 500 })
          : Response.json(["first page"], {
              headers: {
                link: `<https://api.github.com${request.pathname}?page=2>; rel="next"`,
                "x-ratelimit-resource": "core",
                "x-ratelimit-remaining": "44",
                "x-ratelimit-reset": "1796493600",
                "x-github-request-id": "first-page",
              },
            });
    }
  };
  function read(fetch: typeof globalThis.fetch) {
    const { access } = connect(`https://github.com/${repository}`, {
      credential: () => "synthetic-auth-secret",
      fetch,
    });
    return async () => {
      await assert.rejects(
        access.requestPages({ path: "/repos/acme/widgets/issues" }),
        { reason: "unavailable", status: 500 },
      );
      await assert.rejects(
        access.request({
          method: "DELETE",
          path: "/repos/acme/widgets/issues/4/labels/synthetic-path-secret?token=synthetic-query-secret",
        }),
        { reason: "unavailable" },
      );
      await assert.rejects(
        access.request({
          path: "/repos/acme/widgets/contents/.github/issue-contracts.json?ref=synthetic-query-secret",
        }),
        { reason: "notFound" },
      );
      await access.request({
        method: "POST",
        path: "/repos/acme/widgets/labels",
        body: { name: "synthetic-body-secret" },
      });
      await access.request({ path: "/repos/acme/widgets/issues/4/comments" });
      return access.request({
        path: "/graphql",
        method: "POST",
        body: { query: "{ rateLimit { cost } }" },
      });
    };
  }
  const baseline = await read(transport)();
  const expectedRequests = requests.splice(0);
  const observed = await observation.pass(
    "poll",
    [repository],
    read(observation.fetch(repository, transport)),
  );
  assert.deepEqual(observed, baseline);
  assert.deepEqual(requests, expectedRequests);
  assert.equal(requests.length, 7);
  await observation.pass("poll", [repository], async () => {});
  const entries = logs.map((line) =>
    JSON.parse(line.slice("GitHub quota ".length)),
  );
  const summaries = entries.filter((entry) => entry.event === "pass-end");
  assert.equal(summaries.length, 2);
  assert.notEqual(summaries[0].pass, summaries[1].pass);
  assert.deepEqual(
    summaries.map(({ attempted, observed, incomplete }) => [
      attempted,
      observed,
      incomplete,
    ]),
    [
      [7, 6, true],
      [0, 0, false],
    ],
  );
  const exchanges = entries.filter((entry) => entry.event === "exchange");
  assert.equal(exchanges.length, 7);
  assert.deepEqual(
    exchanges.map(({ endpoint }) => endpoint),
    [
      "GET /repos/:owner/:repo/issues",
      "GET /repos/:owner/:repo/issues",
      "DELETE /repos/:owner/:repo/issues/:number/labels/:label",
      "GET /repos/:owner/:repo/contents/.github/issue-contracts.json",
      "POST /repos/:owner/:repo/labels",
      "GET /repos/:owner/:repo/issues/:number/comments",
      "POST /graphql",
    ],
  );
  assert.ok(
    exchanges.every(
      (entry) =>
        entry.repository === repository &&
        entry.role === "host" &&
        entry.pass === summaries[0].pass &&
        entry.installation === "unavailable",
    ),
  );
  assert.deepEqual(
    exchanges.map(
      ({ status, resource, remaining, reset, requestId, graphqlCost }) => [
        status,
        resource,
        remaining,
        reset,
        requestId,
        graphqlCost,
      ],
    ),
    [
      [
        200,
        "core",
        44,
        "2026-12-05T18:00:00.000Z",
        "first-page",
        "unavailable",
      ],
      [
        500,
        "unavailable",
        "unavailable",
        "unavailable",
        "unavailable",
        "unavailable",
      ],
      [
        "unavailable",
        "unavailable",
        "unavailable",
        "unavailable",
        "unavailable",
        "unavailable",
      ],
      [
        404,
        "unavailable",
        "unavailable",
        "unavailable",
        "unavailable",
        "unavailable",
      ],
      [
        201,
        "unavailable",
        "unavailable",
        "unavailable",
        "unavailable",
        "unavailable",
      ],
      [
        200,
        "unavailable",
        "unavailable",
        "unavailable",
        "unavailable",
        "unavailable",
      ],
      [200, "graphql", 42, "unavailable", "unavailable", 0],
    ],
  );
  assert.doesNotMatch(
    logs.join("\n"),
    /synthetic-(auth|body|transport|path|query)-secret/,
  );
});
