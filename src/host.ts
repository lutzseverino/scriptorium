// The host runner: each pass reads every repository the host configuration
// lists, asks the decision core what to do across all of them, and carries
// the decisions out through each repository's hosting platform, its clone and
// the providers' sandboxes.
import { randomUUID } from "node:crypto";
import type { Publication } from "./contract-publication.ts";
import {
  ContractPublicationHold,
  ContractPublicationStop,
} from "./contract-protocol.ts";
import {
  fileFindings,
  findingTarget,
  withFindings,
  type FindingRecord,
  type FindingTarget,
} from "./findings.ts";
import {
  noTriageTrigger,
  trustedFinding,
  triageTrigger,
  type Provenance,
} from "./triggers.ts";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import {
  PlatformError,
  type ConnectOptions,
  type ConnectionWithLinkAdditions,
} from "@lutzseverino/postern";
import {
  updateClone,
  prepareRunClone,
  readRunCloneBranch,
  readRecovery,
  removeRunClone as removeRunCloneDirectory,
  type Git,
  type GitOptions,
} from "./clone.ts";
import {
  enabledRunKinds,
  FactoryConfigurationError,
  factoryConfigurationPath,
  launchArguments,
  readFactoryConfiguration,
  runKind,
  type FactoryConfiguration,
  type RunKindName,
} from "./factory-configuration.ts";
import {
  askLabels,
  claimLabels,
  exclusionReason,
  gateLabels,
  isStopped,
  stopLabels,
  transition,
  type Labels,
} from "./label-roles.ts";
import { readModelPolicy, type ModelPolicy } from "./model-policy.ts";
import {
  handBackLimit,
  implementationAttemptLimit,
  implementationLimitFailure,
} from "./implementation-attempts.ts";
import {
  planFactory,
  parentRepositories,
  releasedWorkHold,
  pullRequestIdentity,
  implementingProvider,
  providerRunCounts,
  readyQueue,
  type Claim,
  type Continuation,
  type Decision,
  type Issue,
  type ImplementationRefusal,
  type Pause,
  type Repository,
  type Run,
  type Settings,
  type Snapshot,
} from "./factory.ts";
import {
  ownedPullRequests,
  repositoryHold,
  repositoryGate,
  observeHolds,
} from "./repository-holds.ts";
import {
  platformFailureDetail,
  relationshipSections,
  repositoryPlatform,
  runBranch,
  type RepositoryPlatform,
  type InputResume,
} from "./platform.ts";
import {
  attachmentUploadEnvironment,
  attachmentUploadToken,
  githubTokens,
  runKindPermissions,
  sandboxEnvironment,
  version2Permissions,
  writeSandboxToken,
  writeSandboxAttachmentToken,
  type TokenCommand,
} from "./github-token.ts";
import type { HostConfiguration } from "./host-configuration.ts";
import { ImageStorageHold, type ImageStorageStatus } from "./image-storage.ts";
import type { Retention } from "./image-retention.ts";
import type { LaunchRequest, LaunchResult, Registry } from "./providers.ts";
import type { UsageWindow } from "./providers/usage.ts";
import {
  mergeHead,
  observeEnding,
  observeOwnership,
  type EndingReads,
} from "./run-ending.ts";
import {
  postedLabels,
  readRunResult,
  resultFile,
  resultGuidance,
  resultPost,
  sandboxResultDirectory,
} from "./run-result.ts";
import { createOwner } from "./owner.ts";
import { createRedactor } from "./redaction.ts";
import { pauseDeadline } from "./pause.ts";
import { followRunLog, readLogEnd } from "./run-log.ts";
import { prompt } from "./prompt.ts";
import type { ReleaseIdentity } from "./release-identity.ts";
import {
  hostStatus,
  readRecorded,
  unknownPassHealth,
  writeStatus,
  type ConfigurationCoverage,
  type ModelPolicyCoverage,
  type OwnerWaits,
  type PassHealth,
  type PauseCause,
  type RepositoryPause,
  type RunMark,
  type UnresolvedRun,
} from "./status.ts";
import { credentialHealth, readCredentialObservations } from "./credentials.ts";
import { createUsage } from "./usage.ts";
import { createQuota, permissionRefusal, QuotaHeld } from "./quota.ts";
import { createGitHubQuotaObservation } from "./github-quota-observation.ts";
import {
  CommentPublicationHold,
  modelAdmissionHold,
  stopAction,
  type Action,
  type StopProjection,
  type Phase,
  type ResultPlacement,
  type RunUpdate,
} from "./run-comment.ts";
import { createActionRequests } from "./action-requests.ts";
import { createEvents, providerStatus } from "./events.ts";
import {
  createRunner,
  type EntryPointRequest,
  type EntryPointResult,
} from "./runner.ts";
import { githubRunnerReads } from "./runner-github.ts";
import { reconcilePublicationHold } from "./hold-comments.ts";
import { silentWaitMilliseconds, silentWaitMinutes } from "./wait.ts";

export type HostPorts = {
  release?: ReleaseIdentity;
  // Connects to the hosting platform of the repository at the remote URL,
  // throwing a `PlatformError` with reason `unsupported` for a remote no
  // platform adapter serves.
  connect(remote: string, options: ConnectOptions): ConnectionWithLinkAdditions;
  // Runs Git in `cwd`, authenticating to GitHub as the token's holder, and
  // reaching remotes over HTTPS alone unless `local` reads a local repository
  // the host owns.
  git(
    token: string,
    cwd: string,
    args: string[],
    options?: GitOptions,
  ): Promise<string>;
  // Runs the host's token command for the repository, narrowed to the
  // permissions for a sandbox's token, and resolves the token it printed.
  token: TokenCommand;
  // The URL the repository is cloned from, which names its platform.
  remoteUrl(repository: string): string;
  // Builds the sandbox image over the repository's toolchain Dockerfile, with
  // the host's image builder, and resolves its tag.
  buildImage(dockerfile: string): Promise<string>;
  // Private diagnostics of the last storage admission decision.
  imageStorageStatus?(): ImageStorageStatus | undefined;
  // Removes the factory's obsolete sandbox images beyond the host's
  // allowance, keeping every `current` and `running` image and every image a
  // container uses. Rejects, removing nothing, when its inventory fails.
  retainImages(current: string[], running: string[]): Promise<Retention>;
  // Prunes the factory builder's cache past the host's minimum age when the
  // host builds there, and resolves the space freed, or null when nothing was.
  pruneBuildCache(): Promise<string | null>;
  // The provider's usage as its adapter reads it, rejecting with a
  // `UsageReadError` when the provider refuses the read.
  readUsage(provider: string): Promise<UsageWindow | null>;
  // Resolves or rejects when the run's agent exits.
  launch(provider: string, request: LaunchRequest): Promise<LaunchResult>;
  // Removes every sandbox container on the host before it returns.
  stopSandboxes(): void;
  // Prints the runner account's token for a repository this host is the
  // runner of, and runs one of Repo Canon's entry points with it. Required
  // when the host configuration names runner repositories.
  runnerToken?(repository: string): Promise<string>;
  runEntryPoint?(request: EntryPointRequest): Promise<EntryPointResult>;
  // Removes the named container, running or not, if there is one.
  removeContainer?(name: string): Promise<void>;
  now(): Date;
  // Writes a line to the process log.
  report(line: string): void;
};

// The repository's sandbox Dockerfile, fixed by the factory.
export const dockerfilePath = ".scriptorium/Dockerfile";

type HostRun = Run & {
  provenance?: Provenance;
  // A launch's result identity is independent of the provenance a relaunch
  // retains for filing attribution. Persist it before publication can retry.
  resultId?: string;
  // A publication stop replaces this brief identity. Retain the withdrawal
  // alongside the stop identity until its required report write succeeds.
  withdrawnResultId?: string;
  // Its run result's comment and labels landed; retain the link while the
  // run report retries, including across a restart.
  resultLink?: string;
  resultPlacement?: ResultPlacement;
  // Its run result and report are published completely.
  resultPosted?: true;
  // What became of each of its run result's findings, in order.
  findingRecords?: (FindingRecord | undefined)[];
  // The quota pause's label and cached run notice were written successfully.
  quotaNotified?: true;
  publication?: Publication;
  // The host's wait for this result, including the stop it applied, if any.
  publicationWait?: {
    since: string;
    reason: string;
    stopped?: true;
    ownerLabelAdded?: string;
    ownerLabelBaseline?: number | null;
    answered?: true;
    readyAtStop?: true;
  };
  // PR/head pairs whose automatic merge recovery has already launched.
  mergeRelaunchHeads?: string[];
  launchResult?: LaunchResult;
  // Completion or observed issue closure removes the clone after sandbox exit.
  removeClone?: true;
  // Durable evidence that first-launch legacy migration already happened.
  privateClone?: true;
  // Keeps repository conventions available after restart if its config is invalid.
  configuration: FactoryConfiguration;
  base: string;
  // The sandbox image the run launched from.
  image: string;
  // The first attempt's start; a retry continues its pull request.
  pullRequestSince: string;
  // The run's private directory, holding its token directory and the
  // agent's raw log while its agent runs.
  sandbox: string;
  // The token the sandbox's token file holds, narrowed to its run kind; it is
  // never recorded.
  token: string;
  // Resolves once the run's log is published and its directory removed.
  finished: Promise<void>;
  controller: AbortController;
  exitedAt: Date | null;
  stopped: boolean;
  // The pause its stop at the pause threshold fixed, which becomes how it
  // ended once its agent exits, however it exits.
  pausing: Pause | null;
  // A factory restart stopped its sandbox, so it launches again. A paused
  // run, which also launches again, records its pause as how it ended.
  interrupted: boolean;
  // The host no longer holds it.
  settled: boolean;
};

// One repository as this pass found it. An unreadable repository has no
// platform reads this pass, so only its running sandboxes reach the snapshot.
type Pass = {
  name: string;
  paused: RepositoryPause | null;
  // What this pass read from the repository's configuration file.
  configurationFile: ConfigurationCoverage;
  platform: RepositoryPlatform | null;
  image: string | null;
  read: Repository | null;
  configuration: FactoryConfiguration | null;
  // The repository's model policy from the same revision, null without one.
  modelPolicy: ModelPolicy | null;
  // Where this pass read the model policy from.
  modelPolicyFile: ModelPolicyCoverage;
  releaseHold?: number[] | null;
  // Open issues and PRs carrying `labels.hold`; null when the read failed.
  factoryHold?: number[] | null;
  // Open PRs carrying a gate label; null when the read failed.
  gated?: number[] | null;
  // The open issues carrying the version 3 owner label, as this pass read
  // them; null without that label or when the read did not happen.
  ownerWaits: OwnerWaits | null;
  recordedPullRequests?: ReadonlyMap<number, Set<number>>;
};

export function createHost(
  configuration: HostConfiguration,
  registry: Registry,
  ports: HostPorts,
) {
  const { release } = ports;
  const runs: HostRun[] = [];
  const cloneUsers = new Set<HostRun>();
  // Recovered endings that still need their first platform observation.
  const unobserved = new WeakSet<HostRun>();
  // A bad edit pauses pickup, but runs still settle with the last valid conventions.
  const conventions = new Map<string, FactoryConfiguration>();
  // Repositories a pass has read since the host started.
  const visited = new Set<string>();
  // Every token the command prints and every provider credential value a
  // launch delivers stays out of the logs and the status file.
  const redactor = createRedactor();
  const tokens = githubTokens(ports.token, ports.now, redactor);
  const attachmentTokens = configuration.attachmentUploadCredential
    ? githubTokens(
        attachmentUploadToken(configuration.attachmentUploadCredential),
        ports.now,
        redactor,
      )
    : undefined;
  const report = (line: string) => ports.report(redactor.redact(line));
  const runnerTokens = githubTokens(
    async (repository) => {
      if (!ports.runnerToken) throw new Error("the host has no runner token");
      return ports.runnerToken(repository);
    },
    ports.now,
    redactor,
  );
  // Git as the repository's own token holder, a token no sandbox gets. Each
  // call takes the token as it stands, so a long pass outlives none.
  const hostGit =
    (repository: string): Git =>
    async (cwd, args, options) =>
      ports.git(await tokens.get(repository), cwd, args, options);
  const runnerRepositories = new Set(
    (configuration.runner?.repositories ?? []).map((name) =>
      name.toLowerCase(),
    ),
  );
  const isRunner = (name: string) => runnerRepositories.has(name.toLowerCase());
  const runner = createRunner({
    stateDirectory: configuration.stateDirectory,
    repositories: configuration.runner?.repositories ?? [],
    git: hostGit,
    remoteUrl: ports.remoteUrl,
    token: (repository) => runnerTokens.get(repository),
    run: async (request) => {
      if (!ports.runEntryPoint)
        throw new Error("the host cannot run entry points");
      return ports.runEntryPoint(request);
    },
    removeContainer: async (name) => {
      if (!ports.removeContainer)
        throw new Error("the host cannot remove containers");
      return ports.removeContainer(name);
    },
    timeoutMs: configuration.timeLimitMinutes * 60_000,
    now: ports.now,
    report,
    track(work) {
      const tracked = work.catch((error) =>
        report(`runner delivery stopped: ${error}`),
      );
      pending.add(tracked);
      void tracked.finally(() => pending.delete(tracked));
    },
  });
  let started = false;
  let interrupting = false;
  // Why image retention last waited, reported once until it changes.
  let retentionWait: string | null = null;
  // Each repository's pass health, which the first pass takes from the
  // status file the previous process wrote.
  let passHealth = new Map<string, PassHealth>();
  let lastClaims = new Map<string, RunMark>();
  const statusPath = join(configuration.stateDirectory, "status.json");
  const pending = new Set<Promise<void>>();
  const events = createEvents(configuration.stateDirectory);
  const actionRequests = createActionRequests(configuration.stateDirectory);
  let providerReadings: Snapshot["usage"] = {};
  let providerHolds: Snapshot["holds"] = {};
  const settings: Settings = {
    defaultModel: configuration.models.default,
    retryModel: configuration.models.retry,
    ...(configuration.models.triage !== undefined && {
      triageModel: configuration.models.triage,
    }),
    ...(configuration.models.review !== undefined && {
      reviewModel: configuration.models.review,
    }),
    caps: Object.fromEntries(
      Object.entries(configuration.providers).map(([name, { cap }]) => [
        name,
        cap,
      ]),
    ),
    implement: configuration.implement,
    drainThreshold: configuration.usage.drainThreshold,
    pauseThreshold: configuration.usage.pauseThreshold,
    timeLimitMinutes: configuration.timeLimitMinutes,
  };
  const usage = createUsage({
    providers: Object.keys(configuration.providers),
    thresholds: settings,
    read: ports.readUsage,
    now: ports.now,
    report,
    path: join(configuration.stateDirectory, "usage.json"),
    persist(text, readings, holds) {
      providerReadings = readings;
      providerHolds = holds;
      events.commit(providerStatuses(), { file: "usage.json", text });
    },
  });
  const owner = createOwner({
    providers: Object.keys(configuration.providers),
    policy: configuration.usage,
    now: ports.now,
    report,
    stateDirectory: configuration.stateDirectory,
    persist(text, resume) {
      events.commit(providerStatuses(), { file: "owner.json", text }, resume);
    },
  });
  const recent = new Map<string, Pass>();
  const githubQuota = createGitHubQuotaObservation(report);
  const quota = createQuota({
    repositories: configuration.repositories,
    now: ports.now,
    report,
    path: join(configuration.stateDirectory, "quota.json"),
    observation: githubQuota,
    connect(name) {
      const served = connect(name);
      return "connection" in served ? served.connection : null;
    },
  });

  function pauseForQuota(run: HostRun) {
    const hold = quota.hold(run.repository);
    if (
      !hold ||
      pausedEnding(run)?.paused.cause === "GitHub rate limit" ||
      run.resultLink !== undefined ||
      run.resultPlacement !== undefined ||
      run.withdrawnResultId !== undefined ||
      run.resultPosted
    )
      return;
    if (
      run.result &&
      !("invalid" in run.result) &&
      (run.result.outcome === "done" || permissionRefusal(run.result))
    )
      return;
    const count = run.continuation.quotaRelaunches ?? 0;
    if (count >= 3) {
      const reason =
        "the attempt exhausted its three GitHub rate-limit relaunches";
      run.result = { outcome: "failed", body: reason, reason };
      run.ended = null;
      record(run);
      return;
    }
    run.continuation.quotaRelaunches = count + 1;
    run.ended = {
      paused: {
        cause: "GitHub rate limit",
        reset: hold.until,
        at: run.exitedAt?.toISOString() ?? hold.since,
        until: hold.until,
      },
    };
    run.interrupted = false;
    record(run);
  }

  async function announceQuotaPause(run: HostRun) {
    if (run.quotaNotified) return;
    const pause = pausedEnding(run)?.paused;
    const pass = recent.get(run.repository);
    const issue = pass?.read?.issues.find(
      (issue) => issue.number === run.issue,
    );
    if (
      !pause ||
      pause.cause !== "GitHub rate limit" ||
      !pass?.platform ||
      !issue
    )
      return;
    const labels = pass.configuration!.labels;
    try {
      await pass.platform.comments.write(
        run.issue,
        {
          phase: phaseOf(run),
          facts: { state: "paused", reason: pause.cause, reset: pause.reset },
        },
        undefined,
        { cached: true },
      );
      await pass.platform.transition(run.issue, "pause");
      const change = transition(labels, "pause");
      issue.labels = [
        ...issue.labels.filter((label) => !change.remove.includes(label)),
        ...(change.add ? [change.add] : []),
      ];
      run.quotaNotified = true;
      record(run);
    } catch (error) {
      report(
        `${run.repository}#${run.issue} quota pause notice waits: ${platformFailureDetail(error)}`,
      );
    }
  }

  function providerStatuses() {
    const controls = owner.controls();
    const counts = providerRunCounts(
      runs.map((run) => ({
        provider: run.provider,
        exited: run.exited,
        ended: run.ended,
      })),
    );
    return Object.keys(configuration.providers).map((provider) =>
      providerStatus(
        provider,
        ports.now().toISOString(),
        providerReadings[provider] ?? null,
        providerHolds[provider] ?? null,
        controls[provider] ?? null,
        configuration.usage,
        counts.get(provider)?.running ?? 0,
        (counts.get(provider)?.paused ?? 0) +
          runs.filter(
            (run) => run.provider === provider && !run.exited && run.pausing,
          ).length,
        {
          cap: configuration.providers[provider]!.cap,
          retained: counts.get(provider)?.retained ?? 0,
        },
      ),
    );
  }

  // Reasons name repository inputs by their repository path, never by the
  // host's clone path.
  const repositoryReason = (repository: string, reason: string) =>
    redactor.redact(
      reason.replaceAll(`${directory(repository).clone}${sep}`, ""),
    );

  // The repository's pass health with the run as its latest publication or
  // settlement, from now.
  function mark(
    run: HostRun,
    fact: "lastPublication" | "lastSettlement",
  ): void {
    passHealth.set(run.repository, {
      ...(passHealth.get(run.repository) ?? unknownPassHealth),
      [fact]: {
        at: ports.now().toISOString(),
        issue: run.issue,
        runKind: run.continuation.runKind ?? "implement",
      },
    });
  }

  // Everything the process owns for a repository lives under its directory.
  function directory(repository: string) {
    const root = join(
      configuration.stateDirectory,
      "repositories",
      ...repository.split("/"),
    );
    return {
      clone: join(root, "clone"),
      runClones: join(root, "run-clones"),
      logs: join(root, "logs"),
      runs: join(root, "runs"),
      claims: join(root, "claims"),
      // Each running sandbox's private directory.
      sandboxes: join(root, "sandboxes"),
    };
  }

  function runClone(repository: string, issue: number) {
    return join(directory(repository).runClones, `issue-${issue}`);
  }

  function recoveryReads(repository: string, issue: number) {
    const clone = runClone(repository, issue);
    return existsSync(join(clone, ".git")) ? { recoveryClone: clone } : {};
  }

  // Run records distinguish a first upgrade from a reopened claim, even if
  // the agent renamed its branch. Legacy worktrees stay untouched.
  function usedRunClone(repository: string, issue: number) {
    const path = directory(repository).runs;
    return (
      existsSync(path) &&
      readdirSync(path)
        .filter(
          (file) =>
            file.startsWith(`issue-${issue}-attempt-`) &&
            file.endsWith(".json"),
        )
        .some((file) => {
          const recorded = JSON.parse(
            readFileSync(join(path, file), "utf8"),
          ) as Partial<HostRun>;
          return (
            recorded.privateClone === true ||
            recorded.continuation?.recovery?.worktree ===
              runClone(repository, issue)
          );
        })
    );
  }

  async function read(name: string): Promise<Pass> {
    const pass: Pass = {
      name,
      paused: null,
      configurationFile: {
        state: "not-read",
        problem: "the pass has not reached it",
      },
      platform: null,
      image: null,
      read: null,
      configuration: conventions.get(name) ?? null,
      modelPolicy: null,
      modelPolicyFile: { state: "not-read" },
      ownerWaits: null,
    };
    visited.add(name);
    const { clone } = directory(name);
    // The last pause wins, with who acts on it.
    const pause = (reason: string, cause: PauseCause) =>
      (pass.paused = { cause, reason: repositoryReason(name, reason) }).reason;
    const notRead = (problem: string) =>
      (pass.configurationFile = { state: "not-read", problem });
    // A held repository makes no reads before its quota deadline.
    await quota.settled();
    const held = quota.hold(name);
    if (held) {
      notRead(
        pause(`GitHub rate limit; quota held until ${held.until}`, "host"),
      );
      return pass;
    }
    // A repository whose own token fails to print is paused for the pass.
    try {
      await tokens.get(name);
    } catch (error) {
      notRead(
        pause(`${error instanceof Error ? error.message : error}`, "host"),
      );
      return pass;
    }
    const git = hostGit(name);
    // Why the default branch's Dockerfile gives no image, when it is missing
    // or did not build.
    let imageProblem: string | null = null;
    try {
      await updateClone(
        git,
        clone,
        ports.remoteUrl(name),
        configuration.gitIdentity,
      );
      try {
        pass.configuration = readFactoryConfiguration(
          join(clone, factoryConfigurationPath),
        );
        conventions.set(name, pass.configuration);
        pass.configurationFile = {
          state: "valid",
          version: pass.configuration.version,
          runKinds: enabledRunKinds(pass.configuration),
        };
      } catch (error) {
        const problem = pause(
          `${error instanceof Error ? error.message : error}`,
          "repository-input",
        );
        pass.configurationFile = {
          state:
            error instanceof FactoryConfigurationError
              ? error.state
              : "unreadable",
          problem,
        };
      }
      // Model policy belongs to version 3. Version 2 keeps its configured
      // issue-label selection and host defaults, regardless of this file.
      if (pass.configuration?.version === 3)
        try {
          // A present unreadable policy holds launches rather than reading
          // as absence, just as invalid configuration does.
          const read = readModelPolicy(clone);
          pass.modelPolicy = read?.policy ?? null;
          pass.modelPolicyFile = read
            ? { state: "read", path: read.path }
            : { state: "absent" };
        } catch (error) {
          const problem = `${error instanceof Error ? error.message : error}`;
          pass.modelPolicyFile = {
            state: "rejected",
            problem: repositoryReason(name, problem),
          };
          if (pass.paused === null) pause(problem, "repository-input");
        }
      const dockerfile = join(clone, dockerfilePath);
      if (pass.paused === null && !existsSync(dockerfile))
        imageProblem = pause(`it has no ${dockerfilePath}`, "repository-input");
      else if (pass.paused === null)
        try {
          pass.image = await ports.buildImage(
            await readFile(dockerfile, "utf8"),
          );
        } catch (error) {
          if (error instanceof ImageStorageHold) pause(error.message, "host");
          else
            imageProblem = pause(
              `its sandbox image did not build from ${dockerfilePath}: ${error}`,
              "repository-input",
            );
        }
    } catch (error) {
      const reason = pause(`its clone did not update: ${error}`, "host");
      if (pass.configurationFile.state === "not-read") notRead(reason);
    }
    if (!pass.configuration) return pass;
    const served = connect(name);
    if ("refused" in served) {
      pause(served.refused, "host");
      return pass;
    }
    const observed = quota.observe(name, served.connection);
    const platform = repositoryPlatform(
      observed,
      pass.configuration,
      ports.now,
      {
        journalConsumed: configuration.actionRequestJournalConsumed === true,
        appendActionRequest: actionRequests.append,
      },
    );
    pass.platform = platform;
    // Runner delivery reads count toward the repository's quota hold.
    if (!isRunner(name)) runner.disable(name);
    else if (observed.repository.platform !== "github")
      report(
        `${name} runner delivery waits: it serves GitHub repositories only`,
      );
    else
      try {
        await runner.observe(name, githubRunnerReads(observed), {
          clone,
          commit: (await git(clone, ["rev-parse", "HEAD"])).trim(),
          image: pass.image,
          imageProblem,
          validator: pass.configuration.contractResult.author,
        });
      } catch (error) {
        report(
          `${name} runner delivery waits for a later pass: ${platformFailureDetail(error)}`,
        );
      }
    try {
      await platform.createStateLabels();
    } catch (error) {
      if (pass.paused === null)
        pause(
          `its state labels could not be created: ${platformFailureDetail(error)}`,
          "host",
        );
    }
    if (pass.configuration.labels.releaseHold !== undefined) {
      try {
        pass.releaseHold = await platform.readReleaseHold();
      } catch (error) {
        pass.releaseHold = null;
        report(
          `${name} relaunch waits: release hold read failed: ${platformFailureDetail(error)}`,
        );
      }
    }
    if (pass.configuration.labels.hold !== undefined) {
      try {
        pass.factoryHold = await platform.readHold();
      } catch (error) {
        pass.factoryHold = null;
        report(
          `${name} factory hold read failed: ${platformFailureDetail(error, "unavailable")}`,
        );
      }
    }
    // A review stopped at a gate resumes once no gate label remains.
    if (
      runKind(pass.configuration, "review") &&
      gateLabels(pass.configuration.labels).length
    ) {
      try {
        pass.gated = await platform.readGated();
      } catch (error) {
        pass.gated = null;
        report(`${name} gate read failed: ${platformFailureDetail(error)}`);
      }
    }
    // Persist before settlement or launch decisions: a later clear read must
    // not erase a hold that affected a still-running attempt.
    for (const run of runs.filter(
      (run) =>
        run.repository === name &&
        (!run.ended ||
          "interrupted" in run.ended ||
          "paused" in run.ended ||
          unobserved.has(run)),
    )) {
      run.holdObserved = observeHolds(run.holdObserved, pass);
      record(run);
    }
    const tracker = observed.issueTracker;
    const { labels, contractResult } = pass.configuration;
    const { owner, ready } = labels;
    async function observePublicationAnswer(run: HostRun, issue: Issue) {
      const wait = run.publicationWait;
      const label = wait?.ownerLabelAdded ?? owner;
      if (!wait?.stopped || wait.answered || !label) return;
      const changes = (await tracker.labelChanges(run.issue)).filter(
        (change) => change.label === label,
      );
      // The write intent survives an interrupted add. Check which events
      // followed it, so an older removal cannot answer the new stop.
      const baseline = changes.findIndex(
        ({ id }) => id === wait.ownerLabelBaseline,
      );
      const sinceStop =
        wait.ownerLabelBaseline === undefined
          ? changes.slice(-1)
          : changes.slice(baseline + 1);
      if (
        sinceStop.some(({ action }) => action === "removed") ||
        (!issue.labels.includes(label) &&
          (sinceStop.length > 0 || !wait.ownerLabelAdded))
      ) {
        wait.answered = true;
        record(run);
      }
    }

    async function releasePublicationClaim(issue: Issue) {
      const released = transition(labels, "release").remove;
      if (released.some((label) => issue.labels.includes(label))) {
        await platform.transition(issue.number, "release", issue.labels);
        issue.labels = issue.labels.filter(
          (label) => !released.includes(label),
        );
      }
    }

    async function reportInactivePublication(
      run: HostRun,
      issue: Issue,
      repository: Repository,
      handDelivery: boolean,
    ) {
      if (run.publicationWait?.stopped)
        await reconcilePublicationHold(tracker, run.issue);
      const { facts, mention } = await stopProjection(
        pass,
        repository,
        issue,
        undefined,
        { observed: true },
      );
      await platform.comments.write(run.issue, {
        phase: phaseOf(run),
        facts: {
          ...facts,
          reason: facts.waits
            ? facts.reason
            : handDelivery
              ? "Hand delivery; triage publication is retained"
              : "Publication stop answered; triage publication is retained",
          evidence: run.publication?.evidence?.url,
          notice: run.publication?.notice,
        },
        mention,
      });
      await releasePublicationClaim(issue);
    }

    async function reportPublicationWait(
      run: HostRun,
      issue: Issue,
      reason: string,
    ) {
      const now = ports.now();
      const wait = (run.publicationWait ??= {
        since: now.toISOString(),
        reason,
      });
      wait.reason = reason;
      const stopped =
        owner &&
        (wait.stopped ||
          now.getTime() - Date.parse(wait.since) > silentWaitMilliseconds);
      const facts = {
        reason,
        evidence: run.publication?.evidence?.url,
        notice: run.publication?.notice,
      };
      if (!stopped) {
        record(run);
        report(`${name}#${run.issue} ${reason}`);
        await tell(pass, issue, {
          phase: phaseOf(run),
          facts: { ...facts, state: "running" },
        });
        return;
      }

      const addOwner = !issue.labels.includes(owner);
      if (!wait.stopped) {
        wait.ownerLabelBaseline =
          (await tracker.labelChanges(run.issue)).findLast(
            (change) => change.label === owner,
          )?.id ?? null;
        wait.stopped = true;
      }
      if (addOwner) {
        wait.ownerLabelAdded = owner;
        if (issue.labels.includes(ready) && run.publication?.readyRequested)
          wait.readyAtStop = true;
      }
      record(run);
      if (addOwner) {
        await tracker.addLabels(run.issue, [owner]);
        issue.labels.push(owner);
      }
      const stopReason = `${reason} (still held past ${silentWaitMinutes} minutes). Repair the reported reason so the factory can retry the retained result`;
      await reconcilePublicationHold(tracker, run.issue, stopReason);
      await platform.comments.write(run.issue, {
        phase: phaseOf(run),
        facts: { ...facts, state: "stopped", reason: stopReason, waits: owner },
        mention: "maintainers",
      });
      await releasePublicationClaim(issue);
    }

    let observedIssues:
      Awaited<ReturnType<typeof platform.readIssues>> | undefined;
    try {
      const root = directory(name).runClones;
      // Temporary siblings from interrupted creation or removal count too.
      const retained = existsSync(root)
        ? [
            ...new Set(
              readdirSync(root).flatMap((entry) => {
                const match = /^issue-(\d+)(?:-|$)/.exec(entry);
                return match ? [Number(match[1])] : [];
              }),
            ),
          ]
        : [];
      const worked = new Set(retained);
      for (const run of runs)
        if (run.repository === name) worked.add(run.issue);
      const open = (observedIssues = await platform.readIssues(
        ports.now(),
        worked,
      ));
      const reviews = runKind(pass.configuration, "review");
      // The issue inventory excludes PRs. A clone missing from it can still
      // belong to an open PR, including after review was disabled.
      const pullRequests =
        reviews ||
        retained.some(
          (number) => !open.some((issue) => issue.number === number),
        )
          ? await platform.readPullRequests(
              new Set(readProvenance(name).map((record) => record.issue)),
            )
          : [];
      const issues: Issue[] = [...open, ...(reviews ? pullRequests : [])];
      // A running worker can publish on another branch. Establish ownership
      // before admitting independent PRs, rather than waiting for its exit.
      if (issues.some((issue) => issue.pullRequest))
        for (const run of runs.filter(
          (run) => run.repository === name && !run.exited,
        )) {
          const observation = await platform.pullRequestObservation(
            run.issue,
            run.pullRequestSince,
            false,
            run.continuation.target?.number,
          );
          run.ownedPullRequests = [
            ...new Set([
              ...(run.ownedPullRequests ?? []),
              ...observation.ownedPullRequests,
            ]),
          ];
          record(run);
        }
      const provenance = readProvenance(name);
      // The host files a run's findings in any repository it serves, so a
      // citation names a run of any of them.
      let filings: Provenance[] | undefined;
      for (const issue of issues) {
        const history = provenance.filter(
          (record) => record.issue === issue.number,
        );
        issue.trustedHistory = history.some((record) => record.trusted);
        issue.lastTriageAt = history
          .filter(
            (record) =>
              record.trigger && !record.trigger.id.startsWith("draft:"),
          )
          .map((record) => record.at)
          .sort()
          .at(-1);
        issue.reviewedHeads = history.flatMap((record) =>
          record.trigger?.id.startsWith("draft:")
            ? [record.trigger.id.slice(6)]
            : [],
        );
        issue.filedByTrustedRun =
          !!issue.filingRun &&
          trustedFinding(
            issue,
            (filings ??= configuration.repositories.flatMap(readProvenance)),
            { ready: pass.configuration.labels.ready, ...served.authorization },
          );
      }
      const reads: EndingReads = {
        platform,
        git,
        clone,
        configuration: pass.configuration,
        paused: pass.paused !== null,
        unpushablePaths: configuration.unpushablePaths,
      };
      const repository: Repository = {
        name,
        configuration: pass.configuration,
        configurationReadable: pass.configurationFile.state === "valid",
        authorization: served.authorization,
        paused: pass.paused?.reason ?? null,
        issues,
        ...(pass.releaseHold !== undefined && {
          releaseHold: pass.releaseHold,
        }),
        ...(pass.factoryHold !== undefined && {
          factoryHold: pass.factoryHold,
        }),
        modelPolicy: pass.modelPolicy,
        ...(pass.gated !== undefined && { gated: pass.gated }),
        claims: [],
      };
      // Admission also needs branch heads and closed PRs a worker can reopen.
      // Review's open inventory alone cannot supply either version's evidence.
      if (labels.skip !== undefined) {
        try {
          repository.skippedPullRequests =
            await platform.readSkippedPullRequests();
        } catch (error) {
          repository.skippedPullRequests = null;
          report(
            `${name} skipped pull request read failed: ${platformFailureDetail(error)}`,
          );
        }
      }
      for (const run of runs.filter(
        (run) => run.repository === name && run.exited,
      )) {
        await run.finished;
        const issue = issues.find((issue) => issue.number === run.issue);
        const ended = {
          ...run,
          since: run.pullRequestSince,
          review: run.continuation.runKind === "review",
        };
        // An interrupted or paused run launches again; only its owned PRs
        // accumulate.
        if (run.interrupted || pausedEnding(run)) {
          const { observation, owned } = await observeOwnership(
            platform,
            ended,
          );
          run.ownedPullRequests = owned;
          run.observedPullRequestHeads = observation.pullRequests.map(
            ({ number, headCommit }) => ({ number, headCommit }),
          );
          // Older targets carry only a number and SHA. Recover the local
          // branch from the same observation so its other PRs are checked too.
          for (const target of [
            run.continuation.target,
            run.continuation.mergeRelaunch,
          ]) {
            if (!target || target.headBranch) continue;
            const pr = observation.pullRequests.find(
              ({ number }) => number === target.number,
            );
            if (pr && !pr.crossRepository) target.headBranch = pr.headBranch;
          }
          record(run);
          continue;
        }
        const stopping =
          run.result &&
          !("invalid" in run.result) &&
          run.result.outcome === "stop";
        const readEnding = () =>
          observeEnding(
            { ...reads, ...recoveryReads(name, run.issue) },
            issue,
            ended,
          );
        // A review can report failure before the host reads the two heads
        // that justify it. Keep the run pending until that read succeeds.
        const reviewEnding =
          ended.review && issue && !stopping && !isStopped(issue.labels, labels)
            ? await readEnding()
            : undefined;
        const reviewedPR = reviewEnding?.facts.openPullRequest;
        if (reviewEnding && reviewedPR) {
          const reviews = await readImplementationReviews(
            name,
            platform,
            run.issue,
            reviewedPR.number,
          );
          if (!reviews) {
            run.ended = null;
            record(run);
            continue;
          }
          reviewEnding.facts.implementationReviews = reviews;
          if (
            reviewedPR.draft &&
            !reviews.nonHoldingHeads.includes(reviewedPR.headCommit) &&
            !reviews.holdingHeads.includes(reviewedPR.headCommit) &&
            !reviews.nonHoldingHeads.includes(
              run.continuation.target?.headCommit ?? "",
            )
          )
            report(
              `${name}#${run.issue} PR #${reviewedPR.number} has no complete review of ${reviewedPR.headCommit}; a hand-back waits for its review`,
            );
        }
        // The result's comment and labels land before its ending is
        // observed, so the ending reads the state it asked for.
        if (
          issue &&
          run.result &&
          !("invalid" in run.result) &&
          !run.resultPosted
        ) {
          // Publication is an unsettled run's own progress. An issue-local
          // failure must not invalidate the repository read or sibling endings.
          run.ended = null;
          const handDelivery =
            run.continuation.runKind === "triage" &&
            run.result.outcome === "done" &&
            !run.resultLink &&
            usesHandDelivery(issue, labels);
          try {
            await observePublicationAnswer(run, issue);
            if (handDelivery) {
              await reportInactivePublication(run, issue, repository, true);
              continue;
            }
          } catch (error) {
            if (repositoryWide(error)) throw error;
            report(
              `${name}#${run.issue} publication disposition read or report failed; a later pass retries it: ${platformFailureDetail(error)}`,
            );
            continue;
          }
          // Findings are filed before the comment that lists them.
          const { findings } = run.result;
          if (findings) {
            run.findingRecords ??= [];
            try {
              await fileFindings(findings, run.findingRecords, {
                targets: findingTargets,
                filingRun: run.provenance?.id ?? null,
                now: ports.now,
                save: () => record(run),
              });
            } catch (error) {
              record(run);
              report(
                `${name}#${run.issue} findings are not all filed; a later pass retries them: ${platformFailureDetail(error)}`,
              );
              continue;
            }
          }
          let result = withFindings(run.result, run.findingRecords ?? []);
          const frameResult = (options?: { literalStandalone: true }) => {
            const framed = resultPost(
              result,
              {
                ...run,
                id: terminalIdentity(run),
                kind: run.continuation.runKind ?? "implement",
                attempt: run.continuation.attempt,
              },
              run.configuration,
              options,
            );
            // A publication stop returns to triage before readiness and
            // leaves the issue's other stops in place.
            if (run.withdrawnResultId) framed.remove = [];
            return framed;
          };
          let post = frameResult();
          let consolidated =
            !post.triage &&
            !run.resultLink &&
            (platform.comments.consolidates ||
              run.resultPlacement !== undefined);
          // Ordinary consolidated results are written with their report.
          let link: string | null | undefined =
            run.withdrawnResultId || consolidated
              ? undefined
              : (run.resultLink ?? null);
          let waiting =
            "Publication waits for the configured validator's matching notice; restore automatic evaluation and retry the retained result";
          if (link === null) {
            // Legacy publication can request readiness again after the
            // validator supersedes it during a stop. A v5 request keeps its
            // own application checkpoint and waits for a matching grant.
            const wait = run.publicationWait;
            if (
              wait?.readyAtStop &&
              !wait.answered &&
              run.publication?.readyRequested &&
              !run.publication.grantRequest &&
              wait.ownerLabelAdded &&
              issue.labels.includes(wait.ownerLabelAdded) &&
              !issue.labels.includes(ready)
            ) {
              const change = (await tracker.labelChanges(run.issue)).findLast(
                (change) => change.label === ready,
              );
              if (
                change?.action === "removed" &&
                change.actor?.login?.toLowerCase() ===
                  contractResult.author.toLowerCase()
              ) {
                delete run.publication.readyRequested;
                delete wait.readyAtStop;
                record(run);
              }
            }
            try {
              link = await platform.postResult(run.issue, post, {
                state: run.publication,
                now: ports.now,
                consolidate: platform.comments.consolidates,
                ...(isRunner(name) && {
                  evaluate: (issue: number) => runner.request(name, issue),
                }),
                save(publication) {
                  run.publication = publication;
                  record(run);
                },
              });
            } catch (error) {
              if (error instanceof ContractPublicationHold) {
                link = null;
                waiting = `Publication held: ${error.message}`;
              } else if (error instanceof ContractPublicationStop) {
                link = undefined;
                // The retained done result ends as a stop in the triage state,
                // which releases its claim without readiness or acceptance.
                const state = run.configuration.labels.triage!;
                const reason = `Publication stopped: ${error.message}`;
                const { labels: _, revision: __, ...done } = run.result;
                run.withdrawnResultId = terminalIdentity(run);
                run.resultId = randomUUID();
                run.result = { ...done, outcome: "stop", state, reason };
                result = withFindings(run.result, run.findingRecords ?? []);
                post = frameResult();
                consolidated = platform.comments.consolidates;
                issue.labels = [...new Set([...issue.labels, state])];
                record(run);
                report(`${name}#${run.issue} ${reason}`);
              } else {
                if (repositoryWide(error)) throw error;
                report(
                  `${name}#${run.issue} standalone result post failed. A later pass will retry it: ${platformFailureDetail(error)}`,
                );
                continue;
              }
            }
          }
          if (link === null) {
            try {
              if (run.publicationWait?.answered)
                await reportInactivePublication(run, issue, repository, false);
              else await reportPublicationWait(run, issue, waiting);
            } catch (error) {
              if (repositoryWide(error)) throw error;
              report(
                `${name}#${run.issue} publication wait report failed; a later pass retries it: ${platformFailureDetail(error)}`,
              );
            }
            continue;
          }
          if (link !== undefined) {
            run.resultLink = link;
            record(run);
            issue.labels = postedLabels(issue.labels, post);
          }
          const consolidatedAcceptance =
            !run.withdrawnResultId && run.publication?.condensedAcceptance;
          if (consolidatedAcceptance) consolidated = true;
          try {
            if (run.publicationWait) {
              const { stopped, ownerLabelAdded, answered } =
                run.publicationWait;
              if (
                !answered &&
                ownerLabelAdded &&
                issue.labels.includes(ownerLabelAdded)
              ) {
                await platform.removeIssueLabel(run.issue, ownerLabelAdded);
                issue.labels = issue.labels.filter(
                  (label) => label !== ownerLabelAdded,
                );
              }
              if (stopped) await reconcilePublicationHold(tracker, run.issue);
              run.publicationWait = undefined;
              record(run);
            }
            await tell(
              pass,
              issue,
              {
                phase: phaseOf(run),
                facts: {
                  ...runFacts(run),
                  state: outcomeStates[run.result.outcome],
                  reason: run.result.reason,
                  waits:
                    run.result.outcome === "stop"
                      ? run.result.state
                      : undefined,
                  link: consolidated
                    ? undefined
                    : (link ?? run.publication?.evidence?.url),
                  evidence: run.publication?.evidence?.url,
                  notice: run.publication?.notice,
                },
                result: {
                  ...result,
                  terminal: {
                    run: terminalIdentity(run),
                    outcome: run.result.outcome,
                  },
                  withdrawn: run.withdrawnResultId,
                },
                ...(consolidated && {
                  placement: {
                    selected: run.resultPlacement,
                    save(placement: ResultPlacement) {
                      run.resultPlacement = placement;
                      record(run);
                    },
                    legacy: () =>
                      platform.postLegacyResult(
                        run.issue,
                        frameResult({ literalStandalone: true }),
                      ),
                  },
                }),
              },
              undefined,
              // A consolidated result applies its labels after this write, so
              // its own stop is projected from live facts at release instead.
              run.result.outcome === "stop" &&
                !(consolidated && !consolidatedAcceptance)
                ? (resume) =>
                    stopProjection(pass, repository, issue, resume, {
                      previous: run,
                    })
                : undefined,
            );
            if (consolidated && !consolidatedAcceptance) {
              await platform.finishResultLabels(run.issue, post);
              issue.labels = postedLabels(issue.labels, post);
            }
          } catch (error) {
            if (repositoryWide(error)) throw error;
            // An issue-local failure stays with its run, which keeps its
            // publication progress and retries only this report.
            record(run);
            const reason =
              error instanceof CommentPublicationHold
                ? `Publication held: ${error.message}`
                : `Terminal report was not written; a later pass retries it: ${platformFailureDetail(error)}`;
            report(`${name}#${run.issue} ${reason}`);
            if (error instanceof CommentPublicationHold)
              await tell(pass, issue, {
                phase: phaseOf(run),
                facts: { state: "running", reason },
              });
            continue;
          }
          run.resultPosted = true;
          record(run);
          mark(run, "lastPublication");
        }
        const ending = reviewEnding ?? (await readEnding());
        const pr = ending.facts.openPullRequest;
        // A hand-back that left its reviewed head unchanged fails only once
        // that head's review is read; until then the run stays pending.
        if (
          issue &&
          pr &&
          !run.continuation.runKind &&
          run.continuation.target?.headCommit === pr.headCommit
        ) {
          const reviews = await readImplementationReviews(
            name,
            platform,
            run.issue,
            pr.number,
          );
          if (!reviews) {
            run.ended = null;
            record(run);
            continue;
          }
          ending.facts.implementationReviews = reviews;
        }
        run.ownedPullRequests = ending.ownedPullRequests;
        run.observedPullRequestHeads ??= ending.pullRequests.map(
          ({ number, headCommit }) => ({ number, headCommit }),
        );
        run.mergeRelaunchHeads = ending.mergeRelaunchHeads;
        run.ended = {
          ...ending.facts,
          // Sandcastle's idle timeout can end a run at its limit before the
          // factory stops it, so the time it ran decides, not who ended it.
          timedOut:
            run.stopped ||
            run.exitedAt!.getTime() - Date.parse(run.startedAt) >=
              settings.timeLimitMinutes * 60_000,
          ...(run.ended && "orphaned" in run.ended && { orphaned: true }),
        };
        unobserved.delete(run);
        record(run);
      }
      pass.recordedPullRequests = recordedPullRequests(name, provenance);
      repository.ownedPullRequests = [
        ...pass.recordedPullRequests.values(),
      ].flatMap((numbers) => [...numbers]);
      repository.claims = await readClaims(name, platform, issues, reads);
      pass.read = repository;
      // Only a complete successful platform pass establishes absence. Scan
      // retained clones too: failed/stopped claims may have no live record.
      for (const number of retained)
        if (
          ![...open, ...pullRequests].some((issue) => issue.number === number)
        )
          removeRunClone({ repository: name, issue: number });
    } catch (error) {
      pause(
        `its platform reads failed: ${platformFailureDetail(error)}`,
        "host",
      );
    } finally {
      if (observedIssues && owner !== undefined)
        pass.ownerWaits = {
          label: owner,
          issues: observedIssues
            .filter((issue) => issue.labels.includes(owner))
            .sort((a, b) => a.number - b.number)
            .map(({ number, title, url }) => ({ number, title, url })),
        };
    }
    if (pass.read) recent.set(name, pass);
    return pass;
  }

  // A served repository's finding writes, made with its own token and
  // labelled with its configuration's triage state, or why the host files
  // nothing there. A held quota rejects, so a later pass files there.
  async function findingTargets(
    repository: string,
  ): Promise<FindingTarget | { unfiled: string }> {
    const name = configuration.repositories.find(
      (served) => served.toLowerCase() === repository.toLowerCase(),
    );
    if (!name) return { unfiled: `the host does not serve ${repository}` };
    const target = conventions.get(name);
    // A later pass reads a configuration this one has not reached yet.
    if (!target && !visited.has(name))
      throw new Error(`${name}'s factory configuration is not read yet`);
    if (!target?.labels.triage)
      return {
        unfiled: `${name}'s factory configuration names no triage state`,
      };
    const held = quota.hold(name);
    if (held)
      throw new Error(
        `GitHub rate limit; ${name}'s quota is held until ${held.until}`,
      );
    try {
      await tokens.get(name);
    } catch {
      return {
        unfiled: `the host's token command minted no token for ${name}`,
      };
    }
    const served = connect(name);
    if ("refused" in served) return { unfiled: served.refused };
    if (served.connection.repository.platform !== "github")
      return {
        unfiled: `${name} is not on GitHub, where the host files findings`,
      };
    return findingTarget(
      quota.observe(name, served.connection),
      target.labels.triage,
    );
  }

  // The repository's platform connection and readiness policy, from the
  // platform its remote names and the host's settings for that platform, or
  // why the factory doesn't serve it. A platform that marks no bots needs the
  // accounts that never authorize named.
  function connect(name: string):
    | {
        connection: ConnectionWithLinkAdditions;
        authorization: Repository["authorization"];
      }
    | { refused: string } {
    let connection;
    try {
      connection = ports.connect(ports.remoteUrl(name), {
        // Each request takes the token as it stands.
        credential: () => tokens.get(name),
        fetch: githubQuota.fetch(name),
        relationshipSections,
      });
    } catch (error) {
      return {
        refused:
          error instanceof PlatformError && error.reason === "unsupported"
            ? `its remote is on no platform the factory serves: ${error.message}`
            : `its platform connection failed: ${platformFailureDetail(error)}`,
      };
    }
    const { platform } = connection.repository;
    const settings = configuration.platforms[platform];
    if (!settings)
      return {
        refused: `the host configuration has no settings for its platform, ${platform}`,
      };
    if (
      !connection.issueTracker.capabilities.botMarking &&
      settings.neverAuthorize === undefined
    )
      return {
        refused: `${platform} marks no bots, so the host configuration must list the accounts that never authorize in platforms.${platform}.neverAuthorize`,
      };
    return {
      connection,
      authorization: {
        authorizedRoles: settings.authorizedRoles,
        neverAuthorize: settings.neverAuthorize ?? [],
      },
    };
  }

  // Reconcile closed issues even when a live run holds them or their only
  // remaining marker is needs-input. Open claims keep pending questions, and
  // so does an issue whose run comment holds a released stop's continuation.
  async function readClaims(
    name: string,
    platform: RepositoryPlatform,
    issues: Issue[],
    reads: EndingReads,
  ): Promise<Claim[]> {
    const { labels } = reads.configuration;
    const held = (number: number) =>
      runs.some((run) => run.repository === name && run.issue === number);
    const claims: Claim[] = [];
    const closed = await platform.readClosedClaims();
    for (const number of closed) await platform.transition(number, "closed");
    const numbers = [
      ...new Set([
        ...issues
          .filter((issue) => issue.continuation)
          .map((issue) => issue.number),
        ...closed,
        ...issues
          .filter((issue) =>
            claimLabels(labels).some((label) => issue.labels.includes(label)),
          )
          .map((issue) => issue.number),
      ]),
    ];
    for (const number of numbers) {
      if (held(number)) continue;
      const issue = issues.find((issue) => issue.number === number);
      const inputResume = issue?.continuation;
      if (
        inputResume &&
        issue &&
        !isStopped(issue.labels, labels) &&
        transition(labels, "release").remove.some((label) =>
          issue.labels.includes(label),
        )
      ) {
        // A prior release may have failed after recording its continuation.
        // No host run owns this claim; finish releasing it before pickup.
        await platform.transition(number, "release", issue.labels);
        const released = transition(labels, "release").remove;
        issue.labels = issue.labels.filter(
          (label) => !released.includes(label),
        );
      }
      const ending = await observeEnding(
        { ...reads, ...recoveryReads(name, number) },
        issue,
        {
          issue: number,
          since: inputResume?.since,
          review: Boolean(
            issue && !inputResume && !isStopped(issue.labels, labels),
          ),
          continuation: {
            target: inputResume?.review?.target ?? issue?.pullRequest?.target,
          },
        },
      );
      const pr = ending.facts.openPullRequest;
      if (pr?.draft) {
        ending.facts.implementationReviews = await readImplementationReviews(
          name,
          platform,
          number,
          pr.number,
        );
        if (!ending.facts.implementationReviews)
          delete ending.facts.mergeCandidate;
      }
      const claim: Claim = {
        issue: number,
        ...(inputResume && {
          inputResume: {
            ...inputResume,
            pullRequests: [
              ...new Map(
                [
                  ...inputResume.pullRequests,
                  ...ending.pullRequests.map((pr) => {
                    const saved = inputResume.pullRequests.find(
                      (candidate) =>
                        candidate.number === pr.number &&
                        candidate.headCommit === pr.headCommit,
                    );
                    return saved?.implementedBy
                      ? { ...pr, implementedBy: saved.implementedBy }
                      : pr;
                  }),
                ].map((pr) => [pr.number, pr]),
              ).values(),
            ],
          },
        }),
        ...ending.facts,
      };
      claims.push(claim);
    }
    return claims;
  }

  function find(decision: { repository: string; issue: number }) {
    return runs.find(
      (run) =>
        run.repository === decision.repository && run.issue === decision.issue,
    );
  }

  function forget(
    decision: { repository: string; issue: number },
    removeClone = false,
  ) {
    const run = find(decision);
    if (removeClone) removeRunClone(decision);
    if (run) settle(run);
  }

  // Settlement can retire the record before the sandbox has exited. Keep
  // its clone until the launch promise finishes, even on subsequent passes.
  function removeRunClone(at: { repository: string; issue: number }) {
    const users = [...cloneUsers].filter(
      (run) => run.repository === at.repository && run.issue === at.issue,
    );
    if (users.length) {
      for (const run of users) run.removeClone = true;
    } else discardRunClone(at);
  }

  // A failed removal neither fails the pass nor escapes a launch's exit. The
  // issue is closed or no longer open, so the retained-clone scan retries it.
  function discardRunClone(at: { repository: string; issue: number }) {
    try {
      removeRunCloneDirectory(runClone(at.repository, at.issue));
    } catch (error) {
      report(
        `${at.repository}#${at.issue} run clone was not removed; a later pass retries it: ${error}`,
      );
    }
  }

  // The host stops holding the run.
  function settle(run: HostRun) {
    runs.splice(runs.indexOf(run), 1);
    run.settled = true;
    record(run);
    mark(run, "lastSettlement");
  }

  function readProvenance(name: string): Provenance[] {
    const path = join(directory(name).runs, "provenance");
    return existsSync(path)
      ? readdirSync(path)
          .filter((file) => file.endsWith(".json"))
          .map(
            (file) =>
              JSON.parse(readFileSync(join(path, file), "utf8")) as Provenance,
          )
      : [];
  }

  function recordedPullRequests(name: string, provenance: Provenance[]) {
    const byIssue = new Map<number, Set<number>>();
    const remember = (issue: number, numbers: number[]) => {
      if (!numbers.length) return;
      const owned = byIssue.get(issue) ?? new Set<number>();
      for (const number of numbers) owned.add(number);
      byIssue.set(issue, owned);
    };
    for (const record of provenance)
      remember(record.issue, record.ownedPullRequests ?? []);
    const path = directory(name).runs;
    for (const file of existsSync(path) ? readdirSync(path) : []) {
      const match = /^issue-(\d+)-attempt-\d+\.json$/.exec(file);
      if (!match) continue;
      const run: Partial<Run> & Pick<Continuation, "target"> = JSON.parse(
        readFileSync(join(path, file), "utf8"),
      );
      // Settled legacy records are not migrated by startup.
      const target = run.continuation?.target ?? run.target;
      remember(Number(match[1]), [
        ...(run.ownedPullRequests ?? []),
        ...(target ? [target.number] : []),
      ]);
    }
    return byIssue;
  }

  // Replaces the run's record whole and at once, so a signal handler can
  // record it before the process exits.
  function record(run: HostRun) {
    const { controller: _c, token: _t, finished: _f, ...recorded } = run;
    const runsDirectory = directory(run.repository).runs;
    mkdirSync(runsDirectory, { recursive: true });
    const path = join(
      runsDirectory,
      `issue-${run.issue}-attempt-${run.continuation.attempt}.json`,
    );
    writeFileSync(`${path}.partial`, `${JSON.stringify(recorded, null, 2)}\n`);
    renameSync(`${path}.partial`, path);
    if (run.provenance) {
      const archive = join(runsDirectory, "provenance");
      mkdirSync(archive, { recursive: true });
      const provenancePath = join(archive, `${run.provenance.id}.json`);
      run.provenance.ownedPullRequests = [
        ...new Set([
          ...(run.provenance.ownedPullRequests ?? []),
          ...(run.ownedPullRequests ?? []),
          ...(run.continuation.target ? [run.continuation.target.number] : []),
        ]),
      ];
      writeFileSync(
        `${provenancePath}.partial`,
        `${JSON.stringify(run.provenance)}\n`,
      );
      renameSync(`${provenancePath}.partial`, provenancePath);
    }
  }

  // Before anything else, the first pass removes the sandboxes and runner
  // check containers an earlier process left, then the runner checkouts they
  // could write to, and recovers unsettled runs: interrupted and paused ones
  // relaunch, and so does one the earlier process was stopping at the pause
  // threshold, as paused, while orphans settle through the outcome table.
  function start() {
    ports.stopSandboxes();
    runner.start();
    ({ passHealth, lastClaims } = readRecorded(statusPath));
    const recovered: HostRun[] = [];
    for (const name of configuration.repositories) {
      const runsDirectory = directory(name).runs;
      if (!existsSync(runsDirectory)) continue;
      for (const file of readdirSync(runsDirectory).filter((file) =>
        file.endsWith(".json"),
      )) {
        let recorded;
        try {
          recorded = JSON.parse(
            readFileSync(join(runsDirectory, file), "utf8"),
          );
        } catch (error) {
          report(`the run record ${file} of ${name} is unreadable: ${error}`);
          continue;
        }
        if (recorded.settled) continue;
        if (recorded.configuration)
          conventions.set(name, recorded.configuration);
        const holdSettled =
          recorded.releaseHoldSettled ||
          (recorded.ended && "pullRequest" in recorded.ended);
        if (!recorded.continuation) {
          recorded.continuation = {};
          for (const field of [
            "attempt",
            "retry",
            "inputResume",
            "mergeRelaunch",
            "runKind",
            "target",
            "handBacks",
            "implementedBy",
            "relaunch",
            "recovery",
            "trigger",
          ]) {
            if (recorded[field] !== undefined)
              recorded.continuation[field] = recorded[field];
            delete recorded[field];
          }
        }
        const restored: HostRun = {
          ...recorded,
          ownedPullRequests:
            recorded.ownedPullRequests ?? (holdSettled ? [] : undefined),
          // v3.0.1 stored derived held PRs. Preserve settled classification;
          // unsettled records retain their observations until the first read.
          holdObserved:
            "holdObserved" in recorded
              ? recorded.holdObserved
              : holdSettled
                ? recorded.releaseHeld?.length
                  ? null
                  : []
                : recorded.releaseHoldObserved,
          releaseHoldObserved: undefined,
          releaseHoldSettled: undefined,
          releaseHeld: undefined,
          exited: true,
          exitedAt: new Date(recorded.exitedAt ?? ports.now()),
          ended:
            (recorded.publication ||
              recorded.publicationWait ||
              recorded.resultLink ||
              recorded.resultPlacement) &&
            !recorded.resultPosted
              ? null
              : recorded.interrupted
                ? { interrupted: true }
                : pausedEnding(recorded)
                  ? recoveredPause(recorded)
                  : recorded.pausing
                    ? { paused: recorded.pausing }
                    : {
                        timedOut: false,
                        pullRequest: "none",
                        // A run that left its result ended by itself; one
                        // without it ended with the earlier process.
                        ...(!recorded.result && { orphaned: true as const }),
                      },
          token: "",
          finished: Promise.resolve(),
          controller: new AbortController(),
        };
        if (!holdSettled) unobserved.add(restored);
        recovered.push(restored);
      }
    }
    runs.push(...recovered);
  }

  // On a stop signal: stop claiming and launching, record every running run
  // as interrupted, or as paused when the pause threshold was stopping it, and
  // remove the sandboxes without waiting for the runs.
  function interrupt() {
    interrupting = true;
    githubQuota.interrupt();
    for (const run of runs.filter((run) => !run.exited)) {
      run.exited = true;
      run.exitedAt = ports.now();
      if (run.pausing) run.ended = { paused: run.pausing };
      else {
        run.interrupted = true;
        run.ended = { interrupted: true };
      }
      // Its published log keeps what was copied; the raw log and the token go
      // with the sandbox.
      rmSync(run.sandbox, { recursive: true, force: true });
      record(run);
    }
    ports.stopSandboxes();
  }

  // A sandbox's token, narrowed to its run kind's permissions, or to version
  // 2's for a repository on that configuration version.
  const sandboxToken = (
    repository: string,
    { version }: FactoryConfiguration,
    kind: RunKindName,
  ) =>
    tokens.get(
      repository,
      version === 2 ? version2Permissions : runKindPermissions[kind],
    );

  // Refreshes every running sandbox's token within its run kind's
  // permissions, between passes as well as during them, so a run outlives
  // its first token and no run's token file holds another kind's token.
  async function refreshTokens() {
    for (const run of runs.filter((run) => !run.exited)) {
      const name = `${run.repository}#${run.issue}`;
      const kind = run.continuation.runKind ?? "implement";
      let token;
      try {
        token = await sandboxToken(run.repository, run.configuration, kind);
      } catch (error) {
        report(`${name}'s token was not refreshed: ${error}`);
        continue;
      }
      if (run.token !== token)
        try {
          await writeSandboxToken(join(run.sandbox, "github"), token);
          run.token = token;
        } catch (error) {
          // A run that exited meanwhile took its token file with it.
          if (!run.exited)
            report(`${name}'s token file was not rewritten: ${error}`);
        }
      if (attachmentTokens && kind === "implement") {
        try {
          const upload = await attachmentTokens.get(run.repository);
          await writeSandboxAttachmentToken(
            join(run.sandbox, "github"),
            upload,
          );
        } catch (error) {
          if (!run.exited)
            report(
              `${name}'s attachment-upload credential was not refreshed: ${error}`,
            );
        }
      }
    }
  }

  async function readImplementationReviews(
    name: string,
    platform: RepositoryPlatform,
    issue: number,
    pullRequest: number,
  ) {
    try {
      return await platform.implementationReviews(pullRequest);
    } catch (error) {
      report(
        `${name}#${issue} PR #${pullRequest} review records could not be read: ${platformFailureDetail(error)}`,
      );
      return null;
    }
  }

  // A continuation names the PR it can change. A fresh launch checks the
  // candidates it might reuse, even if no host run survived.
  async function implementationRefusal(
    decision: Decision & { kind: "launch" },
    pass: Pass,
  ): Promise<ImplementationRefusal | null> {
    const { issue, continuation } = decision;
    const platform = pass.platform!;
    const target = continuation.target ?? continuation.mergeRelaunch;
    const previous = find(decision);
    const item = pass.read?.issues.find(({ number }) => number === issue);
    const targets = new Set([
      ...(pass.recordedPullRequests?.get(issue) ?? []),
      ...(previous?.ownedPullRequests ?? []),
      ...(item?.pullRequest ? [item.pullRequest.target.number] : []),
      ...(continuation.inputResume?.pullRequests ?? [])
        .filter((pr) => pr.state !== "merged")
        .map(({ number }) => number),
    ]);
    const pullRequests = target
      ? [target.number]
      : await platform
          .implementationPullRequests(issue, [...targets])
          .catch((error: unknown) => ({
            reason: `its pull requests could not be read: ${platformFailureDetail(error)}`,
          }));
    if ("reason" in pullRequests) return pullRequests;
    for (const number of pullRequests) {
      const reviews = await readImplementationReviews(
        pass.name,
        platform,
        issue,
        number,
      );
      if (!reviews)
        return { reason: `PR #${number} review records could not be read` };
      const failure = implementationLimitFailure(number, reviews);
      if (failure) return { reason: failure, exhausted: true };
    }
    return null;
  }

  async function launch(decision: Decision & { kind: "launch" }, pass: Pass) {
    const { repository, issue, continuation } = decision;
    const kind = continuation.runKind ?? "implement";
    // The decision core checked the arguments' placeholders for this launch.
    const invocationArguments = launchArguments(
      pass.configuration!,
      kind,
      issue,
      (continuation.target ?? continuation.mergeRelaunch)?.number,
    ) as string;
    const paths = directory(repository);
    // Run start mints the sandbox's token for its run kind alone.
    const token = await sandboxToken(repository, pass.configuration!, kind);
    const upload =
      kind === "implement"
        ? await attachmentTokens?.get(repository)
        : undefined;
    const git = hostGit(repository);
    const base = (await git(paths.clone, ["rev-parse", "HEAD"])).trim();
    const previous = find(decision);
    const mergeRelaunchHeads = [...(previous?.mergeRelaunchHeads ?? [])];
    if (
      continuation.mergeRelaunch &&
      !mergeRelaunchHeads.includes(mergeHead(continuation.mergeRelaunch))
    )
      mergeRelaunchHeads.push(mergeHead(continuation.mergeRelaunch));
    const checkout = runClone(repository, issue);
    await prepareRunClone(
      git,
      paths.clone,
      checkout,
      ports.remoteUrl(repository),
      configuration.gitIdentity,
      runBranch(issue),
      !usedRunClone(repository, issue),
    );
    const recovery = await readRecovery(git, checkout, runBranch(issue));
    const controller = new AbortController();
    const startedAt = ports.now().toISOString();
    // A relaunch appends to its attempt's log. Triage and review runs keep
    // their own logs beside implement's.
    const log = join(
      paths.logs,
      `issue-${issue}-${continuation.runKind ? `${continuation.runKind}-` : ""}attempt-${continuation.attempt}.log`,
    );
    await mkdir(paths.sandboxes, { recursive: true, mode: 0o700 });
    const sandbox = await mkdtemp(join(paths.sandboxes, `issue-${issue}-`));
    const raw = join(sandbox, "agent.log");
    let github, follower;
    try {
      await mkdir(join(sandbox, "github"), { mode: 0o700 });
      await mkdir(join(sandbox, "result"), { mode: 0o700 });
      github = await writeSandboxToken(join(sandbox, "github"), token);
      if (upload)
        await writeSandboxAttachmentToken(join(sandbox, "github"), upload);
      follower = await followRunLog(raw, log, redactor.redact);
    } catch (error) {
      await rm(sandbox, { recursive: true, force: true });
      throw error;
    }
    if (interrupting) {
      await follower.close();
      await rm(sandbox, { recursive: true, force: true });
      return;
    }
    forget(decision);
    const holdObserved =
      previous?.ended &&
      ("interrupted" in previous.ended || "paused" in previous.ended)
        ? previous.holdObserved
        : [];
    let account: string | null = null;
    try {
      account = await pass.platform!.filingAccount();
    } catch {
      // Installation tokens need not expose a viewer. Findings from an
      // unidentifiable credential require a person's trusted label.
    }
    const provenance: Provenance =
      continuation.relaunch && previous?.provenance
        ? previous.provenance
        : {
            id: randomUUID(),
            issue,
            at: startedAt,
            account,
            trusted: true,
            ...(decision.continuation.trigger && {
              trigger: decision.continuation.trigger,
            }),
          };
    const run: HostRun = {
      provenance,
      resultId: continuation.relaunch ? randomUUID() : provenance.id,
      configuration: pass.configuration!,
      privateClone: true,
      repository,
      base,
      image: pass.image!,
      issue,
      continuation: { ...continuation, ...(recovery && { recovery }) },
      provider: decision.provider,
      model: decision.model,
      effort: decision.effort,
      selection: decision.selection,
      ...(decision.standIn && { standIn: decision.standIn }),
      ...(decision.modelDecision && { modelDecision: decision.modelDecision }),
      ...(mergeRelaunchHeads.length && { mergeRelaunchHeads }),
      holdObserved: observeHolds(holdObserved, pass),
      ownedPullRequests:
        previous?.ownedPullRequests ??
        continuation.inputResume?.pullRequests.map(({ number }) => number),
      startedAt,
      pullRequestSince:
        previous?.pullRequestSince ??
        continuation.inputResume?.since ??
        continuation.inputResume?.pullRequests[0]?.createdAt ??
        continuation.mergeRelaunch?.createdAt ??
        startedAt,
      log,
      ended: null,
      sandbox,
      token,
      finished: Promise.resolve(),
      controller,
      exited: false,
      exitedAt: null,
      stopped: false,
      pausing: null,
      interrupted: false,
      settled: false,
    };
    try {
      record(run);
    } catch (error) {
      await follower.close().catch(() => {});
      await rm(sandbox, { recursive: true, force: true });
      throw error;
    }
    runs.push(run);
    cloneUsers.add(run);
    run.finished = ports
      .launch(run.provider, {
        model: run.model,
        effort: run.effort,
        name: `${repository}#${issue}`,
        cwd: checkout,
        image: pass.image!,
        prompt: prompt(run.continuation, {
          runClone: checkout,
          invocation: registry.providers
            .get(run.provider)!
            .renderInvocation(
              runKind(pass.configuration!, kind)!.skill,
              invocationArguments,
            ),
          retryTail: run.continuation.retry
            ? await retryLogTail(run.continuation.retry.log)
            : "",
          holds: ["release", "factory"].flatMap((scope) => {
            const held = repositoryHold(
              scope as "release" | "factory",
              pass,
              ownedPullRequests(
                run,
                run.continuation.target ?? run.continuation.mergeRelaunch,
              ),
            );
            return held ? [held] : [];
          }),
          resultPath: `${sandboxResultDirectory}/${resultFile}`,
          resultInstructions: resultGuidance(pass.configuration!, kind),
          reviewTarget:
            kind === "review"
              ? (continuation.target ?? continuation.mergeRelaunch)?.number
              : undefined,
          models: kind === "triage" ? registry.modelFacts : undefined,
          credentialLimits: upload
            ? "Use only the supplied credentials for their documented purposes; never discover or switch to other identities. FACTORY_ATTACHMENT_UPLOAD_TOKEN_FILE names the read-only file containing the supplied attachment-upload credential. Use it only for GitHub attachment uploads; keep the installation token for every other GitHub operation. Never put the upload token in the environment, logs or run result."
            : "Use only the supplied credentials; never discover or switch identities.",
        }),
        log: raw,
        idleTimeoutSeconds: settings.timeLimitMinutes * 60,
        mounts: [
          github,
          {
            hostPath: join(sandbox, "result"),
            sandboxPath: sandboxResultDirectory,
          },
        ],
        env: upload
          ? { ...sandboxEnvironment, ...attachmentUploadEnvironment }
          : sandboxEnvironment,
        signal: controller.signal,
        delivered: redactor.add,
      })
      .then((result) => {
        // Metadata is selected by the launcher; redact even these identities
        // before they become durable records or operator diagnostics.
        run.launchResult = Object.fromEntries(
          Object.entries(result).map(([key, value]) => [
            key,
            typeof value === "string" ? redactor.redact(value) : value,
          ]),
        ) as LaunchResult;
      })
      .catch((error) =>
        report(`run for ${repository}#${issue} ended with an error: ${error}`),
      )
      .then(() =>
        githubQuota.pass("run-exit", configuration.repositories, async () => {
          // An interrupted run's successor owns the durable record now. The
          // successor inspects its preserved branch before relaunching.
          if (run.exited) {
            await follower.close().catch(() => {});
            return;
          }
          // Establish all repositories' holds before any later admission.
          await quota.probe();
          try {
            const recovery = await readRecovery(
              git,
              checkout,
              runBranch(issue),
            );
            if (recovery) run.continuation.recovery = recovery;
            else delete run.continuation.recovery;
          } catch (error) {
            report(
              `recovery inspection for ${repository}#${issue} failed; retain the clone and inspect its run branch before retry: ${error}`,
            );
          }
          if (!run.launchResult?.completionSignal) {
            report(
              `${repository}#${issue} exited without completion signal; GitHub still decides delivery. Recovery state: ${JSON.stringify(run.continuation.recovery ?? { branch: runBranch(issue) })}; launch metadata: ${JSON.stringify(run.launchResult ?? null)}. Retain this clone and revalidate recovered work before publication.`,
            );
          }
          // A run the stop signal recorded has its record and directory settled.
          if (run.exited) {
            await follower.close().catch(() => {});
            return;
          }
          run.exited = true;
          run.exitedAt = ports.now();
          try {
            await follower.close();
          } catch (error) {
            report(
              `run for ${repository}#${issue} lost its log's end: ${error}`,
            );
          }
          // The raw log goes with the sandbox, so its end is read first. A stop
          // at the pause threshold decides how the run ended, whatever the log
          // says.
          if (run.pausing) run.ended = { paused: run.pausing };
          else {
            const readResult = readRunResult(
              join(sandbox, "result", resultFile),
              run.configuration,
              kind,
            );
            let originalReason: string | undefined;
            if ("invalid" in readResult) run.result = readResult;
            else {
              // Keep the raw reason out of run records and every public reader.
              const { originalReason: original, ...result } = readResult;
              originalReason = original;
              run.result = result;
            }
            report(
              `${repository}#${issue} ${"invalid" in run.result ? `ended without a valid run result: ${run.result.invalid}` : `ended with its run result, ${run.result.outcome}${run.result.reason ? `: ${run.result.reason}` : ""}`}${originalReason !== undefined ? `; original reason: ${JSON.stringify(originalReason)}` : ""}`,
            );
            try {
              const limit = registry.providers
                .get(run.provider)!
                .usageLimit(await readLogEnd(raw));
              if (limit) {
                const reset = limit.reset && redactor.redact(limit.reset);
                run.ended = {
                  paused: {
                    cause: "usage limit",
                    reset,
                    at: run.exitedAt.toISOString(),
                    until: pauseDeadline(reset, run.exitedAt).toISOString(),
                  },
                };
              }
            } catch (error) {
              report(
                `run for ${repository}#${issue} could not read its raw log's end: ${error}`,
              );
            }
          }
          pauseForQuota(run);
          await announceQuotaPause(run);
          try {
            // A token outlives no run.
            await rm(sandbox, { recursive: true, force: true });
            record(run);
          } catch (error) {
            report(
              `run for ${repository}#${issue} did not finish its records: ${error}`,
            );
          }
        }),
      )
      .finally(() => {
        cloneUsers.delete(run);
        if (run.removeClone) discardRunClone(run);
        pending.delete(run.finished);
      });
    pending.add(run.finished);
    await tell(
      pass,
      pass.read?.issues.find((item) => item.number === issue),
      {
        phase: phaseOf(run),
        facts: {
          state: "running",
          ...runFacts(run),
          link: undefined,
          summary:
            kind === "implement" && continuation.target
              ? `Hand-back ${handBackLimit} of ${handBackLimit} · implementation attempt ${implementationAttemptLimit} of ${implementationAttemptLimit}`
              : undefined,
        },
      },
    );
  }

  // What an ended run or a claim observed of the issue's pull requests.
  function endedFacts(decision: Decision, pass: Pass) {
    const run = find(decision);
    return run?.ended && "pullRequest" in run.ended
      ? run.ended
      : pass.read?.claims.find((claim) => claim.issue === decision.issue);
  }

  // Writes the open issue's run comment and an action to tell once. A
  // progress write is best-effort. A final write, a continuation, a terminal
  // result or an action is required and rejects, so it retries on a later pass.
  async function tell(
    pass: Pass,
    issue: Issue | undefined,
    update: RunUpdate,
    action?: Action,
    projectStop?: (resume: InputResume | undefined) => Promise<StopProjection>,
  ) {
    if (!issue) return;
    try {
      await pass.platform!.comments.write(issue.number, update, action, {
        projectStop,
      });
    } catch (error) {
      if (action || update.final || update.resume || update.result?.terminal)
        throw error;
      report(
        `${pass.name}#${issue.number} run comment was not written; a later write retries it: ${platformFailureDetail(error)}`,
      );
    }
  }

  // Project a settled phase at the writer from live issue facts. The previous
  // attempt supplies delivery context; the latest labels govern any request.
  async function stopProjection(
    pass: Pass,
    repository: Repository,
    issue: Issue,
    resume: InputResume | undefined,
    {
      previous,
      notify,
      observed,
    }: {
      previous?: HostRun;
      notify?: true;
      observed?: true;
    } = {},
  ): Promise<StopProjection> {
    const current = observed
      ? issue
      : await pass.platform!.refreshIssue(issue, ports.now());
    if (!current)
      return {
        facts: {
          state: "paused",
          reason: "the issue is closed",
          waits: undefined,
        },
      };
    const conventions = pass.configuration!;
    const { labels } = conventions;
    const asking = askLabels(labels).find((label) =>
      current.labels.includes(label),
    );
    const stop =
      asking ??
      stopLabels(labels).find((label) => current.labels.includes(label));
    const gates = gateLabels(labels);
    const reached = gates.filter((label) => current.labels.includes(label));
    const gate =
      resume?.review &&
      (reached.length || pass.gated?.includes(resume.review.target.number))
        ? (reached.length ? reached : gates).join(", ")
        : undefined;
    const mention =
      gate || (asking && asking !== labels.reporter)
        ? "maintainers"
        : asking
          ? "author"
          : undefined;
    if (!stop && !gate) {
      const releasing = transition(labels, "release").remove;
      const reason =
        exclusionReason(
          current.labels.filter((label) => !releasing.includes(label)),
          labels,
          resume?.review ? "merge" : "fresh",
        ) ??
        releasedWorkHold(
          current,
          repository,
          parentRepositories({
            servedRepositories: configuration.repositories,
            repositories: [
              repository,
              ...[...recent.values()].flatMap(({ read }) =>
                read && read.name !== repository.name ? [read] : [],
              ),
            ],
          }),
          !resume?.review,
        ) ??
        repositoryGate(repository)?.reason;
      return { facts: { state: "paused", reason, waits: undefined } };
    }
    if (!stop)
      return {
        facts: {
          state: "paused",
          reason: `review stopped at a gate (${gate})`,
          waits: undefined,
        },
      };
    const publicationStop =
      previous?.result &&
      !("invalid" in previous.result) &&
      previous.result.outcome === "stop" &&
      previous.result.state === labels.triage &&
      stop === labels.triage
        ? previous.result.reason
        : undefined;
    const triage = enabledRunKinds(conventions).includes("triage");
    // The trigger is checked on the current application's facts.
    const untriggered =
      !asking &&
      triage &&
      stop === labels.triage &&
      stopLabels(labels).every(
        (label) => label === stop || !current.labels.includes(label),
      ) &&
      !triageTrigger({ ...issue, ...current }, labels, {
        ready: labels.ready,
        ...repository.authorization,
      });
    const asked = asking ?? (publicationStop || untriggered ? stop : undefined);
    const id = previous?.provenance?.id ?? "claim";
    const action = !notify
      ? undefined
      : gate
        ? { key: `gate:${id}`, gate }
        : asked
          ? stopAction(`stop:${id}`, asked, labels, {
              triage,
              resume: stoppedWork(previous),
              keptGrant:
                current.grantVerdict && current.labels.includes(labels.ready),
              ...(untriggered && { reason: noTriageTrigger }),
            })
          : undefined;
    return {
      facts: {
        state: stop === labels.carried ? "carried" : "stopped",
        reason: `${publicationStop ? `${publicationStop}; ` : ""}waits in \`${stop}\``,
        waits: stop,
      },
      mention,
      action,
    };
  }

  async function apply(decision: Decision, pass: Pass) {
    const platform = pass.platform!;
    const issue = pass.read?.issues.find(
      (issue) => issue.number === decision.issue,
    );
    const { labels } = pass.configuration!;
    switch (decision.kind) {
      case "close": {
        await platform.close(decision.issue, decision.tickets);
        const run = find(decision);
        if (run && !run.exited)
          run.controller.abort(new Error("its parent issue is closed"));
        forget(decision, true);
        return;
      }
      case "complete":
        await tell(pass, issue, {
          phase: "merge",
          facts: { state: "merged" },
          final: true,
        });
        await platform.complete(decision.issue);
        forget(decision, true);
        return;
      case "claim":
        // Before the claim, so a refused write leaves the PR unclaimed.
        if (decision.returnToDraft)
          await platform.returnToDraft(decision.returnToDraft);
        await platform.transition(decision.issue, "claim");
        return;
      case "launch":
        await launch(decision, pass);
        return;
      case "stop": {
        const run = find(decision);
        if (!run || run.exited) return;
        if (!decision.pause) run.stopped = true;
        // The first stop at the pause threshold fixes the run's pause, kept
        // across a restart; a run that already exited ends as it exited.
        else if (!run.pausing) {
          run.pausing = decision.pause;
          record(run);
        }
        run.controller.abort(new Error(decision.reason));
        return;
      }
      case "fail": {
        // A pull request that closed or merged fails the merge itself.
        const run = find(decision);
        const ended = endedFacts(decision, pass);
        const phase =
          ended?.pullRequest === "closed" || ended?.pullRequest === "merged"
            ? "merge"
            : run
              ? phaseOf(run)
              : "implement";
        if (decision.implementationLimit)
          report(
            `${decision.repository}#${decision.issue} implement refused: ${decision.failure}`,
          );
        await tell(
          pass,
          issue,
          {
            phase,
            facts: {
              // The failed run's recorded model, as its valid result reports
              // it, even when its launch write never reached the comment.
              ...(run && phaseOf(run) === phase && runFacts(run)),
              state: "failed",
              reason: decision.failure,
              unpushable: decision.unpushedChanges,
            },
            final: true,
            mention: "maintainers",
          },
          {
            key: `failed:${run?.provenance?.id ?? "claim"}`,
            failed: labels.failed,
            ...(decision.implementationLimit && { retry: null }),
            reason: decision.failure,
            unpushable: decision.unpushedChanges
              ?.map((path) => `\`${path}\``)
              .join(", "),
            // A failed triage run consumed its trigger, so only the triage
            // state's new application runs it again.
            ...(run &&
              phaseOf(run) === "triage" &&
              enabledRunKinds(pass.configuration!).includes("triage") && {
                triage: labels.triage,
              }),
          },
        );
        await platform.transition(decision.issue, "fail");
        forget(decision);
        return;
      }
      case "keep": {
        // Awaiting merge takes no cap slot but retains its attempt and PR
        // history until the claim settles, including across a restart. The
        // next run kind takes a quiet keep's PR, so nothing awaits merge yet.
        if (!decision.quiet)
          await tell(pass, issue, {
            phase: "merge",
            facts: {
              state: "awaiting merge",
              reason: decision.reason,
              pastOutcome: decision.pastOutcome,
            },
          });
        const run = find(decision);
        if (run) record(run);
        return;
      }
      case "release": {
        const previous = find(decision);
        // A merged pull request that closed its issue ends the pass.
        if (!issue && endedFacts(decision, pass)?.pullRequest === "merged")
          await platform.comments.write(decision.issue, {
            phase: "merge",
            facts: { state: "merged" },
            final: true,
          });
        const stopping =
          previous?.result &&
          !("invalid" in previous.result) &&
          previous.result.outcome === "stop";
        const checkingStop = issue && (previous || !issue.continuation);
        const current =
          issue && checkingStop && !stopping && !isStopped(issue.labels, labels)
            ? await platform.refreshIssue(issue, ports.now())
            : issue;
        if (
          issue &&
          checkingStop &&
          (stopping || isStopped(current?.labels ?? [], labels))
        ) {
          const since = previous?.pullRequestSince ?? issue.continuation?.since;
          const observation = await platform.pullRequestObservation(
            decision.issue,
            since,
            false,
            previous?.continuation.target?.number ??
              issue.pullRequest?.target.number,
          );
          const ended =
            previous?.ended && "pullRequest" in previous.ended
              ? previous.ended
              : undefined;
          const ready =
            previous?.continuation.runKind === "review" &&
            ended?.openPullRequest &&
            !ended.openPullRequest.draft
              ? ended.openPullRequest
              : undefined;
          const review =
            ready && previous
              ? {
                  target: pullRequestIdentity(ready),
                  implementedBy: implementingProvider(previous, ready),
                  handBacks: previous.continuation.handBacks ?? 0,
                  gated:
                    gateLabels(labels).some((label) =>
                      issue.labels.includes(label),
                    ) ||
                    pass.gated === null ||
                    (pass.gated?.includes(ready.number) ?? false),
                }
              : undefined;
          if (previous || observation.pullRequests.length)
            await tell(
              pass,
              issue,
              {
                phase: previous ? phaseOf(previous) : "implement",
                facts: {},
                resume: {
                  ...(since && { since }),
                  pullRequests: observation.pullRequests.map((pr) => {
                    const implementedBy =
                      previous && implementingProvider(previous, pr);
                    return implementedBy ? { ...pr, implementedBy } : pr;
                  }),
                  ...(review && { review }),
                },
              },
              undefined,
              (resume) =>
                stopProjection(pass, pass.read!, issue, resume, {
                  previous,
                  notify: true,
                }),
            );
        }
        await platform.transition(
          decision.issue,
          "release",
          current?.labels ?? issue?.labels,
        );
        forget(decision, !issue);
        return;
      }
      case "pause": {
        const run = find(decision);
        if (!run || !pausedEnding(run)) return;
        await platform.transition(decision.issue, "pause");
        await tell(pass, issue, {
          phase: phaseOf(run),
          facts: {
            state: "paused",
            reason: decision.pause.cause,
            reset: decision.pause.reset,
          },
        });
        return;
      }
      case "unpause":
        await platform.transition(decision.issue, "unpause");
        return;
      case "skip":
        report(
          `${decision.repository}#${decision.issue} skipped: ${decision.reason}`,
        );
        return;
    }
  }

  async function tick(): Promise<Decision[]> {
    if (interrupting) return [];
    return githubQuota.pass("poll", configuration.repositories, poll);
  }

  async function poll(): Promise<Decision[]> {
    // Finish any earlier append and policy write before loading policy or
    // making a new observation. Persistence failure prevents this pass.
    events.recover();
    try {
      actionRequests.recover();
    } catch (error) {
      report(
        `Action-request journal recovery failed; pending requests will retry: ${error}`,
      );
    }
    if (!started) {
      start();
      started = true;
    }
    await quota.refresh();
    for (const run of runs.filter((run) => run.exited)) {
      // Exit observation includes reading the result and finishing the log.
      // Never classify an in-flight exit before a possible `done` is known.
      await run.finished;
      pauseForQuota(run);
      await announceQuotaPause(run);
    }
    const passes: Pass[] = [];
    for (const name of configuration.repositories)
      passes.push(await read(name));
    await quota.settled();
    for (const pass of passes) {
      const held = quota.hold(pass.name);
      if (held) {
        pass.paused = {
          cause: "host",
          reason: `GitHub rate limit; quota held until ${held.until}`,
        };
        pass.read = null;
      }
    }
    const readable = new Set(
      passes.filter((pass) => pass.read).map((pass) => pass.name),
    );
    const readings = await usage.read();
    const holds = usage.holds();
    providerReadings = readings;
    providerHolds = holds;
    const snapshot: Snapshot = {
      now: ports.now().toISOString(),
      repositories: passes.flatMap((pass) => (pass.read ? [pass.read] : [])),
      servedRepositories: passes.map((pass) => pass.name),
      runs: runs
        .filter((run) => readable.has(run.repository) || !run.exited)
        .map((run): Run => ({
          repository: run.repository,
          issue: run.issue,
          provider: run.provider,
          model: run.model,
          effort: run.effort,
          continuation: run.continuation,
          ...(run.selection && { selection: run.selection }),
          ...(run.standIn && { standIn: run.standIn }),
          ...(run.diversity && { diversity: run.diversity }),
          ...(run.modelDecision && { modelDecision: run.modelDecision }),
          holdObserved: run.holdObserved,
          ownedPullRequests: run.ownedPullRequests,
          ...(run.observedPullRequestHeads && {
            observedPullRequestHeads: run.observedPullRequestHeads,
          }),
          ...(run.result && { result: run.result }),
          startedAt: run.startedAt,
          log: run.log,
          exited: run.exited,
          ended: run.ended,
        })),
      usage: readings,
      holds,
      // The owner's resume requests apply here, at the pass's start.
      owners: owner.pass(readings, holds),
      settings,
    };
    for (const pass of passes) {
      if (pass.paused !== null)
        report(`${pass.name} is paused: ${pass.paused.reason}`);
      const held = repositoryHold("factory", pass)?.reason;
      if (held) report(`${pass.name} is held: ${held}`);
    }
    // Capture runs before inspecting the clones. A worker still active in
    // the snapshot cannot exit into another launch using an older branch read.
    for (const repository of snapshot.repositories) {
      const git = hostGit(repository.name);
      const branches = new Map<number, string | null>();
      for (const { number } of repository.issues) {
        const branch = await readRunCloneBranch(
          git,
          runClone(repository.name, number),
        );
        if (branch !== undefined) branches.set(number, branch);
      }
      repository.retainedCloneBranches = branches;
    }
    let plan = planFactory(snapshot, registry);
    // Inspect only the implement launches the other gates admit. A refusal
    // returns its slot to the queue, where the next candidate gets checked.
    const checked = new Set<string>();
    for (;;) {
      let refused = false;
      for (const decision of plan.decisions) {
        if (
          decision.kind !== "launch" ||
          decision.continuation.runKind !== undefined
        )
          continue;
        const key = `${decision.repository}#${decision.issue}`;
        if (checked.has(key)) continue;
        checked.add(key);
        const pass = passes.find(({ name }) => name === decision.repository)!;
        const refusal = await implementationRefusal(decision, pass);
        if (!refusal) continue;
        (pass.read!.implementationRefusals ??= new Map()).set(
          decision.issue,
          refusal,
        );
        refused = true;
      }
      if (!refused) break;
      plan = planFactory(snapshot, registry);
    }
    const { decisions, unverifiedHolds } = plan;
    const queues = readyQueue(snapshot, decisions, registry);
    // Hold comments retry independently; their availability never prevents
    // a time-limit stop or settlement of existing work.
    for (const pass of passes) {
      if (!pass.read || !pass.platform) continue;
      for (const issue of pass.read.issues) {
        if (interrupting) break;
        const holds = decisions.flatMap((decision) => {
          if (
            decision.repository !== pass.name ||
            decision.issue !== issue.number ||
            decision.kind !== "skip"
          )
            return [];
          if (decision.modelDecision)
            return [
              modelAdmissionHold(
                decision.modelDecision,
                decision.reason,
                decision.hold,
              ),
            ];
          return decision.hold
            ? [{ key: decision.hold, reason: decision.reason }]
            : [];
        });
        try {
          await pass.platform.reconcileHolds(
            issue.number,
            holds,
            issue.continuation
              ? (resume, observed) =>
                  stopProjection(pass, pass.read!, issue, resume, { observed })
              : undefined,
            // A worker or its retained result may have changed the issue
            // since inventory. Read again before reconciling its record.
            !runs.some(
              (run) =>
                run.repository === pass.name && run.issue === issue.number,
            ),
            unverifiedHolds.get(`${pass.name}#${issue.number}`),
          );
        } catch (error) {
          report(
            `${pass.name}#${issue.number} hold comments failed; reconciliation retries next pass: ${platformFailureDetail(error)}`,
          );
        }
      }
    }
    // A failed transition stops the repository's later decisions, such as
    // a launch after a claim that did not apply; other repositories continue.
    // Each stopped repository keeps the failure as its pass's.
    const stopped = new Map<string, string>();
    for (const decision of decisions) {
      if (interrupting) break;
      await quota.settled();
      if (decision.kind !== "stop" && quota.hold(decision.repository)) continue;
      if (stopped.has(decision.repository)) continue;
      try {
        await apply(
          decision,
          passes.find((pass) => pass.name === decision.repository)!,
        );
        if (decision.kind === "claim") {
          const launch = decisions.find(
            (next) =>
              next.kind === "launch" &&
              next.repository === decision.repository &&
              next.issue === decision.issue,
          );
          lastClaims.set(decision.repository, {
            at: ports.now().toISOString(),
            issue: decision.issue,
            runKind:
              (launch?.kind === "launch" && launch.continuation.runKind) ||
              "implement",
          });
        }
      } catch (error) {
        const failure = repositoryReason(
          decision.repository,
          `${decision.repository}#${decision.issue} ${decision.kind} failed, so ${decision.repository} waits for the next pass: ${platformFailureDetail(error)}`,
        );
        stopped.set(decision.repository, failure);
        report(failure);
      }
    }
    // A factory hold is a person's pause, so it never fails a pass.
    for (const pass of passes) {
      const previous = passHealth.get(pass.name) ?? unknownPassHealth;
      const failure = stopped.get(pass.name) ?? pass.paused?.reason;
      passHealth.set(pass.name, {
        failingSince:
          failure === undefined
            ? null
            : (previous.failingSince ?? snapshot.now),
        ...(failure !== undefined && { failure }),
        lastPublication: previous.lastPublication,
        lastSettlement: previous.lastSettlement,
      });
    }
    const providers = providerStatuses();
    events.commit(providers);
    const imageStorage = ports.imageStorageStatus?.();
    const credentials = credentialHealth({
      now: ports.now(),
      loginExpiries: Object.fromEntries(
        await Promise.all(
          [...registry.providers].map(async ([name, adapter]) => [
            name,
            await adapter.loginExpiry(),
          ]),
        ),
      ),
      observations: await readCredentialObservations(
        configuration.credentialObservations,
      ),
      version2: passes.some((pass) => pass.configuration?.version === 2),
    });
    const unresolved = runs.filter(
      (run) => !(run.exited && run.ended !== null && !publicationPending(run)),
    );
    try {
      await writeStatus(
        statusPath,
        hostStatus(
          snapshot.now,
          passes.map((pass) => {
            const held = repositoryHold("factory", pass)?.reason;
            return {
              name: pass.name,
              configuration: pass.configurationFile,
              modelPolicy: pass.modelPolicyFile,
              paused:
                pass.paused ??
                (held
                  ? { cause: "factory-hold" as const, reason: held }
                  : null),
              pass: passHealth.get(pass.name)!,
              ownerWaits: pass.ownerWaits,
              readyQueue: queues.get(pass.name) ?? null,
              lastClaim: lastClaims.get(pass.name) ?? null,
              publicationHolds: runs.flatMap((run) =>
                run.repository === pass.name &&
                run.publicationWait &&
                !run.publicationWait.answered &&
                !pass.read?.issues.some(
                  (issue) =>
                    issue.number === run.issue &&
                    usesHandDelivery(issue, pass.read!.configuration.labels),
                )
                  ? [
                      {
                        issue: run.issue,
                        reason: redactor.redact(run.publicationWait.reason),
                      },
                    ]
                  : [],
              ),
            };
          }),
          decisions,
          providers,
          imageStorage
            ? (JSON.parse(
                redactor.redact(JSON.stringify(imageStorage)),
              ) as ImageStorageStatus)
            : undefined,
          runs,
          configuration.implement,
          unresolved.map(unresolvedRun),
          credentials,
          unresolved.map(
            ({ repository, issue, startedAt, provider, model, effort }) => ({
              repository,
              issue,
              startedAt,
              provider,
              model,
              effort,
            }),
          ),
          release,
        ),
      );
    } catch (error) {
      report(`the status file was not written: ${error}`);
    }
    if (!interrupting) await retain(passes);
    return decisions;
  }

  // The runs the host holds whose ending is not resolved: running, stopping,
  // or exited while publication or ending observation is pending. A restart
  // gives a recovered run an ending before its result is posted, so that
  // run's publication still leaves it unresolved.
  function unresolvedRun(run: HostRun): UnresolvedRun {
    return {
      repository: run.repository,
      issue: run.issue,
      runKind: run.continuation.runKind ?? "implement",
      startedAt: run.startedAt,
      limitAt: new Date(
        Date.parse(run.startedAt) + settings.timeLimitMinutes * 60_000,
      ).toISOString(),
      phase: run.exited
        ? "exited"
        : run.stopped || run.pausing
          ? "stopping"
          : "running",
      resultPosted: run.resultPosted === true,
    };
  }

  // Once a pass has prepared every repository's image, the factory's obsolete
  // images beyond the host's allowance go. A repository without one this pass
  // could still need any of them, so until then none goes. On a host that
  // builds in the factory builder, its old cache is pruned either way. A
  // failure here is reported and leaves the pass and its images as they are.
  async function retain(passes: Pass[]) {
    const waiting = passes.filter((pass) => pass.image === null);
    const wait = waiting.length
      ? `sandbox image retention waits for the current images of ${waiting.map((pass) => pass.name).join(", ")}`
      : null;
    if (wait !== null && wait !== retentionWait) report(wait);
    retentionWait = wait;
    if (wait === null)
      try {
        const { removed, problems } = await ports.retainImages(
          passes.map((pass) => pass.image!),
          runs.filter((run) => !run.exited).map((run) => run.image),
        );
        if (removed.length > 0)
          report(`removed obsolete sandbox images: ${removed.join(", ")}`);
        for (const problem of problems)
          report(`sandbox image retention: ${problem}`);
      } catch (error) {
        report(`sandbox image retention removed nothing: ${error}`);
      }
    try {
      const freed = await ports.pruneBuildCache();
      if (freed !== null)
        report(`pruned the sandbox build cache, freeing ${freed}`);
    } catch (error) {
      report(`the sandbox build cache was not pruned: ${error}`);
    }
  }

  // After launches have been stopped or finished, wait for their log and
  // record writes, including runs a later pass has already forgotten.
  async function drain(): Promise<void> {
    await Promise.all(pending);
  }

  return { tick, interrupt, drain, refreshTokens, report };
}

// Whether a failure describes the repository's shared quota or credential
// rather than the one issue whose write it refused.
function repositoryWide(error: unknown): boolean {
  return (
    error instanceof QuotaHeld ||
    (error instanceof PlatformError &&
      ["rateLimited", "unauthenticated", "forbidden"].includes(error.reason))
  );
}

function usesHandDelivery(issue: Issue, labels: Labels): boolean {
  return (
    labels.skip !== undefined &&
    issue.labels.includes(labels.skip) &&
    issue.labels.includes(labels.ready)
  );
}

// Whether the run's result and report have yet to finish publication. An
// interrupted or paused run launches again rather than posting.
function publicationPending(run: HostRun): boolean {
  return (
    run.result !== undefined &&
    !("invalid" in run.result) &&
    !run.resultPosted &&
    !run.interrupted &&
    !pausedEnding(run)
  );
}

// How a run ended, when it paused.
function pausedEnding(run: Pick<Run, "ended">): { paused: Pause } | null {
  return run.ended && "paused" in run.ended ? run.ended : null;
}

// A recovered paused run keeps the pause time and deadline it recorded. A
// record from before they were recorded pauses at its exit, or, lacking that,
// at its start, so its deadline counts from then and never from the restart.
function recoveredPause(recorded: {
  ended: { paused: Partial<Pause> & Pick<Pause, "reset"> };
  exitedAt?: string | null;
  startedAt: string;
}): { paused: Pause } {
  const { paused } = recorded.ended;
  if (typeof paused.at === "string" && typeof paused.until === "string")
    return { paused: paused as Pause };
  const at = new Date(recorded.exitedAt ?? recorded.startedAt);
  return {
    paused: {
      cause: "usage limit",
      reset: paused.reset,
      at: at.toISOString(),
      until: pauseDeadline(paused.reset, at).toISOString(),
    },
  };
}

// The implement or review work a stopped run leaves to resume, without a
// run the work its claim kept; a triage run leaves none.
function stoppedWork(
  run: Pick<Run, "continuation"> | undefined,
): "implement" | "review" | undefined {
  const kind = run?.continuation.runKind ?? "implement";
  return kind === "triage" ? undefined : kind;
}

// Records predating per-launch result identity retain their published identity.
function terminalIdentity(run: HostRun): string {
  return run.resultId ?? run.provenance?.id ?? run.startedAt;
}

// The run comment's phase a run works in: a merge relaunch merges.
function phaseOf(run: Pick<Run, "continuation">): Phase {
  return run.continuation.mergeRelaunch
    ? "merge"
    : (run.continuation.runKind ?? "implement");
}

// A run's facts on its phase's line; review rounds count its hand-backs.
function runFacts(run: Run) {
  return {
    provider: run.provider,
    model: run.model,
    effort: run.effort,
    standIn: run.standIn,
    modelDecision: run.modelDecision,
    attempt: run.continuation.attempt,
    round:
      run.continuation.runKind === "review" ||
      run.continuation.handBacks !== undefined
        ? (run.continuation.handBacks ?? 0) + 1
        : undefined,
  };
}

// The state a run result's outcome leaves its phase in.
const outcomeStates = {
  done: "done",
  stop: "stopped",
  failed: "failed",
} as const;

async function retryLogTail(path: string): Promise<string> {
  let tail = "";
  try {
    const log = await readFile(path, "utf8");
    const lines = log.split("\n");
    const terminated = lines.at(-1) === "";
    if (terminated) lines.pop();
    tail = lines.slice(-200).join("\n") + (log && terminated ? "\n" : "");
    const bytes = Buffer.from(tail);
    let begin = Math.max(0, bytes.length - 16 * 1024);
    // Keep valid UTF-8 when the byte cap lands inside a character.
    while (begin < bytes.length && (bytes[begin] & 0xc0) === 0x80) begin++;
    tail = bytes.subarray(begin).toString("utf8");
  } catch {
    // A missing or unreadable first-attempt log does not prevent a retry.
  }
  return tail;
}
