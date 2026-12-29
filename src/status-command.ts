// A second, read-only consumer of the host's operational projection.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  readHostConfiguration,
  type HostConfiguration,
} from "./host-configuration.ts";
import { providerStatus, type ProviderStatus } from "./events.ts";
import {
  fresh,
  usageReading,
  usageHold,
  usageHoldAfter,
  usageFailure,
  usageFailureTime,
  usageReadFailure,
} from "./usage.ts";
import { ownerHold, ownerReserve, reserveExpiry } from "./owner.ts";
import {
  freshStandIn,
  spareUsage,
  standInReason,
  type NoStandIn,
  type OwnerControl,
  type RunKindCounts,
  type SpareUsage,
  type StandIn,
} from "./factory.ts";
import {
  capacityCounts,
  configurationProblemStates,
  object,
  passHealth,
  pauseCauses,
  runMark,
  runPhases,
  time,
  type ConfigurationCoverage,
  type ConfigurationProblemState,
  type ModelAdmission,
  type ModelPolicyCoverage,
  type ObjectValue,
  type OwnerWaits,
  type PassHealth,
  type RepositoryPause,
  type RunMark,
  type RunPhase,
  type UnresolvedRun,
} from "./status.ts";
import type { ReadyItem } from "./factory.ts";
import { runKindNames, type RunKindName } from "./factory-configuration.ts";
import {
  createRegistry,
  type Model,
  type ModelFacts,
  type Registry,
} from "./providers.ts";
import { modelPolicyPaths, type ModelPolicyPath } from "./model-policy.ts";
import type { UsageWindow } from "./providers/usage.ts";
import { credentialHealths, type Credentials } from "./credentials.ts";
import {
  packageVersion,
  sourceCommit,
  type ReleaseIdentity,
} from "./release-identity.ts";

export const statusUsage =
  "node src/main.ts status <host configuration> [--json] [--live-usage]";

export type Observation = {
  state: "current" | "last-observed" | "unavailable";
  source: string;
  at: string | null;
  problem?: string;
};

type BudgetProvider = Omit<
  ProviderStatus,
  | "running"
  | "paused"
  | "cap"
  | "free"
  | "retained"
  | "claimsHeld"
  | "pauseAtThreshold"
  | "drained"
  | "reason"
  | "nextAction"
> & {
  cap: number;
  running: number | null;
  free: number | null;
  paused: number | null;
  retained: number | null;
  claimsHeld: boolean | null;
  pausedRecoveryUsageHeld: boolean | null;
  launchPermission: "not-established";
  pauseAtThreshold: boolean | null;
  drained: boolean | null;
  draining: boolean | null;
  // From the fresh reading's windows, which `usage` shows.
  spareUsage: SpareUsage;
  reason: ProviderStatus["reason"] | "unavailable";
  nextAction: ProviderStatus["nextAction"] | "inspect-observations";
  observations: { work: Observation; usage: Observation; owner: Observation };
};

type ObservedCapacityCounts = {
  runKinds: RunKindCounts | null;
  implement: {
    limit: number | null;
    running: number | null;
    free: number | null;
  };
};

type BudgetCapacity = {
  counting: "non-ended-runs";
  observation: Observation;
  host: ObservedCapacityCounts;
  repositories: (ObservedCapacityCounts & { repository: string })[];
};

// Null configuration, model policy and pause establish nothing while the
// observation is unavailable.
type Coverage = {
  observation: Observation;
  repositories: {
    repository: string;
    configuration: ConfigurationCoverage | null;
    modelPolicy: ModelPolicyCoverage | null;
    paused: RepositoryPause | null;
  }[];
};

// Null pass, owner waits and overdue runs establish nothing while the
// observation is unavailable.
type Health = {
  observation: Observation;
  repositories: {
    repository: string;
    pass: PassHealth | null;
    ownerWaits: OwnerWaits | null;
  }[];
  overdueRuns: UnresolvedRun[] | null;
};

// The last pass's credentials, or every fact unknown, with no computation
// time, when the status file holds none this command can read.
type BudgetCredentials = Omit<Credentials, "observedAt"> & {
  observedAt: string | null;
};

// The provider-only result of the pace step for a hypothetical available
// host default. Keep the existing narrowerModels JSON fields for consumers.
type LaunchPick =
  | {
      state: "stand-in";
      runs: Model;
      reason: StandIn["reason"];
      declined: NoStandIn[];
    }
  | {
      state: "chosen model";
      runs: Model;
      chosenCannotLaunch: string | null;
      declined: NoStandIn[];
    }
  | { state: "unknown"; unavailable: string[] };

type NarrowerModel = {
  model: string;
  narrowerThan: readonly string[];
  pick: LaunchPick;
};

type ModelAdvice = {
  observation: Observation;
  admissions: ModelAdmission[] | null;
  providerOnly: {
    state: "partial";
    missingContext: string[];
  };
  launchPermission: "not-established";
};

export type LaunchBudget = {
  version: 1;
  observedAt: string;
  release: ReleaseObservation;
  models: ModelFacts;
  narrowerModels: NarrowerModel[];
  modelAdvice: ModelAdvice;
  capacity: BudgetCapacity;
  coverage: Coverage;
  health: Health;
  providers: BudgetProvider[];
  credentials: BudgetCredentials;
  attachmentUploadCredential: { configured: boolean };
};

export type StatusPorts = {
  now(): Date;
  print(line: string): void;
  error(line: string): void;
  readUsage?(provider: string): Promise<UsageWindow | null>;
};

const unavailable = (source: string, problem: string): Observation => ({
  state: "unavailable",
  source,
  at: null,
  problem,
});

export async function status(
  args: string[],
  ports: StatusPorts,
): Promise<number> {
  const paths = args.filter((arg) => !arg.startsWith("--"));
  if (
    paths.length !== 1 ||
    args.some(
      (arg) =>
        arg.startsWith("--") && arg !== "--json" && arg !== "--live-usage",
    ) ||
    new Set(args).size !== args.length
  ) {
    ports.error(`Usage: ${statusUsage}`);
    return 2;
  }
  let configuration;
  try {
    configuration = readHostConfiguration(paths[0], ports.error);
  } catch (error) {
    ports.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const live = args.includes("--live-usage");
  const registry =
    live && !ports.readUsage
      ? createRegistry(configuration.providers, configuration.models)
      : null;
  const budget = await readBudget(configuration, {
    now: ports.now,
    ...(live && {
      readUsage:
        ports.readUsage ??
        ((provider: string) => registry!.providers.get(provider)!.readUsage()),
    }),
  });
  ports.print(
    args.includes("--json")
      ? JSON.stringify(budget, null, 2)
      : formatStatus(budget),
  );
  return 0;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readObservation(
  directory: string,
  file: string,
): { data: ObjectValue | null; observation: Observation } {
  try {
    const path = join(directory, file);
    const data = object(JSON.parse(readFileSync(path, "utf8")));
    if (!data)
      return {
        data: null,
        observation: unavailable(file, "inconsistent record"),
      };
    return {
      data,
      observation: {
        state: "last-observed",
        source: file,
        at: statSync(path).mtime.toISOString(),
      },
    };
  } catch (error) {
    return {
      data: null,
      observation: unavailable(
        file,
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "missing record"
          : "unreadable record",
      ),
    };
  }
}

type ReleaseObservation = { observation: Observation } & (
  ReleaseIdentity | { version: null; commit: null; startedAt: null }
);

function isoInstant(value: unknown): value is string {
  if (!time(value)) return false;
  const dateTime =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    )?.[1];
  // Date.parse also accepts dates that roll into the next month.
  return (
    dateTime !== undefined &&
    new Date(`${dateTime}Z`).toISOString() === `${dateTime}.000Z`
  );
}

function readRelease(
  work: ReturnType<typeof readObservation>,
  now: Date,
): ReleaseObservation {
  const release = object(work.data?.release);
  const at = work.data?.updatedAt;
  if (
    release &&
    packageVersion(release.version) &&
    (release.commit === null || sourceCommit(release.commit)) &&
    isoInstant(release.startedAt) &&
    isoInstant(at) &&
    Date.parse(release.startedAt) <= Date.parse(at) &&
    Date.parse(at) <= now.getTime()
  )
    return {
      observation: { ...work.observation, at },
      version: release.version,
      commit: release.commit,
      startedAt: release.startedAt,
    };
  return {
    observation: unavailable(
      "status.json",
      work.observation.problem ??
        "missing, legacy or inconsistent release observation",
    ),
    version: null,
    commit: null,
    startedAt: null,
  };
}

// Only complete, timestamped observations can establish counts. Old status
// files remain readable, with unavailable capacity rather than invented slots.
function readCapacity(
  configuration: HostConfiguration,
  work: ReturnType<typeof readObservation>,
  pending: boolean,
  now: Date,
): BudgetCapacity {
  const capacity = object(work.data?.capacity);
  const kinds = (value: unknown): RunKindCounts | null => {
    const record = object(object(value)?.runKinds);
    return record &&
      count(record.implement) &&
      count(record.triage) &&
      count(record.review)
      ? {
          implement: record.implement,
          triage: record.triage,
          review: record.review,
        }
      : null;
  };
  const host = kinds(capacity?.host);
  const repositories = new Map<string, RunKindCounts>();
  const entries = capacity?.repositories;
  let valid = Array.isArray(entries);
  if (Array.isArray(entries))
    for (const value of entries) {
      const entry = object(value);
      const counts = kinds(entry);
      if (
        !entry ||
        typeof entry.repository !== "string" ||
        !counts ||
        repositories.has(entry.repository)
      )
        valid = false;
      else repositories.set(entry.repository, counts);
    }
  const known =
    !pending &&
    valid &&
    host !== null &&
    configuration.repositories.every((repository) =>
      repositories.has(repository),
    ) &&
    capacity?.counting === "non-ended-runs" &&
    time(capacity.observedAt) &&
    Date.parse(capacity.observedAt) <= now.getTime() &&
    Object.entries(host).every(
      ([kind, total]) =>
        total ===
        [...repositories.values()].reduce(
          (sum, entry) => sum + entry[kind as keyof RunKindCounts],
          0,
        ),
    );
  const project = (
    counts: RunKindCounts | null,
    limit: number | undefined,
  ): ObservedCapacityCounts =>
    counts
      ? capacityCounts(counts, limit)
      : {
          runKinds: null,
          implement: { limit: limit ?? null, running: null, free: null },
        };
  return {
    counting: "non-ended-runs",
    observation: known
      ? { ...work.observation, at: capacity.observedAt as string }
      : unavailable(
          "status.json",
          pending
            ? "pending operational transaction; host recovery required"
            : (work.observation.problem ??
                "missing, legacy or inconsistent capacity observation"),
        ),
    host: project(known ? host : null, configuration.implement?.total),
    repositories: configuration.repositories.map((repository) => ({
      repository,
      ...project(
        known ? (repositories.get(repository) ?? null) : null,
        configuration.implement?.perRepository,
      ),
    })),
  };
}

// The configuration a status file entry records, or null when it is not one
// a pass writes.
function configurationCoverage(value: unknown): ConfigurationCoverage | null {
  const record = object(value);
  if (!record) return null;
  const fields = Object.keys(record).sort().join();
  if (record.state === "valid") {
    const kinds = record.runKinds;
    // Known kinds, each once, in canonical order; implement is the minimum
    // and version 2's only kind.
    const ordered = Array.isArray(kinds)
      ? runKindNames.filter((kind) => kinds.includes(kind))
      : [];
    return fields === "runKinds,state,version" &&
      (record.version === 2 || record.version === 3) &&
      Array.isArray(kinds) &&
      ordered.join() === kinds.join() &&
      ordered.includes("implement") &&
      (record.version === 3 || ordered.length === 1)
      ? { state: "valid", version: record.version, runKinds: ordered }
      : null;
  }
  return fields === "problem,state" &&
    configurationProblemStates.includes(
      record.state as ConfigurationProblemState,
    ) &&
    typeof record.problem === "string"
    ? {
        state: record.state as ConfigurationProblemState,
        problem: record.problem,
      }
    : null;
}

// The model policy read a status file entry records beside its
// configuration, or null when it is not one a pass writes: a pass that read
// a valid configuration reads the policy only for version 3, and a pass that
// never reached the configuration never reached the policy either.
function modelPolicyCoverage(
  value: unknown,
  configuration: ConfigurationCoverage,
): ModelPolicyCoverage | null {
  const record = object(value);
  if (!record) return null;
  const fields = Object.keys(record).sort().join();
  const read: ModelPolicyCoverage | null =
    record.state === "read" &&
    fields === "path,state" &&
    modelPolicyPaths.includes(record.path as ModelPolicyPath)
      ? { state: "read", path: record.path as ModelPolicyPath }
      : (record.state === "absent" || record.state === "not-read") &&
          fields === "state"
        ? { state: record.state as "absent" | "not-read" }
        : record.state === "rejected" &&
            fields === "problem,state" &&
            typeof record.problem === "string"
          ? { state: "rejected", problem: record.problem }
          : null;
  const reached =
    configuration.state === "valid"
      ? configuration.version === 3
      : configuration.state === "not-read"
        ? false
        : null;
  return read && (reached === null || reached === (read.state !== "not-read"))
    ? read
    : null;
}

type CoverageEntry = {
  configuration: ConfigurationCoverage;
  modelPolicy: ModelPolicyCoverage;
  paused: RepositoryPause | null;
  // The entry as the status file holds it.
  recorded: ObjectValue;
};

// The status file's repository entries, or null when any doubt about the
// record makes them unknown rather than guessed: the file is missing,
// unreadable, future-dated, legacy or inconsistent, or lacks a listed
// repository. A pending transaction concerns provider work, not these.
function coverageEntries(
  configuration: HostConfiguration,
  work: ReturnType<typeof readObservation>,
  now: Date,
): Map<string, CoverageEntry> | null {
  const entries = new Map<string, CoverageEntry>();
  const recorded = work.data?.repositories;
  let valid = Array.isArray(recorded);
  if (Array.isArray(recorded))
    for (const value of recorded) {
      const entry = object(value);
      const read = configurationCoverage(entry?.configuration);
      const modelPolicy = read && modelPolicyCoverage(entry?.modelPolicy, read);
      const paused =
        entry?.state === "paused" &&
        pauseCauses.includes(entry.cause as RepositoryPause["cause"]) &&
        typeof entry.reason === "string"
          ? {
              cause: entry.cause as RepositoryPause["cause"],
              reason: entry.reason,
            }
          : null;
      if (
        !entry ||
        typeof entry.repository !== "string" ||
        entries.has(entry.repository) ||
        !read ||
        !modelPolicy ||
        (entry.state === "running"
          ? "cause" in entry ||
            "reason" in entry ||
            read.state !== "valid" ||
            modelPolicy.state === "rejected"
          : paused === null)
      )
        valid = false;
      else
        entries.set(entry.repository, {
          configuration: read,
          modelPolicy,
          paused,
          recorded: entry,
        });
    }
  const updatedAt = work.data?.updatedAt;
  return valid &&
    time(updatedAt) &&
    Date.parse(updatedAt) <= now.getTime() &&
    configuration.repositories.every((repository) => entries.has(repository))
    ? entries
    : null;
}

// Coverage is the last pass's account of each listed repository.
function readCoverage(
  configuration: HostConfiguration,
  work: ReturnType<typeof readObservation>,
  entries: Map<string, CoverageEntry> | null,
): Coverage {
  return {
    observation: entries
      ? { ...work.observation, at: work.data!.updatedAt as string }
      : unavailable(
          "status.json",
          work.observation.problem ??
            "missing, legacy or inconsistent coverage observation",
        ),
    repositories: configuration.repositories.map((repository) => ({
      repository,
      configuration: entries ? entries.get(repository)!.configuration : null,
      modelPolicy: entries ? entries.get(repository)!.modelPolicy : null,
      paused: entries ? entries.get(repository)!.paused : null,
    })),
  };
}

// The owner waits a status file entry records: null, or undefined when they
// are not what a pass writes.
function ownerWaits(value: unknown): OwnerWaits | null | undefined {
  if (value === null) return null;
  const record = object(value);
  const issues = record?.issues;
  if (
    !record ||
    Object.keys(record).sort().join() !== "issues,label" ||
    typeof record.label !== "string" ||
    !Array.isArray(issues)
  )
    return undefined;
  const read = issues.map(object);
  return read.every(
    (issue, index) =>
      issue &&
      Object.keys(issue).sort().join() === "number,title,url" &&
      count(issue.number) &&
      issue.number > 0 &&
      (index === 0 || issue.number > (read[index - 1]!.number as number)) &&
      typeof issue.title === "string" &&
      typeof issue.url === "string",
  )
    ? {
        label: record.label,
        issues: read.map((issue) => ({
          number: issue!.number as number,
          title: issue!.title as string,
          url: issue!.url as string,
        })),
      }
    : undefined;
}

function unresolvedRun(value: unknown): UnresolvedRun | null {
  const record = object(value);
  return record &&
    Object.keys(record).sort().join() ===
      "issue,limitAt,phase,repository,resultPosted,runKind,startedAt" &&
    typeof record.repository === "string" &&
    count(record.issue) &&
    record.issue > 0 &&
    runKindNames.includes(record.runKind as RunKindName) &&
    time(record.startedAt) &&
    time(record.limitAt) &&
    runPhases.includes(record.phase as RunPhase) &&
    typeof record.resultPosted === "boolean"
    ? {
        repository: record.repository,
        issue: record.issue,
        runKind: record.runKind as RunKindName,
        startedAt: record.startedAt,
        limitAt: record.limitAt,
        phase: record.phase as RunPhase,
        resultPosted: record.resultPosted,
      }
    : null;
}

// A run is overdue once its limit is at or before `now`.
export const isOverdue = (run: UnresolvedRun, now: Date) =>
  Date.parse(run.limitAt) <= now.getTime();

// The overdue runs as of `now`, the earliest limit first.
export function overdueRuns<Run extends UnresolvedRun>(
  runs: Run[],
  now: Date,
): Run[] {
  return runs
    .filter((run) => isOverdue(run, now))
    .sort(
      (a, b) =>
        Date.parse(a.limitAt) - Date.parse(b.limitAt) ||
        a.repository.localeCompare(b.repository) ||
        a.issue - b.issue,
    );
}

// Health is the last pass's account too, unavailable whenever coverage is
// and whenever the file does not record it. Its overdue runs are those as of
// the command's observation.
function readHealth(
  configuration: HostConfiguration,
  work: ReturnType<typeof readObservation>,
  entries: Map<string, CoverageEntry> | null,
  runs: UnresolvedRun[] | null,
  now: Date,
): Health {
  const health = new Map<
    string,
    { pass: PassHealth; ownerWaits: OwnerWaits | null }
  >();
  for (const [repository, { recorded }] of entries ?? []) {
    const pass = passHealth(recorded.pass);
    const waits = ownerWaits(recorded.ownerWaits);
    if (pass && waits !== undefined)
      health.set(repository, { pass, ownerWaits: waits });
  }
  const known =
    entries !== null && health.size === entries.size && runs !== null;
  return {
    observation: known
      ? { ...work.observation, at: work.data!.updatedAt as string }
      : unavailable(
          "status.json",
          work.observation.problem ??
            "missing, legacy or inconsistent health observation",
        ),
    repositories: configuration.repositories.map((repository) => ({
      repository,
      pass: known ? health.get(repository)!.pass : null,
      ownerWaits: known ? health.get(repository)!.ownerWaits : null,
    })),
    overdueRuns: known ? overdueRuns(runs, now) : null,
  };
}

// The status file's credentials as the factory computed them. The command
// reads no credential copy and adds no staleness limit of its own.
function readCredentials(
  configuration: HostConfiguration,
  work: ReturnType<typeof readObservation>,
  now: Date,
): BudgetCredentials {
  const credentials = object(work.data?.credentials);
  if (
    credentials &&
    (credentialHealths as readonly unknown[]).includes(credentials.health) &&
    time(credentials.observedAt) &&
    Date.parse(credentials.observedAt) <= now.getTime() &&
    object(credentials.providers) &&
    object(credentials.runKinds) &&
    Array.isArray(credentials.problems)
  )
    return credentials as Credentials;
  return {
    health: "unknown",
    observedAt: null,
    providers: Object.fromEntries(
      Object.keys(configuration.providers).map((provider) => [
        provider,
        {
          health: "unknown",
          loginExpiry: "unknown",
          renewalDueAt: "unknown",
          lastRenewal: "unknown",
        },
      ]),
    ),
    runKinds: Object.fromEntries(
      runKindNames.map((kind) => [
        kind,
        { health: "unknown", missingPermissions: "unknown" },
      ]),
    ) as Credentials["runKinds"],
    problems: [
      `status.json: ${work.observation.problem ?? "missing, legacy or inconsistent credential observation"}`,
    ],
  };
}

export async function readBudget(
  configuration: HostConfiguration,
  ports: Pick<StatusPorts, "now" | "readUsage">,
): Promise<LaunchBudget> {
  return (await observe(configuration, ports)).budget;
}

export type Fact<T> =
  { state: "known"; value: T } | { state: "unavailable"; problem: string };

export type ViewRun = UnresolvedRun & { model: Fact<Model> };

export type ViewFacts = {
  runs: Fact<ViewRun[]>;
  repositories: {
    repository: string;
    readyQueue: Fact<ReadyItem[]>;
    lastClaim: Fact<RunMark | null>;
  }[];
};

export type Observed = { budget: LaunchBudget; view: ViewFacts };

// The launch budget `status` prints and the live view's facts, from one
// reading of the host's observations.
export async function observe(
  configuration: HostConfiguration,
  ports: Pick<StatusPorts, "now" | "readUsage">,
): Promise<Observed> {
  const now = ports.now();
  const observedAt = now.toISOString();
  const workFile = readObservation(configuration.stateDirectory, "status.json");
  const storedRuns = workFile.data?.unresolvedRuns;
  const decoded = Array.isArray(storedRuns)
    ? storedRuns.map(unresolvedRun)
    : null;
  const runs = decoded?.every((run) => run !== null) ? decoded : null;
  const usageFile = readObservation(configuration.stateDirectory, "usage.json");
  const ownerFile = readObservation(configuration.stateDirectory, "owner.json");
  const checkpoint = readObservation(
    configuration.stateDirectory,
    "events-state.json",
  );
  const pending = checkpoint.data?.pending !== undefined;
  const entries = coverageEntries(configuration, workFile, now);
  const registry = createRegistry(
    configuration.providers,
    configuration.models,
  );
  const budget = {
    version: 1 as const,
    observedAt,
    release: readRelease(workFile, now),
    attachmentUploadCredential: {
      configured: configuration.attachmentUploadCredential !== undefined,
    },
    capacity: readCapacity(configuration, workFile, pending, now),
    coverage: readCoverage(configuration, workFile, entries),
    modelAdvice: readModelAdvice(configuration, workFile, pending, entries),
    health: readHealth(configuration, workFile, entries, runs, now),
    credentials: readCredentials(configuration, workFile, now),
    models: registry.modelFacts,
    providers: await Promise.all(
      Object.entries(configuration.providers).map(
        async ([provider, { cap }]): Promise<BudgetProvider> => {
          const candidates = [
            workFile,
            ...(checkpoint.data?.version === 1 ? [checkpoint] : []),
          ]
            .flatMap((file) => {
              const entries = file.data?.providers;
              const matches = Array.isArray(entries)
                ? entries.filter(
                    (entry) => object(entry)?.provider === provider,
                  )
                : [];
              const entry = matches.length === 1 ? object(matches[0]) : null;
              return entry &&
                time(entry.observedAt) &&
                Date.parse(entry.observedAt) <= now.getTime()
                ? [
                    {
                      entry,
                      observation: {
                        ...file.observation,
                        at: entry.observedAt,
                      },
                    },
                  ]
                : [];
            })
            .sort(
              (a, b) =>
                Date.parse(b.observation.at!) - Date.parse(a.observation.at!),
            );
          const selected = candidates[0];
          const work = selected?.entry ?? null;
          const workKnown =
            !pending &&
            work !== null &&
            work.counting === "non-ended-runs" &&
            count(work.running) &&
            count(work.paused) &&
            count(work.retained) &&
            work.paused <= work.retained + work.running &&
            count(work.cap) &&
            work.free === Math.max(0, work.cap - work.running);
          const running = workKnown ? (work.running as number) : null;
          const paused = workKnown ? (work.paused as number) : null;
          const retained =
            workKnown && count(work.retained) ? work.retained : null;
          const workObservation = workKnown
            ? {
                ...selected!.observation,
                ...(workFile.observation.problem && {
                  problem: `status.json: ${workFile.observation.problem}`,
                }),
              }
            : unavailable(
                selected?.observation.source ?? "status.json",
                pending
                  ? "pending operational transaction; host recovery required"
                  : (workFile.observation.problem ??
                      "missing, legacy or inconsistent provider observation"),
              );

          const storedUsage = object(usageFile.data?.[provider]);
          const snapshotUsage = object(work?.usage);
          const usageEntry =
            storedUsage ??
            (snapshotUsage &&
            (snapshotUsage.state === "known" ||
              snapshotUsage.state === "unknown")
              ? {
                  reading:
                    snapshotUsage.state === "known"
                      ? snapshotUsage.reading
                      : null,
                  hold: work?.usageHold,
                }
              : null);
          const usageSource = storedUsage
            ? usageFile.observation
            : (selected?.observation ?? usageFile.observation);
          const cachedReading = usageReading(usageEntry?.reading);
          const cachedHold = usageHold(usageEntry?.hold);
          const usageKnown =
            !pending &&
            usageEntry !== null &&
            (usageEntry.reading === null || cachedReading !== null) &&
            (usageEntry.hold === null || cachedHold !== null) &&
            (!cachedReading || Date.parse(cachedReading.at) <= now.getTime());
          let reading = usageKnown ? fresh(cachedReading, now) : null;
          let usageObserved = usageKnown;
          let usageObservation = usageKnown
            ? {
                ...usageSource,
                at: cachedReading?.at ?? usageSource.at,
                ...((cachedReading && !reading) || !storedUsage
                  ? {
                      problem: [
                        !storedUsage &&
                          `usage.json: ${usageFile.observation.problem ?? "missing provider usage"}`,
                        cachedReading && !reading && "cached usage expired",
                      ]
                        .filter(Boolean)
                        .join("; "),
                    }
                  : {}),
              }
            : unavailable(
                "usage.json",
                usageFile.observation.problem ??
                  "missing or inconsistent provider usage",
              );
          const storedFailure = usageFailure(usageEntry?.failure);
          const failureAt = usageFailureTime(usageEntry?.failureAt);
          if (ports.readUsage) {
            if (
              time(usageEntry?.nextRead) &&
              Date.parse(usageEntry.nextRead) > now.getTime()
            ) {
              usageObservation = withProblem(
                { ...usageObservation, at: storedFailure ? failureAt : null },
                `usage read deferred until ${usageEntry.nextRead}`,
              );
              if (storedFailure)
                usageObservation = withProblem(usageObservation, storedFailure);
            } else {
              try {
                const window = await ports.readUsage(provider);
                const at = ports.now().toISOString();
                const liveReading = window && usageReading({ ...window, at });
                if (liveReading) {
                  reading = liveReading;
                  usageObserved = true;
                  usageObservation = {
                    state: "current",
                    source: "provider",
                    at: liveReading.at,
                  };
                } else
                  usageObservation = withProblem(
                    { ...usageObservation, at },
                    "no-window",
                  );
              } catch (error) {
                usageObservation = withProblem(
                  { ...usageObservation, at: ports.now().toISOString() },
                  usageReadFailure(error),
                );
              }
            }
          } else if (storedFailure)
            usageObservation = withProblem(
              { ...usageObservation, at: failureAt },
              storedFailure,
            );
          const projectionTime = ports.now();
          reading = fresh(reading, projectionTime);
          if (
            cachedReading &&
            !reading &&
            !usageObservation.problem?.includes("expired")
          )
            usageObservation = withProblem(
              usageObservation,
              "cached usage expired",
            );
          // The hold is independent evidence even if its cached reading is damaged.
          const hold = usageHoldAfter(
            pending ? null : cachedHold,
            reading,
            projectionTime,
            configuration.usage,
          );

          const storedOwner = object(
            object(ownerFile.data?.providers)?.[provider],
          );
          const ownerEntry =
            storedOwner ??
            (work && "ownerHold" in work && "reserve" in work
              ? { hold: work.ownerHold, reserve: work.reserve }
              : null);
          const ownerSource = storedOwner
            ? ownerFile.observation
            : (selected?.observation ?? ownerFile.observation);
          // A damaged record cannot erase positive hold evidence from the
          // last operational observation. An explicit recorded null can.
          const held =
            ownerHold(ownerEntry?.hold) ??
            (ownerEntry?.hold !== null ? ownerHold(work?.ownerHold) : null);
          const reserve = ownerReserve(ownerEntry?.reserve);
          const ownerKnown =
            !pending &&
            ownerEntry !== null &&
            (ownerEntry.hold === null || held !== null) &&
            (ownerEntry.reserve === null || reserve !== null);
          const control: OwnerControl | null = ownerEntry
            ? {
                hold: held,
                reserve:
                  reserve &&
                  reserveExpiry(
                    provider,
                    reserve,
                    configuration.usage,
                    reading,
                    projectionTime,
                  ) === null
                    ? reserve
                    : null,
              }
            : null;
          const projected = providerStatus(
            provider,
            projectionTime.toISOString(),
            reading,
            hold,
            control,
            configuration.usage,
            running ?? 0,
            paused ?? 0,
          );
          const claimsHeld =
            projected.ownerHold !== null ||
            projected.pauseAtThreshold ||
            (ownerKnown && projected.claimsHeld)
              ? true
              : ownerKnown && usageObserved
                ? false
                : null;
          const continuation = providerStatus(
            provider,
            projectionTime.toISOString(),
            reading,
            hold,
            null,
            configuration.usage,
            0,
            0,
          );
          return {
            ...projected,
            cap,
            counting: "non-ended-runs",
            running,
            free: running === null ? null : Math.max(0, cap - running),
            paused,
            retained,
            claimsHeld,
            pausedRecoveryUsageHeld:
              continuation.claimsHeld || usageObserved
                ? continuation.claimsHeld
                : null,
            launchPermission: "not-established",
            thresholds: {
              ...projected.thresholds,
              effectiveDrainThreshold: ownerKnown
                ? projected.thresholds.effectiveDrainThreshold
                : null,
            },
            pauseAtThreshold:
              projected.pauseAtThreshold || usageObserved
                ? projected.pauseAtThreshold
                : null,
            drained:
              claimsHeld === true && running !== null
                ? running === 0
                : claimsHeld === false
                  ? false
                  : null,
            draining:
              claimsHeld === true && running !== null
                ? running > 0
                : claimsHeld === false
                  ? false
                  : null,
            spareUsage: spareUsage(
              reading,
              projectionTime.toISOString(),
              configuration.usage.drainThreshold,
            ),
            reason: claimsHeld === null ? "unavailable" : projected.reason,
            nextAction:
              claimsHeld === true
                ? projected.nextAction
                : claimsHeld === null || running === null
                  ? "inspect-observations"
                  : projected.nextAction,
            observations: {
              work: workObservation,
              usage: usageObservation,
              owner: ownerKnown
                ? {
                    ...ownerSource,
                    ...(!storedOwner && {
                      problem: `owner.json: ${ownerFile.observation.problem ?? "missing provider control"}`,
                    }),
                  }
                : unavailable(
                    "owner.json",
                    pending
                      ? "pending operational transaction; host recovery required"
                      : (ownerFile.observation.problem ??
                          "missing or inconsistent provider owner control"),
                  ),
            },
          };
        },
      ),
    ),
  };
  return {
    budget: {
      ...budget,
      narrowerModels: narrowerModels(
        configuration,
        registry,
        budget.providers,
        ports.now(),
      ),
    },
    view: readViewFacts(configuration, workFile, entries, runs),
  };
}

const unavailableFact = (problem: string) =>
  ({ state: "unavailable", problem }) as const;

function readyItems(value: unknown): Fact<ReadyItem[]> {
  if (value === undefined)
    return unavailableFact("the status file predates the ready queue");
  if (value === null)
    return unavailableFact("the pass read none of its issues");
  if (!Array.isArray(value)) return unavailableFact("inconsistent ready queue");
  const items: ReadyItem[] = [];
  for (const raw of value) {
    const item = object(raw);
    if (
      !item ||
      Object.keys(item).sort().join() !== "issue,readySince" ||
      !count(item.issue) ||
      item.issue === 0 ||
      !time(item.readySince)
    )
      return unavailableFact("inconsistent ready queue");
    items.push({ issue: item.issue, readySince: item.readySince });
  }
  return { state: "known", value: items };
}

// The run's recorded model, matched by its repository, issue and start.
function runModel(run: UnresolvedRun, recorded: unknown): Fact<Model> {
  if (!Array.isArray(recorded))
    return unavailableFact("the status file predates run models");
  for (const value of recorded) {
    const entry = object(value);
    if (
      entry?.repository === run.repository &&
      entry.issue === run.issue &&
      entry.startedAt === run.startedAt &&
      typeof entry.provider === "string" &&
      typeof entry.model === "string" &&
      typeof entry.effort === "string"
    )
      return {
        state: "known",
        value: {
          provider: entry.provider,
          model: entry.model,
          effort: entry.effort,
        },
      };
  }
  return unavailableFact("no recorded model");
}

function readViewFacts(
  configuration: HostConfiguration,
  work: ReturnType<typeof readObservation>,
  entries: Map<string, CoverageEntry> | null,
  runs: UnresolvedRun[] | null,
): ViewFacts {
  const problem =
    work.observation.problem ??
    "missing, legacy or inconsistent coverage observation";
  return {
    runs:
      entries && runs
        ? {
            state: "known",
            value: runs.map((run) => ({
              ...run,
              model: runModel(run, work.data!.runModels),
            })),
          }
        : unavailableFact(
            entries ? "missing or inconsistent unresolved runs" : problem,
          ),
    repositories: configuration.repositories.map((repository) => {
      const entry = entries?.get(repository)?.recorded;
      const claim = entry && runMark(entry.lastClaim);
      const missing = !entry
        ? problem
        : entry.lastClaim === undefined
          ? "the status file predates the latest claim"
          : "inconsistent latest claim";
      return {
        repository,
        readyQueue: entry
          ? readyItems(entry.readyQueue)
          : unavailableFact(problem),
        lastClaim:
          claim === undefined
            ? unavailableFact(missing)
            : { state: "known", value: claim },
      };
    }),
  };
}

function isModelAdmission(value: unknown): value is ModelAdmission {
  const entry = object(value);
  if (
    !entry ||
    typeof entry.repository !== "string" ||
    !count(entry.issue) ||
    entry.issue === 0 ||
    (entry.modelDecision !== undefined && !object(entry.modelDecision))
  )
    return false;
  if (entry.kind === "skip") return typeof entry.reason === "string";
  const actual = object(entry.actual);
  return (
    entry.kind === "launch" &&
    typeof entry.selection === "string" &&
    (entry.attempt === 1 || entry.attempt === 2) &&
    (entry.diversity === undefined || entry.diversity === "unavailable") &&
    runKindNames.includes(entry.runKind as RunKindName) &&
    actual !== null &&
    [actual.provider, actual.model, actual.effort].every(
      (field) => typeof field === "string",
    )
  );
}

function readModelAdvice(
  configuration: HostConfiguration,
  work: ReturnType<typeof readObservation>,
  pending: boolean,
  coverage: Map<string, CoverageEntry> | null,
): ModelAdvice {
  const recorded = work.data?.modelAdmissions;
  const at = work.data?.updatedAt;
  const known =
    !pending &&
    coverage !== null &&
    time(at) &&
    Array.isArray(recorded) &&
    recorded.every(isModelAdmission);
  return {
    observation: known
      ? { ...work.observation, at }
      : unavailable(
          "status.json",
          pending
            ? "pending operational transaction; host recovery required"
            : (work.observation.problem ??
                "missing, legacy or inconsistent admission observation"),
        ),
    admissions: known
      ? recorded.filter(({ repository }) =>
          configuration.repositories.includes(repository),
        )
      : null,
    providerOnly: {
      state: "partial",
      missingContext: [
        "repository model policy",
        "selection stage and continuation",
        "issue model label",
        "requested review diversity",
        "shared admission gates",
      ],
    },
    launchPermission: "not-established",
  };
}

// Each model the host declares narrower than another, with the factory's
// stand-in step run over the provider facts this command projected: their
// usage, live with `--live-usage`, holds, owner control and running counts.
function narrowerModels(
  configuration: HostConfiguration,
  registry: Registry,
  providers: BudgetProvider[],
  now: Date,
): NarrowerModel[] {
  const byName = new Map(
    providers.map((provider) => [provider.provider, provider]),
  );
  const running = new Map(
    providers.map((provider) => [provider.provider, provider.running ?? 0]),
  );
  const facts = {
    now: now.toISOString(),
    usage: Object.fromEntries(
      providers.map((provider) => [
        provider.provider,
        provider.usage.state === "known" ? provider.usage.reading : null,
      ]),
    ),
    holds: Object.fromEntries(
      providers.map((provider) => [provider.provider, provider.usageHold]),
    ),
    owners: Object.fromEntries(
      providers.map((provider) => [
        provider.provider,
        { hold: provider.ownerHold, reserve: provider.reserve },
      ]),
    ),
    settings: {
      caps: Object.fromEntries(
        providers.map((provider) => [provider.provider, provider.cap]),
      ),
      drainThreshold: configuration.usage.drainThreshold,
      pauseThreshold: configuration.usage.pauseThreshold,
    },
  };
  return registry.modelFacts.catalog.flatMap(
    ({ identity, narrowerThan }): NarrowerModel[] => {
      if (!narrowerThan) return [];
      // Configuration validation resolved every identity in a pair.
      const chosen = registry.resolveModel(identity) as Model;
      const involved = new Set([
        chosen.provider,
        ...narrowerThan.map((broader) => broader.split("/")[0]),
      ]);
      const unavailable = [...involved].flatMap((name) => {
        const provider = byName.get(name)!;
        return [
          provider.running === null && `${name} work`,
          provider.observations.usage.state === "unavailable" &&
            `${name} usage`,
          provider.observations.owner.state === "unavailable" &&
            `${name} owner control`,
        ].filter((fact): fact is string => typeof fact === "string");
      });
      if (unavailable.length > 0)
        return [
          {
            model: identity,
            narrowerThan,
            pick: { state: "unknown", unavailable },
          },
        ];
      const step = freshStandIn(chosen, facts, running, registry);
      return [
        {
          model: identity,
          narrowerThan,
          pick: step.standIn
            ? {
                state: "stand-in",
                runs: step.model,
                reason: step.standIn.reason,
                declined: step.declined,
              }
            : {
                state: "chosen model",
                runs: step.model,
                chosenCannotLaunch: step.chosenCannotLaunch,
                declined: step.declined,
              },
        },
      ];
    },
  );
}

function withProblem(observation: Observation, problem: string): Observation {
  return {
    ...observation,
    problem: [observation.problem, problem].filter(Boolean).join("; "),
  };
}

export function formatStatus(budget: LaunchBudget): string {
  const value = (entry: unknown) =>
    entry === null ? "unavailable" : JSON.stringify(entry);
  // A credential fact, or `unknown` as it stands.
  const fact = (entry: unknown) =>
    typeof entry === "string" ? entry : JSON.stringify(entry);
  // An available observation's null is a fact of its own; overdue runs are
  // null only while it is unavailable.
  const health = (entry: unknown) =>
    budget.health.overdueRuns === null ? "unavailable" : JSON.stringify(entry);
  return [
    `Observed ${budget.observedAt}; not a launch grant or reservation.`,
    `models=${JSON.stringify(budget.models)}`,
    `The provider-only model advice is partial. Missing context includes ${budget.modelAdvice.providerOnly.missingContext.join(", ")}.`,
    ...budget.narrowerModels.map(pickText),
    ...[
      { name: "host", ...budget.capacity.host },
      ...budget.capacity.repositories.map(({ repository, ...counts }) => ({
        name: repository,
        ...counts,
      })),
    ].map(
      ({ name, implement, runKinds }) =>
        `${name}: implement limit=${implement.limit === null ? "unset" : implement.limit} running=${value(implement.running)} free=${implement.limit === null && implement.running !== null ? "unlimited" : value(implement.free)} runKinds=${value(runKinds)}`,
    ),
    `capacity observation=${JSON.stringify(budget.capacity.observation)}`,
    ...budget.coverage.repositories.map(
      ({ repository, configuration, modelPolicy, paused }) =>
        `${repository}: configuration=${value(configuration)} modelPolicy=${value(modelPolicy)} paused=${configuration === null ? "unavailable" : paused === null ? "none" : JSON.stringify(paused)}`,
    ),
    `coverage observation=${JSON.stringify(budget.coverage.observation)}`,
    ...budget.health.repositories.map(
      ({ repository, pass, ownerWaits }) =>
        `${repository}: pass=${health(pass)} ownerWaits=${health(ownerWaits)}`,
    ),
    `overdue runs=${budget.health.overdueRuns === null ? "unavailable" : budget.health.overdueRuns.length}`,
    ...(budget.health.overdueRuns ?? []).map(
      ({ repository, issue, ...run }) =>
        `  ${repository}#${issue}: runKind=${run.runKind} phase=${run.phase} startedAt=${run.startedAt} limitAt=${run.limitAt} resultPosted=${run.resultPosted}`,
    ),
    `health observation=${JSON.stringify(budget.health.observation)}`,
    `model admission observation=${JSON.stringify(budget.modelAdvice.observation)}`,
    ...(budget.modelAdvice.admissions ?? []).map(admissionText),
    ...budget.providers.flatMap((provider) => [
      `${provider.provider}: cap=${provider.cap} running=${value(provider.running)} free=${value(provider.free)} paused=${value(provider.paused)} retained=${value(provider.retained)}`,
      ...[
        "usage",
        "usageHold",
        "ownerHold",
        "reserve",
        "thresholds",
        "claimsHeld",
        "pausedRecoveryUsageHeld",
        "launchPermission",
        "pauseAtThreshold",
        "drained",
        "draining",
        "spareUsage",
        "reason",
        "nextAction",
        "observations",
      ].map(
        (key) => `  ${key}=${value(provider[key as keyof BudgetProvider])}`,
      ),
    ]),
    `release=${JSON.stringify(budget.release)}`,
    `attachment-upload credential configured=${budget.attachmentUploadCredential.configured}`,
    `credentials health=${budget.credentials.health} observedAt=${value(budget.credentials.observedAt)}`,
    ...Object.entries(budget.credentials.providers).map(
      ([provider, { health, loginExpiry, renewalDueAt, lastRenewal }]) =>
        `  ${provider}: health=${health} loginExpiry=${loginExpiry} renewalDueAt=${renewalDueAt} lastRenewal=${fact(lastRenewal)}`,
    ),
    ...Object.entries(budget.credentials.runKinds).map(
      ([kind, { health, missingPermissions }]) =>
        `  ${kind}: health=${health} missingPermissions=${fact(missingPermissions)}`,
    ),
    `  problems=${JSON.stringify(budget.credentials.problems)}`,
  ].join("\n");
}

function admissionText(entry: ModelAdmission): string {
  const outcome =
    entry.kind === "launch"
      ? `selected ${entry.actual.provider}/${entry.actual.model}@${entry.actual.effort} (${entry.selection}, ${entry.runKind} attempt ${entry.attempt})`
      : `waits: ${entry.reason}`;
  const details = [
    entry.modelDecision &&
      `modelDecision=${JSON.stringify(entry.modelDecision)}`,
    entry.kind === "launch" &&
      entry.standIn &&
      `standIn=${JSON.stringify(entry.standIn)}`,
    entry.kind === "launch" &&
      entry.diversity === "unavailable" &&
      !entry.modelDecision?.diversity &&
      "provider diversity was unavailable",
  ].filter(Boolean);
  return [`${entry.repository}#${entry.issue}: ${outcome}`, ...details].join(
    " · ",
  );
}

// A provider-only pace comparison for a hypothetical host default.
function pickText({ model, pick }: NarrowerModel): string {
  const prefix = `narrower ${model}:`;
  if (pick.state === "unknown")
    return `${prefix} pick unknown; unavailable: ${pick.unavailable.join(", ")}`;
  const percent = (value: number) => Math.round(value * 10) / 10;
  const identity = `${pick.runs.provider}/${pick.runs.model}@${pick.runs.effort}`;
  if (pick.state === "stand-in")
    return `${prefix} host-default pace candidate ${identity}; ${standInReason(pick.reason)}`;
  if (pick.chosenCannotLaunch !== null)
    return `${prefix} provider gate for ${identity}; ${pick.chosenCannotLaunch}`;
  const declined = pick.declined.map((entry) => {
    switch (entry.kind) {
      case "outside capabilities":
        return `${entry.broader} is outside this host's capabilities (${entry.reason})`;
      case "implemented the change":
        return `${entry.broader} implemented the change`;
      case "cannot launch":
        return `${entry.broader} cannot launch (${entry.reason})`;
      case "no spare usage": {
        const spare = entry.spareUsage;
        return spare.state === "unknown"
          ? `${entry.broader} spare usage unknown (${spare.reason})`
          : `${entry.broader} has no spare usage (${spare.reason}, ${percent(spare.pace.used)}% used, ${percent(spare.pace.elapsed)}% elapsed)`;
      }
    }
  });
  return `${prefix} host-default pace keeps ${identity}; ${declined.join("; ")}`;
}
