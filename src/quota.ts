// Repository quota holds, observed through each repository's own Postern
// credential. Polling and admission share this record across host restarts.
import {
  existsSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  PlatformError,
  type ConnectionWithLinkAdditions,
  type TransportResponse,
} from "@lutzseverino/postern";
import type { GitHubQuotaObservation } from "./github-quota-observation.ts";
import { platformFailureDetail } from "./platform.ts";

type Hold = { since: string; until: string };
type Ports = {
  repositories: string[];
  connect(name: string): ConnectionWithLinkAdditions | null;
  now(): Date;
  path: string;
  report(line: string): void;
  observation?: GitHubQuotaObservation;
};
type Trigger = { name: string; error: PlatformError };

export class QuotaHeld extends Error {}

export function createQuota(ports: Ports) {
  const holds: Record<string, Hold> = existsSync(ports.path)
    ? JSON.parse(readFileSync(ports.path, "utf8"))
    : {};
  let pending = Promise.resolve();

  function hold(name: string): Hold | null {
    const value = holds[name];
    return value && Date.parse(value.until) > ports.now().getTime()
      ? value
      : null;
  }

  function save() {
    mkdirSync(dirname(ports.path), { recursive: true });
    writeFileSync(
      `${ports.path}.partial`,
      `${JSON.stringify(holds, null, 2)}\n`,
    );
    renameSync(`${ports.path}.partial`, ports.path);
  }

  function request<T>(name: string, call: () => Promise<T>): Promise<T> {
    return ports.observation?.operation(name, call) ?? call();
  }

  // Held repositories are not probed again early, even on another run's
  // exit. A deadline belongs to the repository that reported it.
  function probe(limited?: Trigger) {
    const next = pending.then(async () => {
      for (const name of ports.repositories) {
        if (hold(name)) continue;
        delete holds[name];
        const connection = ports.connect(name);
        if (!connection || connection.repository.platform !== "github")
          continue;
        const at = ports.now();
        let exhausted = limited?.name === name;
        let trigger = exhausted ? limited?.error : undefined;
        let until = instant(trigger?.retryAt);
        try {
          const response = await request(name, () =>
            connection.access.request({ path: "/rate_limit" }),
          );
          const data = response.data as {
            resources?: Record<string, { remaining?: number; reset?: number }>;
            rate?: { remaining?: number; reset?: number };
          } | null;
          const resources = [
            data?.resources?.core ?? data?.rate,
            data?.resources?.graphql,
          ].filter((resource) => resource?.remaining === 0);
          exhausted ||= resources.length > 0;
          // This read's own rate-limit headers describe the core quota, not
          // necessarily the exhausted one, so only its body sets a deadline.
          if (exhausted)
            until ??=
              resources
                .map((resource) => epoch(resource?.reset))
                .filter((reset): reset is string => reset !== null)
                .sort()
                .at(-1) ?? null;
        } catch (error) {
          if (
            error instanceof PlatformError &&
            error.reason === "rateLimited"
          ) {
            exhausted = true;
            trigger ??= error;
            until ??= instant(error.retryAt);
          } else {
            ports.report(
              `${name} quota could not be read: ${platformFailureDetail(error, "unavailable")}`,
            );
          }
        }
        if (exhausted) {
          holds[name] = {
            since: at.toISOString(),
            until: until ?? new Date(at.getTime() + 15 * 60_000).toISOString(),
          };
          const quota = trigger && ports.observation?.failure(trigger);
          ports.report(
            `${name} quota held until ${holds[name].until}: GitHub rate limit` +
              ` resource=${quota?.resource ?? "unavailable"}` +
              ` reset=${quota?.reset ?? "unavailable"}` +
              ` requestId=${quota?.requestId ?? "unavailable"}`,
          );
        }
      }
      // Holds stay in force for this process when they cannot be recorded; a
      // rejected probe would otherwise block every later read and settlement.
      try {
        save();
      } catch (error) {
        ports.report(`quota holds could not be recorded: ${error}`);
      }
    });
    pending = next;
    return next;
  }

  // Observe at the Postern seam, including errors that projection code catches
  // to produce a more specific hold. A held repository makes no further reads.
  function observe(
    name: string,
    connection: ConnectionWithLinkAdditions,
  ): ConnectionWithLinkAdditions {
    if (connection.repository.platform !== "github") return connection;
    const writes = new Set([
      "addLabels",
      "removeLabel",
      "createLabel",
      "updateLabel",
      "createComment",
      "updateComment",
      "closeIssue",
      "comment",
      "squashMerge",
    ]);
    function port<T extends object>(value: T, overrides?: Partial<T>): T {
      // Postern freezes its ports; a proxy may only replace methods on a copy.
      const target = { ...value, ...overrides };
      return new Proxy(target, {
        get(target, key, receiver) {
          const operation = Reflect.get(target, key, receiver);
          if (typeof operation !== "function") return operation;
          return async (...args: unknown[]) => {
            await pending;
            if (!writes.has(String(key)) && hold(name))
              throw new QuotaHeld(`${name} waits for its GitHub quota reset`);
            try {
              return await request(name, () => operation.apply(value, args));
            } catch (error) {
              if (
                error instanceof PlatformError &&
                error.reason === "rateLimited"
              )
                await probe({ name, error });
              throw error;
            }
          };
        },
      });
    }
    return {
      ...connection,
      issueTracker: port(connection.issueTracker),
      pullRequests: port(connection.pullRequests),
      releaseSource: port(connection.releaseSource),
      access: port(connection.access, {
        async request(input) {
          const response = await connection.access.request(input);
          if (
            (input.path === "/graphql" || input.path.startsWith("/graphql?")) &&
            graphQLRateLimited(response)
          ) {
            // Use the transport's method/path/status format so quota diagnostics
            // can associate the failure with the response without reading its body.
            const method = input.method?.toUpperCase() ?? "GET";
            throw new PlatformError(
              "rateLimited",
              `GitHub answered ${method} /graphql with ${response.status}: rate limit exceeded`,
              {
                status: response.status,
                retryAt: graphQLRetryAt(response.headers, () => ports.now()),
              },
            );
          }
          return response;
        },
      }),
    };
  }

  return {
    hold,
    observe,
    probe,
    settled: () => pending,
    async refresh() {
      await pending;
      if (Object.keys(holds).some((name) => !hold(name))) await probe();
    },
  };
}

// Mirrors Postern 1.3.0's private GraphQL rate-limit type and retry-time reads
// for raw responses, which Postern returns unclassified.
// Seam (deferred): raw GraphQL rate-limit classification; consumers: 1 (quota); extract upstream at 3.
function graphQLRateLimited({ data }: TransportResponse): boolean {
  const errors = (data as { errors?: unknown } | null)?.errors;
  return (
    Array.isArray(errors) &&
    errors.some(
      (error: unknown) =>
        error !== null &&
        typeof error === "object" &&
        "type" in error &&
        error.type === "RATE_LIMITED",
    )
  );
}

function graphQLRetryAt(
  headers: TransportResponse["headers"],
  now: () => Date,
): string | undefined {
  const retryAfter = headers["retry-after"]?.trim();
  if (retryAfter) {
    const seconds = /^\d+$/.test(retryAfter);
    const retry = new Date(
      seconds ? now().getTime() + Number(retryAfter) * 1000 : retryAfter,
    );
    if (
      Number.isFinite(retry.getTime()) &&
      (seconds || retry.toUTCString() === retryAfter)
    )
      return retry.toISOString();
  }
  if (headers["x-ratelimit-remaining"] === "0")
    return epoch(headers["x-ratelimit-reset"]) ?? undefined;
}

function instant(value: string | undefined): string | null {
  return value && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
}

function epoch(value: number | string | undefined): string | null {
  if (value === undefined || !/^\d+$/.test(String(value))) return null;
  const date = new Date(Number(value) * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

// Stops still carry genuine permission refusals when quota is exhausted too.
// A quota-only HTTP 403 is not evidence of a permission refusal.
export function permissionRefusal(result: {
  outcome: string;
  body: string;
  reason?: string;
}): boolean {
  return (
    result.outcome === "stop" &&
    /Resource not accessible by (?:integration|personal access token)|refusing to allow .*workflow|permission denied|insufficient (?:permissions?|scopes?)|(?:missing|lacks?|requires?) [^\n.]*permission|not permitted to|not authorized to/i.test(
      `${result.reason ?? ""}\n${result.body}`,
    )
  );
}
