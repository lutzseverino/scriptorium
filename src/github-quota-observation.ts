import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { PlatformError } from "@lutzseverino/postern";

const unavailable = "unavailable";
const resources = new Set([
  "actions_runner_registration",
  "code_scanning_autofix",
  "code_search",
  "core",
  "dependency_snapshots",
  "graphql",
  "integration_manifest",
  "scim",
  "search",
  "source_import",
]);

// Only fixed method and route names reach diagnostics. URL segments and
// query parameters can contain branch names, labels or credentials.
const repositoryEndpoints: [RegExp, string][] = [
  [/^$/, ""],
  [
    /^\/git\/ref\/heads\/repo-canon\/issue-contracts$/,
    "/git/ref/heads/repo-canon/issue-contracts",
  ],
  [/^\/git\/ref\/heads\/.+$/, "/git/ref/heads/:branch"],
  [/^\/git\/ref\/tags\/.+$/, "/git/ref/tags/:tag"],
  [/^\/git\/tags\/[^/]+$/, "/git/tags/:sha"],
  [
    /^\/contents\/\.github\/issue-contracts\.json$/,
    "/contents/.github/issue-contracts.json",
  ],
  [/^\/contents\/cutoff\.json$/, "/contents/cutoff.json"],
  [/^\/contents\/.+$/, "/contents/:path"],
  [/^\/commits$/, "/commits"],
  [/^\/commits\/[^/]+\/check-runs$/, "/commits/:ref/check-runs"],
  [/^\/commits\/[^/]+\/status$/, "/commits/:ref/status"],
  [/^\/labels$/, "/labels"],
  [/^\/labels\/[^/]+$/, "/labels/:label"],
  [/^\/issues$/, "/issues"],
  [/^\/issues\/\d+$/, "/issues/:number"],
  [/^\/issues\/\d+\/comments$/, "/issues/:number/comments"],
  [/^\/issues\/comments\/\d+$/, "/issues/comments/:id"],
  [/^\/issues\/\d+\/events$/, "/issues/:number/events"],
  [/^\/issues\/\d+\/labels$/, "/issues/:number/labels"],
  [/^\/issues\/\d+\/labels\/[^/]+$/, "/issues/:number/labels/:label"],
  [/^\/pulls$/, "/pulls"],
  [/^\/pulls\/\d+$/, "/pulls/:number"],
  [/^\/pulls\/\d+\/reviews$/, "/pulls/:number/reviews"],
  [/^\/pulls\/\d+\/merge$/, "/pulls/:number/merge"],
  [/^\/collaborators\/[^/]+\/permission$/, "/collaborators/:login/permission"],
  [/^\/dispatches$/, "/dispatches"],
  [/^\/releases$/, "/releases"],
  [/^\/releases\/tags\/.+$/, "/releases/tags/:tag"],
];
const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

function safeEndpoint(method: string, pathname: string): string {
  if (!methods.has(method)) return unavailable;
  if (
    pathname === "/graphql" ||
    pathname === "/rate_limit" ||
    pathname === "/user"
  )
    return `${method} ${pathname}`;
  const repositoryPath = /^\/repos\/[^/]+\/[^/]+(.*)$/.exec(pathname);
  if (!repositoryPath) return unavailable;
  const route = repositoryEndpoints.find(([pattern]) =>
    pattern.test(repositoryPath[1]),
  );
  return `${method} /repos/:owner/:repo${route?.[1] ?? "/:path"}`;
}

function nonnegativeInteger(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function quotaHeaders(headers?: Headers) {
  const resource = headers?.get("x-ratelimit-resource");
  const requestId = headers?.get("x-github-request-id");
  const epoch = nonnegativeInteger(headers?.get("x-ratelimit-reset") ?? null);
  const reset = new Date((epoch ?? NaN) * 1000);
  return {
    resource: resource && resources.has(resource) ? resource : unavailable,
    remaining:
      nonnegativeInteger(headers?.get("x-ratelimit-remaining") ?? null) ??
      unavailable,
    reset: Number.isFinite(reset.getTime()) ? reset.toISOString() : unavailable,
    requestId:
      requestId && /^[a-z\d][a-z\d:-]{0,63}$/i.test(requestId)
        ? requestId
        : unavailable,
  };
}

type QuotaHeaders = ReturnType<typeof quotaHeaders>;
type Exchange = { status: number; quota: QuotaHeaders };

type Counts = {
  attempted: number;
  observed: number;
  pending: number;
  incomplete: boolean;
};
type Pass = {
  id: string;
  kind: "poll" | "run-exit";
  repositories: Map<string, Counts>;
};

// Read only the cost supplied by an existing GraphQL operation. The remaining
// value can change between requests because other consumers share the quota.
function graphqlCost(text: string): number | undefined {
  if (!text.includes('"rateLimit"')) return;
  try {
    const cost: unknown = JSON.parse(text)?.data?.rateLimit?.cost;
    return typeof cost === "number" && Number.isSafeInteger(cost) && cost >= 0
      ? cost
      : undefined;
  } catch {
    // Postern alone decides whether the response is valid.
  }
}

// Observe the body Postern already reads, without cloning its stream or
// changing the value or failure returned by text().
function observeBody(
  response: Response,
  observe: (text?: string) => void,
): Response {
  return new Proxy(response, {
    get(target, key) {
      if (key === "text")
        return async () => {
          let text;
          try {
            text = await target.text();
          } catch (error) {
            observe();
            throw error;
          }
          observe(text);
          return text;
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// Seam (deferred): Scriptorium owns host GitHub quota observation; consumers: host (1); propose extraction separately at a third consumer or cross-repository reuse.
export function createGitHubQuotaObservation(report: (line: string) => void) {
  const passes = new AsyncLocalStorage<Pass>();
  const active = new Set<Pass>();
  const operations = new AsyncLocalStorage<{
    repository: string;
    responses: Map<string, Exchange>;
  }>();
  const failures = new WeakMap<PlatformError, QuotaHeaders>();

  function log(entry: object) {
    report(
      `GitHub quota ${JSON.stringify({ role: "host", installation: unavailable, ...entry })}`,
    );
  }

  function finish(pass: Pass, outcome: "completed" | "failed" | "interrupted") {
    if (!active.delete(pass)) return;
    for (const [repository, { pending, ...counts }] of pass.repositories)
      log({
        event: "pass-end",
        pass: pass.id,
        kind: pass.kind,
        repository,
        ...counts,
        incomplete: counts.incomplete || pending > 0 || outcome !== "completed",
        coverage: "postern-fetch-only",
        outcome,
      });
  }

  async function pass<T>(
    kind: Pass["kind"],
    repositories: string[],
    run: () => Promise<T>,
  ): Promise<T> {
    const current: Pass = {
      id: randomUUID(),
      kind,
      repositories: new Map(
        repositories.map((name) => [
          name,
          { attempted: 0, observed: 0, pending: 0, incomplete: false },
        ]),
      ),
    };
    active.add(current);
    log({ event: "pass-start", pass: current.id, kind, incomplete: true });
    try {
      const result = await passes.run(current, run);
      finish(current, "completed");
      return result;
    } catch (error) {
      finish(current, "failed");
      throw error;
    }
  }

  function interrupt() {
    for (const pass of active) finish(pass, "interrupted");
  }

  function fetch(
    repository: string,
    send = globalThis.fetch,
  ): typeof globalThis.fetch {
    return async (input, init) => {
      const url = URL.parse(input instanceof Request ? input.url : input);
      if (url?.origin !== "https://api.github.com") return send(input, init);
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      const request = `${method} ${url.pathname}`;
      const endpoint = safeEndpoint(method, url.pathname);
      const operation = operations.getStore();
      const responses =
        operation?.repository === repository ? operation.responses : undefined;
      responses?.delete(request);
      const current = passes.getStore();
      const scope = current && active.has(current) ? current : undefined;
      const counts = scope?.repositories.get(repository);
      if (counts) {
        counts.attempted++;
        counts.pending++;
      }
      function record(
        status: number | typeof unavailable,
        quota: QuotaHeaders,
        incomplete: boolean,
        cost?: number,
      ) {
        if (counts) {
          counts.pending--;
          counts.incomplete ||= incomplete;
        }
        log({
          event: "exchange",
          pass: scope?.id ?? unavailable,
          repository,
          endpoint,
          status,
          ...quota,
          graphqlCost: cost ?? unavailable,
          incomplete: incomplete || !scope || !active.has(scope),
        });
      }
      let response;
      try {
        response = await send(input, init);
      } catch (error) {
        record(unavailable, quotaHeaders(), true);
        throw error;
      }
      const { status, redirected } = response;
      const quota = quotaHeaders(response.headers);
      responses?.set(request, { status, quota });
      if (counts) counts.observed++;
      const isGraphQL = url.pathname === "/graphql";
      return observeBody(response, (text) => {
        const cost =
          isGraphQL && text !== undefined ? graphqlCost(text) : undefined;
        record(status, quota, redirected || text === undefined, cost);
      });
    };
  }

  async function operation<T>(
    repository: string,
    call: () => Promise<T>,
  ): Promise<T> {
    const responses = new Map<string, Exchange>();
    try {
      return await operations.run({ repository, responses }, call);
    } catch (error) {
      if (error instanceof PlatformError && error.reason === "rateLimited") {
        // Postern includes the REST method and path in HTTP status errors; the
        // quota port's raw GraphQL rate-limit errors reuse that format.
        // This distinguishes sibling requests made by a parallel operation.
        // A GraphQL result error can only come from the operation's latest page.
        const source = error.message.startsWith(
          "GitHub's GraphQL API answered:",
        )
          ? responses.get("POST /graphql")
          : [...responses].find(([request, { status }]) => {
              const prefix = `GitHub answered ${request} with ${status}`;
              return (
                error.message === prefix ||
                error.message.startsWith(`${prefix}: `)
              );
            })?.[1];
        if (source && source.status === error.status)
          failures.set(error, source.quota);
      }
      throw error;
    }
  }

  return {
    pass,
    interrupt,
    fetch,
    operation,
    failure: (error: PlatformError) => failures.get(error),
  };
}

export type GitHubQuotaObservation = ReturnType<
  typeof createGitHubQuotaObservation
>;
