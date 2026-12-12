import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decideFactory,
  type Claim,
  type Decision,
  type Issue,
  type Models,
  type Repository,
  type Run,
  type Continuation,
  type Settings,
  type Snapshot,
} from "../src/factory.ts";
import type { FactoryConfiguration } from "../src/factory-configuration.ts";
import { holdKeys } from "../src/hold-comments.ts";
import type { ModelPolicy } from "../src/model-policy.ts";
import type { MergeRelaunch } from "../src/platform.ts";
import type { Actor } from "../src/readiness.ts";
import { createRegistry } from "../src/providers.ts";
import { fresh } from "../src/usage.ts";

// Run kinds through the decision core, on a version 3 configuration and a
// host whose capabilities are placeholder providers and models.
const now = "2026-10-09T12:00:00Z";
const widgets = "acme/widgets";
const owner: Actor = { kind: "user", login: "owner", role: "admin" };

const capabilities = [
  "provider-a/model-impl",
  "provider-a/model-review",
  "provider-a/model-host",
  "provider-a/model-triage",
  "provider-b/model-host",
  "provider-b/model-retry",
  "provider-b/model-label",
];

// The host's resolver over those capabilities; a model outside them is an
// error, as an unconfigured provider or a model outside `models.allowed` is.
const models: Models = {
  modelFacts: { effort: "medium", defaults: {}, catalog: [] },
  resolveModel(value) {
    const [name, effort = "medium"] = value.split("@");
    if (!capabilities.includes(name))
      return { error: `model ${name} is outside this host's capabilities` };
    const [provider, model] = name.split("/");
    return { provider, model, effort };
  },
  resolveModelLabel(prefix, label) {
    return models.resolveModel(label.slice(prefix.length));
  },
};

const labels = {
  triage: "state:triage",
  reporter: "state:reporter",
  grill: "state:grill",
  owner: "state:owner",
  carried: "settled-elsewhere",
  ready: "state:ready",
  ownerReview: "gate:owner-review",
  majorRelease: "gate:major-release",
  running: "factory:running",
  paused: "factory:paused",
  failed: "factory:failed",
  skip: "factory:skip",
  hold: "factory:hold",
  releaseHold: "factory:release-hold",
};

type Kinds = {
  triage?: boolean;
  review?: boolean;
  differentProvider?: boolean;
};

function configuration({
  triage = true,
  review = true,
  differentProvider,
}: Kinds = {}): FactoryConfiguration {
  return {
    version: 3,
    labels,
    contractResult: {
      marker: "repo-canon:issue-contract-state",
      author: "github-actions[bot]",
    },
    modelLabelPrefix: "model:",
    runKinds: {
      implement: { skill: "implement", arguments: "#{issue}" },
      ...(triage && { triage: { skill: "triage", arguments: "#{issue}" } }),
      ...(review && {
        review: {
          skill: "review",
          arguments: "#{pullRequest}",
          ...(differentProvider !== undefined && { differentProvider }),
        },
      }),
    },
  };
}

function issue(
  number: number,
  issueLabels: string[] = [labels.ready],
  details: Partial<Issue> = {},
): Issue {
  const createdAt = `2026-10-0${number}T00:00:00Z`;
  return {
    number,
    createdAt,
    labels: issueLabels,
    ready: issueLabels.includes(labels.ready)
      ? { at: createdAt, actor: owner }
      : null,
    triage: issueLabels.includes(labels.triage)
      ? { at: createdAt, actor: owner }
      : null,
    editedAt: null,
    contractHold: null,
    nativeParent: null,
    latestLink: null,
    linkAdditions: null,
    subIssues: [],
    blockedBy: [],
    ...details,
  };
}

const pr: MergeRelaunch = {
  number: 42,
  headCommit: "a".repeat(40),
  baseBranch: "main",
  createdAt: "2026-10-09T11:30:00Z",
};

function run(
  details: Partial<Omit<Run, "continuation">> & {
    continuation?: Partial<Continuation>;
  } = {},
): Run {
  const { continuation, ...rest } = details;
  return {
    repository: widgets,
    issue: 4,
    provider: "provider-a",
    model: "model-impl",
    effort: "medium",
    continuation: { attempt: 1, ...continuation },
    startedAt: "2026-10-09T11:00:00Z",
    log: "/srv/factory/logs/issue-4-attempt-1.log",
    exited: details.ended != null,
    ended: null,
    ...rest,
  };
}

// An ended run whose one open PR is `pr`, still a draft when `draft`.
function ended(
  details: Partial<Omit<Run, "continuation">> & {
    continuation?: Partial<Continuation>;
  } = {},
  draft = false,
): Run {
  return run({
    ended: {
      timedOut: false,
      pullRequest: "open",
      openPullRequest: { ...pr, ...(draft && { draft: true as const }) },
      ...(draft &&
        details.continuation?.runKind === "review" && {
          implementationReviews: {
            nonHoldingHeads: [pr.headCommit],
            holdingHeads: [],
          },
        }),
    },
    ...details,
  });
}

function decide({
  issues = [issue(4)],
  runs = [],
  claims = [],
  kinds,
  policy,
  settings = {},
  details = {},
  repositories,
  usage = {},
  owners = {},
  holds = {},
  resolver = models,
}: {
  issues?: Issue[];
  runs?: Run[];
  claims?: Claim[];
  kinds?: Kinds;
  policy?: ModelPolicy;
  settings?: Partial<Settings>;
  details?: Partial<Repository>;
  repositories?: Repository[];
  usage?: Snapshot["usage"];
  owners?: Snapshot["owners"];
  holds?: Snapshot["holds"];
  resolver?: Models;
} = {}): Decision[] {
  const snapshot: Snapshot = {
    now,
    repositories: repositories ?? [
      {
        name: widgets,
        configuration: configuration(kinds),
        authorization: { authorizedRoles: ["admin"], neverAuthorize: [] },
        paused: null,
        issues,
        claims,
        modelPolicy: policy ?? null,
        ...details,
      },
    ],
    runs,
    usage,
    holds,
    owners,
    settings: {
      defaultModel: "provider-a/model-impl",
      retryModel: "provider-b/model-retry",
      caps: { "provider-a": 2, "provider-b": 2 },
      drainThreshold: 80,
      pauseThreshold: null,
      timeLimitMinutes: 240,
      ...settings,
    },
  };
  return decideFactory(snapshot, resolver);
}

const at = { repository: widgets, issue: 4 };

function launchOf(decisions: Decision[]) {
  const launch = decisions.find((decision) => decision.kind === "launch");
  return launch?.kind === "launch" ? launch : undefined;
}

function skipOf(decisions: Decision[]) {
  const skip = decisions.find((decision) => decision.kind === "skip");
  return skip?.kind === "skip" ? skip : undefined;
}

const pairSettings: Partial<Settings> = {
  defaultModel: "gpt-narrow",
  retryModel: "gpt-narrow",
  reviewModel: "gpt-narrow",
  triageModel: "gpt-narrow",
  caps: { codex: 2, "claude-code": 2 },
};

function pairRegistry() {
  return createRegistry(
    {
      codex: { credential: "/unused" },
      "claude-code": { credential: "/unused" },
    },
    {
      effort: "medium",
      metadata: {
        "gpt-narrow": { narrowerThan: ["claude-code/claude-broad"] },
        "claude-broad": { effort: "high" },
      },
    },
  );
}

// Half the week has elapsed at `now`, independently of either provider's use.
function weekly(used: number) {
  const reset = "2026-10-13T00:00:00Z";
  return { used, at: now, reset, windows: [{ used, reset, minutes: 10080 }] };
}

test("all stages that select the issue label run it or wait", () => {
  const label = "model:gpt-narrow@low";
  const fromLabel = { source: "issue-label" } as const;
  const policy: ModelPolicy = {
    version: 1,
    fallback: "host-default",
    runKinds: {
      implement: {
        initial: { provider: "claude-code", model: "claude-broad" },
        retry: fromLabel,
      },
      triage: fromLabel,
      review: fromLabel,
    },
  };
  const hostModel = "claude-code/claude-broad";
  const base = {
    resolver: pairRegistry(),
    settings: {
      ...pairSettings,
      defaultModel: hostModel,
      retryModel: hostModel,
      reviewModel: hostModel,
      triageModel: hostModel,
    },
    policy,
    kinds: { differentProvider: true },
  };
  const cases: [string, NonNullable<Parameters<typeof decide>[0]>][] = [
    ["triage", { issues: [issue(4, [labels.triage, label])] }],
    ["initial", { issues: [issue(4, [labels.ready, label])] }],
    [
      "retry",
      {
        issues: [issue(4, [...claimed, label])],
        runs: [failedFirst],
      },
    ],
    [
      "review",
      {
        issues: [issue(4, [...claimed, label])],
        runs: [ended({ provider: "codex", model: "gpt-narrow" }, true)],
      },
    ],
    [
      "hand-back",
      {
        issues: [issue(4, [...claimed, label])],
        runs: [ended({ continuation: { runKind: "review" } }, true)],
      },
    ],
  ];
  for (const [stage, details] of cases) {
    const decisions = decide({
      ...base,
      ...details,
      usage: { codex: weekly(20), "claude-code": weekly(30) },
    });
    const launch = launchOf(decisions);
    if (stage === "review") {
      assert.equal(launch, undefined);
      assert.equal(skipOf(decisions)?.hold, holdKeys.configuration);
      assert.match(skipOf(decisions)?.reason ?? "", /The review stage/);
      continue;
    }
    assert.equal(launch?.selection, "issue-label", stage);
    assert.equal(launch?.model, "gpt-narrow", stage);
    assert.equal(launch?.effort, "low", stage);
    assert.equal(launch?.standIn, undefined, stage);
    const held = decide({
      ...base,
      ...details,
      usage: { codex: weekly(85), "claude-code": weekly(30) },
    });
    assert.equal(launchOf(held), undefined, stage);
    assert.match(skipOf(held)?.reason ?? "", /codex usage 85%/, stage);
  }
  const different = launchOf(
    decide({
      ...base,
      issues: [issue(4, [...claimed, label])],
      runs: [
        ended(
          {
            provider: "claude-code",
            model: "claude-broad",
            continuation: { attempt: 2 },
          },
          true,
        ),
      ],
      usage: { "claude-code": weekly(30) },
    }),
  );
  assert.equal(different?.selection, "issue-label");
  assert.equal(different?.modelDecision?.diversity?.outcome, "satisfied");
});

test("spare usage stands in a broader model and resolves that model's effort", () => {
  const launch = launchOf(
    decide({
      resolver: pairRegistry(),
      settings: pairSettings,
      policy: { version: 1, fallback: "wait", runKinds: {} },
      usage: { codex: weekly(20), "claude-code": weekly(30) },
    }),
  );
  assert.partialDeepStrictEqual(launch, {
    kind: "launch",
    ...at,
    provider: "claude-code",
    model: "claude-broad",
    effort: "high",
    selection: "stand-in",
    standIn: {
      chosen: "codex/gpt-narrow",
      reason: { kind: "spare usage", used: 30, elapsed: 50 },
    },
    continuation: { attempt: 1 },
  });
});

test("an unavailable host default waits despite a launchable broader model", () => {
  for (const broader of [weekly(30), weekly(60)]) {
    const decisions = decide({
      resolver: pairRegistry(),
      settings: pairSettings,
      usage: { codex: weekly(85), "claude-code": broader },
    });
    assert.equal(launchOf(decisions), undefined);
    assert.equal(
      skipOf(decisions)?.reason,
      "codex usage 85% is at or above the 80% drain threshold",
    );
  }
});

test("stand-ins respect pace, freshness, caps and every existing hold", () => {
  const base = { resolver: pairRegistry(), settings: pairSettings };
  // Case B: the narrower provider is over pace, but can still launch.
  assert.equal(
    launchOf(
      decide({
        ...base,
        usage: { codex: weekly(65), "claude-code": weekly(30) },
      }),
    )?.selection,
    "stand-in",
  );
  for (const broader of [
    weekly(50),
    weekly(60),
    null,
    fresh({ ...weekly(30), at: "2026-10-09T11:00:00Z" }, new Date(now)),
  ])
    assert.equal(
      launchOf(
        decide({
          ...base,
          usage: { codex: weekly(20), "claude-code": broader },
        }),
      )?.model,
      "gpt-narrow",
    );
  assert.equal(
    launchOf(
      decide({
        ...base,
        settings: { ...pairSettings, caps: { codex: 2, "claude-code": 0 } },
        usage: { "claude-code": weekly(30) },
      }),
    )?.model,
    "gpt-narrow",
  );
  assert.equal(
    launchOf(
      decide({
        ...base,
        settings: { ...pairSettings, caps: { codex: 0, "claude-code": 0 } },
        usage: { "claude-code": weekly(30) },
      }),
    ),
    undefined,
  );
  assert.equal(
    launchOf(
      decide({
        ...base,
        usage: { "claude-code": weekly(80) },
        settings: { ...pairSettings, caps: { codex: 0, "claude-code": 2 } },
      }),
    ),
    undefined,
  );
  assert.equal(
    launchOf(
      decide({
        ...base,
        usage: { "claude-code": weekly(30) },
        owners: {
          "claude-code": { hold: { since: now, used: 85 }, reserve: null },
        },
      }),
    )?.model,
    "gpt-narrow",
  );
  for (const details of [
    { settings: { ...pairSettings, caps: { codex: 0, "claude-code": 2 } } },
    { owners: { codex: { hold: { since: now, used: 85 }, reserve: null } } },
    {
      holds: {
        codex: { used: 85, at: now, since: now, until: "2026-10-09T13:00:00Z" },
      },
    },
  ]) {
    const blocked = decide({
      ...base,
      ...details,
      usage: { "claude-code": weekly(30) },
    });
    assert.equal(launchOf(blocked), undefined);
    assert.match(skipOf(blocked)?.reason ?? "", /codex/);
  }
});

test("only fresh host defaults use pace while named stage preferences stay selected", () => {
  const base = {
    resolver: pairRegistry(),
    settings: pairSettings,
    usage: { "claude-code": weekly(30) },
  };
  const preferred = { provider: "codex", model: "gpt-narrow", effort: "low" };
  const policy: ModelPolicy = {
    version: 1,
    fallback: "host-default",
    runKinds: {
      implement: { initial: preferred, retry: preferred },
      triage: preferred,
      review: preferred,
    },
  };
  for (const details of [
    { issues: [issue(4, [labels.triage])] },
    { issues: [issue(4)] },
    {
      issues: [issue(4, claimed)],
      runs: [
        run({
          provider: "codex",
          model: "gpt-narrow",
          ended: { timedOut: false, pullRequest: "none" },
        }),
      ],
    },
    {
      issues: [issue(4, claimed)],
      runs: [ended({ provider: "codex", model: "gpt-narrow" }, true)],
    },
  ]) {
    const launch = launchOf(decide({ ...base, ...details }));
    assert.equal(launch?.selection, "stand-in");
    assert.equal(launch?.model, "claude-broad");
    const preferredLaunch = launchOf(decide({ ...base, ...details, policy }));
    assert.equal(preferredLaunch?.selection, "policy");
    assert.equal(preferredLaunch?.model, "gpt-narrow");
    assert.equal(preferredLaunch?.effort, "low");
    assert.equal(preferredLaunch?.standIn, undefined);
  }
  const retry = launchOf(
    decide({
      ...base,
      issues: [issue(4, [...claimed, "model:claude-broad@high"])],
      runs: [failedFirst],
      policy,
    }),
  );
  assert.equal(retry?.continuation.attempt, 2);
  assert.equal(retry?.selection, "policy");
  assert.equal(retry?.model, "gpt-narrow");
  assert.equal(retry?.effort, "low");
});

test("interrupted, paused and merge relaunches keep their model, effort and stand-in history", () => {
  const historicalStandIn = {
    chosen: "claude-code/claude-narrow",
    reason: {
      kind: "chosen provider cannot launch" as const,
      reason: "claude-code already runs its cap of 2 agents",
    },
  };
  for (const previous of [
    run({
      provider: "codex",
      model: "gpt-narrow",
      ended: { interrupted: true },
    }),
    run({
      provider: "codex",
      model: "gpt-narrow",
      ended: {
        paused: {
          cause: "usage limit",
          reset: null,
          at: "2026-10-09T11:00:00Z",
          until: "2026-10-09T11:30:00Z",
        },
      },
    }),
    run({
      provider: "codex",
      model: "gpt-narrow",
      continuation: { runKind: "review" },
      ended: {
        timedOut: false,
        pullRequest: "open",
        openPullRequest: pr,
        mergeCandidate: pr,
      },
    }),
  ]) {
    const decisions = decide({
      resolver: pairRegistry(),
      settings: pairSettings,
      usage: { "claude-code": weekly(30) },
      issues: [
        issue(4, [
          ...claimed,
          ...(previous.ended && "paused" in previous.ended
            ? [labels.paused]
            : []),
        ]),
      ],
      runs: [{ ...previous, effort: "low", standIn: historicalStandIn }],
    });
    const launch = launchOf(decisions);
    assert.equal(
      launch?.selection,
      "recorded",
      JSON.stringify({ previous, decisions }),
    );
    assert.equal(launch?.provider, "codex");
    assert.equal(launch?.model, "gpt-narrow");
    assert.equal(launch?.effort, "low");
    assert.deepEqual(launch?.standIn, historicalStandIn);
  }
});

test("host-default pace can satisfy review diversity under wait and preserves diversity already available", () => {
  const resolver = pairRegistry();
  const base = {
    resolver,
    settings: { ...pairSettings, reviewModel: "gpt-narrow" },
    issues: [issue(4, claimed)],
    kinds: { differentProvider: true },
    usage: { codex: weekly(20), "claude-code": weekly(30) },
  };
  const same = launchOf(
    decide({
      ...base,
      runs: [ended({ provider: "claude-code", model: "claude-broad" }, true)],
    }),
  );
  assert.equal(same?.model, "gpt-narrow");
  assert.equal(same?.selection, "host-default");
  assert.deepEqual(same?.modelDecision?.paceDeclined, [
    { broader: "claude-code/claude-broad", kind: "implemented the change" },
  ]);
  const other = launchOf(
    decide({
      ...base,
      runs: [ended({ provider: "codex", model: "gpt-narrow" }, true)],
      policy: { version: 1, fallback: "wait", runKinds: {} },
    }),
  );
  assert.equal(other?.model, "claude-broad");
  assert.equal(other?.selection, "stand-in");
  assert.equal(other?.modelDecision?.diversity?.outcome, "satisfied");
  const drainedPace = decide({
    ...base,
    runs: [ended({ provider: "codex", model: "gpt-narrow" }, true)],
    usage: { codex: weekly(20), "claude-code": weekly(85) },
  });
  assert.equal(launchOf(drainedPace), undefined);
  assert.deepEqual(skipOf(drainedPace)?.modelDecision?.paceDeclined, [
    {
      broader: "claude-code/claude-broad",
      kind: "cannot launch",
      reason: "claude-code usage 85% is at or above the 80% drain threshold",
    },
  ]);
  // A named review preference can still use the host review default for diversity.
  const diverse = launchOf(
    decide({
      ...base,
      runs: [ended({ provider: "claude-code", model: "claude-broad" }, true)],
      policy: {
        version: 1,
        fallback: "host-default",
        runKinds: {
          review: { provider: "claude-code", model: "claude-broad" },
        },
      },
    }),
  );
  assert.equal(diverse?.model, "gpt-narrow");
  assert.equal(diverse?.selection, "diversity");
});

test("pairs are direct and ordered, never downgrade, and leave policy fallback in place", () => {
  const resolver = createRegistry(
    {
      codex: { credential: "/unused" },
      "claude-code": { credential: "/unused" },
    },
    {
      effort: "medium",
      metadata: {
        "gpt-narrow": {
          narrowerThan: ["claude-code/claude-broad", "codex/gpt-other"],
        },
        "claude-broad": { narrowerThan: ["codex/gpt-widest"] },
      },
    },
  );
  const base = {
    resolver,
    settings: pairSettings,
    usage: { codex: weekly(20), "claude-code": weekly(30) },
  };
  assert.equal(launchOf(decide(base))?.model, "claude-broad");
  assert.equal(
    launchOf(
      decide({
        ...base,
        settings: { ...pairSettings, caps: { codex: 2, "claude-code": 0 } },
      }),
    )?.model,
    "gpt-other",
  );
  assert.equal(
    launchOf(
      decide({
        ...base,
        issues: [issue(4, [labels.ready, "model:gpt-widest"])],
      }),
    )?.model,
    "gpt-widest",
  );
  assert.equal(
    launchOf(
      decide({
        ...base,
        issues: [issue(4, [labels.ready, "model:claude-broad"])],
        usage: { "claude-code": weekly(30), codex: weekly(60) },
      }),
    )?.model,
    "claude-broad",
  );
  // With no direct candidate available the transitive gpt-widest isn't tried.
  const direct = createRegistry(
    {
      codex: { credential: "/unused" },
      "claude-code": { credential: "/unused" },
    },
    {
      effort: "medium",
      metadata: {
        "gpt-narrow": { narrowerThan: ["claude-code/claude-broad"] },
        "claude-broad": { narrowerThan: ["codex/gpt-widest"] },
      },
    },
  );
  assert.equal(
    launchOf(
      decide({
        ...base,
        resolver: direct,
        settings: { ...pairSettings, caps: { codex: 2, "claude-code": 0 } },
      }),
    )?.model,
    "gpt-narrow",
  );
  const fallback = launchOf(
    decide({
      ...base,
      resolver: direct,
      settings: {
        ...pairSettings,
        defaultModel: "codex/gpt-host",
        caps: { codex: 2, "claude-code": 0 },
      },
      policy: {
        version: 1,
        fallback: "host-default",
        runKinds: {
          implement: {
            initial: { provider: "claude-code", model: "claude-broad" },
          },
        },
      },
      usage: {},
    }),
  );
  assert.equal(fallback?.model, "gpt-host");
  assert.equal(fallback?.selection, "fallback");
});

// A version 3 issue's labels while a run holds it.
const claimed = [labels.ready, labels.running];

test("a carried issue is excluded and never claimed, even with a ready or triage label", () => {
  for (const other of [[], [labels.ready], [labels.triage]]) {
    const decisions = decide({
      issues: [issue(4, [labels.carried, ...other], { author: owner })],
    });
    assert.equal(launchOf(decisions), undefined);
    assert.ok(!decisions.some((decision) => decision.kind === "claim"));
    assert.equal(
      skipOf(decisions)?.reason,
      `${other.includes(labels.triage) ? "triage waits: " : ""}carried by another record or ticket`,
    );
  }
});

// Custom names prove pickup reads roles from each repository's configuration.
const priorityLabels = {
  ...labels,
  priorityHigh: "urgent",
  priorityNormal: "ordinary",
  priorityLow: "later",
};
const priorityConfiguration: FactoryConfiguration = {
  ...configuration(),
  labels: priorityLabels,
};
const launchedIssues = (decisions: Decision[]) =>
  decisions
    .filter((decision) => decision.kind === "launch")
    .map(({ repository, issue }) => `${repository}#${issue}`);

test("pickup orders high, normal and unlabelled, then low before issue age", () => {
  assert.deepEqual(
    launchedIssues(
      decide({
        issues: [
          issue(1, [labels.ready, "later"]),
          issue(2),
          issue(3, [labels.ready, "ordinary"]),
          issue(4, [labels.ready, "urgent"]),
        ],
        details: { configuration: priorityConfiguration },
        settings: { caps: { "provider-a": 4 } },
      }),
    ),
    [widgets + "#4", widgets + "#2", widgets + "#3", widgets + "#1"],
  );
});

test("priority takes the available cap slot without bypassing issue gates", () => {
  const decisions = decide({
    issues: [
      issue(1, [labels.ready, "later"]),
      issue(2),
      issue(3, [labels.ready, "urgent"], {
        blockedBy: [{ number: 1, state: "open" }],
      }),
      issue(4, ["urgent"]),
      issue(5, [labels.ready, "urgent"], { ready: null }),
      issue(6, [labels.ready, labels.skip, "urgent"]),
      issue(7, [labels.ready, "urgent"]),
    ],
    details: { configuration: priorityConfiguration },
    settings: { caps: { "provider-a": 1 } },
  });
  assert.deepEqual(launchedIssues(decisions), [widgets + "#7"]);
});

test("priority does not bypass repository or provider holds", () => {
  for (const details of [
    { paused: "repository configuration is unreadable" },
    { factoryHold: [42] },
  ]) {
    assert.deepEqual(
      launchedIssues(
        decide({
          issues: [issue(4, [labels.ready, "urgent"])],
          details: { configuration: priorityConfiguration, ...details },
        }),
      ),
      [],
    );
  }
  assert.deepEqual(
    launchedIssues(
      decide({
        issues: [issue(4, [labels.ready, "urgent"])],
        details: { configuration: priorityConfiguration },
        usage: { "provider-a": { used: 80, at: now } },
      }),
    ),
    [],
  );
});

test("priority is configured per repository and preserves age, repository and number ties", () => {
  const base: Repository = {
    name: widgets,
    configuration: priorityConfiguration,
    authorization: { authorizedRoles: ["admin"], neverAuthorize: [] },
    paused: null,
    issues: [],
    claims: [],
  };
  const sameAge = { createdAt: "2026-10-01T00:00:00Z" };
  assert.deepEqual(
    launchedIssues(
      decide({
        repositories: [
          {
            ...base,
            issues: [
              issue(2, [labels.ready, "urgent"], sameAge),
              issue(1, [labels.ready, "urgent"], sameAge),
              issue(3, [labels.ready, "urgent"], {
                createdAt: "2026-09-30T00:00:00Z",
              }),
              issue(4),
            ],
          },
          {
            ...base,
            name: "acme/gadgets",
            configuration: {
              ...configuration(),
              labels: { ...labels, priorityHigh: "important" },
            },
            issues: [
              issue(5, [labels.ready, "important"], sameAge),
              issue(6, [labels.ready, "urgent"], sameAge),
            ],
          },
        ],
        settings: { caps: { "provider-a": 6 } },
      }),
    ),
    [
      "acme/widgets#3",
      "acme/gadgets#5",
      "acme/widgets#1",
      "acme/widgets#2",
      "acme/gadgets#6",
      "acme/widgets#4",
    ],
  );
});

const triaging = issue(1, [labels.triage]);
const reviewing = (number: number, priority?: string) => ({
  issue: issue(number, [...claimed, ...(priority ? [priority] : [])]),
  run: ended({ issue: number }, true),
});
const ordered = (input: Parameters<typeof decide>[0], cap: number) =>
  launchedIssues(
    decide({
      details: { configuration: priorityConfiguration },
      settings: { caps: { "provider-a": cap, "provider-b": cap } },
      ...input,
    }),
  );

for (const createdAt of ["2026-10-01T00:00:00Z", "2026-10-06T00:00:00Z"])
  test(`high-priority starting work takes the last slot ahead of a normal review created ${createdAt}`, () => {
    const review = reviewing(6);
    const decisions = decide({
      issues: [
        triaging,
        issue(2, [labels.ready, "urgent"]),
        { ...review.issue, createdAt },
      ],
      runs: [review.run, run({ issue: 9 })],
      details: { configuration: priorityConfiguration },
      settings: { caps: { "provider-a": 2, "provider-b": 2 } },
    });
    assert.deepEqual(launchedIssues(decisions), [widgets + "#2"]);
    assert.deepEqual(
      decisions
        .filter((decision) => decision.kind === "skip")
        .filter((decision) => decision.issue === 6)
        .map(({ reason }) => reason),
      ["review waits: provider-a already runs its cap of 2 agents"],
    );
  });

// At equal priority, only its finishing group puts issue 6 ahead of older work.
test("finishing work takes a provider's last slot ahead of older starting work at the same priority", () => {
  const review = reviewing(6);
  assert.deepEqual(
    ordered(
      {
        issues: [triaging, issue(2), review.issue],
        runs: [review.run, run({ issue: 9 })],
      },
      2,
    ),
    [widgets + "#6"],
  );
});

test("normal triage goes ahead of a low-priority review", () => {
  const review = reviewing(6, "later");
  assert.deepEqual(
    ordered({ issues: [triaging, review.issue], runs: [review.run] }, 1),
    [widgets + "#1"],
  );
});

test("priority still orders work within the finishing group", () => {
  const normal = reviewing(5);
  const urgent = reviewing(6, "urgent");
  const input = {
    issues: [triaging, normal.issue, urgent.issue],
    runs: [normal.run, urgent.run],
  };
  assert.deepEqual(ordered(input, 1), [widgets + "#6"]);
  assert.equal(
    skipOf(
      decide({
        details: { configuration: priorityConfiguration },
        settings: { caps: { "provider-a": 1, "provider-b": 1 } },
        ...input,
      }),
    )?.reason,
    "review waits: provider-a already runs its cap of 1 agent",
  );
  assert.deepEqual(ordered(input, 3), [
    widgets + "#6",
    widgets + "#5",
    widgets + "#1",
  ]);
});

test("a hand-back still waits on its repository's implement limit, leaving the slot to starting work", () => {
  const decisions = decide({
    issues: [triaging, issue(6, [...claimed, "urgent"])],
    runs: [
      ended({ issue: 6, continuation: { runKind: "review" } }, true),
      run({ issue: 9, provider: "provider-b" }),
    ],
    details: { configuration: priorityConfiguration },
    settings: {
      caps: { "provider-a": 1, "provider-b": 1 },
      implement: { perRepository: 1 },
    },
  });
  assert.deepEqual(launchedIssues(decisions), [widgets + "#1"]);
  assert.equal(
    skipOf(decisions)?.reason,
    "hand-back waits: the repository already runs its implement cap of 1",
  );
});

// Issue 6's continuation launches ahead of older triage only when finishing.
function placed(
  name: string,
  input: { issues: Issue[]; runs?: Run[]; claims?: Claim[] },
  finishing: boolean,
) {
  const issues = input.issues.map(({ number }) => `${widgets}#${number}`);
  assert.deepEqual(
    ordered(
      { ...input, issues: [triaging, ...input.issues] },
      input.issues.length + 1,
    ),
    finishing
      ? [...issues, widgets + "#1"]
      : [widgets + "#1", ...issues].sort(),
    name,
  );
}

test("a resume takes the group of the run it relaunches, and a retry finishes only a hand-back's PR", () => {
  const interrupted = { interrupted: true } as const;
  const paused = {
    paused: { cause: "usage limit", reset: null, at: now, until: now },
  } as const;
  const failed = { timedOut: false, pullRequest: "none" } as const;
  const cases: [string, Partial<Continuation>, Run["ended"], boolean][] = [
    [
      "interrupted review",
      { runKind: "review", target: pr },
      interrupted,
      true,
    ],
    ["paused review", { runKind: "review", target: pr }, paused, true],
    ["interrupted merge relaunch", { mergeRelaunch: pr }, interrupted, true],
    ["paused hand-back", { target: pr, handBacks: 1 }, paused, true],
    ["interrupted triage", { runKind: "triage" }, interrupted, false],
    ["paused fresh implement", {}, paused, false],
    ["hand-back retry", { target: pr, handBacks: 1 }, failed, true],
    ["retry without a PR", {}, failed, false],
  ];
  for (const [name, continuation, ending, finishing] of cases)
    placed(
      name,
      {
        issues: [
          issue(
            6,
            "paused" in ending! ? [labels.ready, labels.paused] : claimed,
          ),
        ],
        runs: [run({ issue: 6, continuation, ended: ending })],
      },
      finishing,
    );
});

test("the triage label still stops other run kinds, and genuine stops release triage", () => {
  const interrupted = { interrupted: true } as const;
  const triaging = [labels.triage, labels.running];
  const configurationWithWontfix = {
    ...configuration(),
    labels: { ...labels, wontfix: "declined" },
  };
  const triage = run({
    continuation: { runKind: "triage" },
    ended: interrupted,
  });
  for (const [issues, runs] of [
    [[issue(4, triaging)], [run({ ended: interrupted })]],
    [
      [issue(4, triaging)],
      [
        run({
          continuation: { runKind: "review", target: pr },
          ended: interrupted,
        }),
      ],
    ],
    ...[
      labels.owner,
      labels.reporter,
      labels.grill,
      labels.carried,
      "declined",
    ].map((stop): [Issue[], Run[]] => [
      [issue(4, [...triaging, stop])],
      [triage],
    ]),
    // Closed issues are absent from the open snapshot.
    [[], [triage]],
  ] satisfies [Issue[], Run[]][]) {
    const decisions = decide({
      issues,
      runs,
      details: { configuration: configurationWithWontfix },
    });
    assert.equal(launchOf(decisions), undefined, JSON.stringify(issues));
    assert.ok(
      decisions.some(({ kind }) => kind === "release"),
      JSON.stringify(issues),
    );
  }
});

test("an interrupted triage waits for provider capacity and the repository's factory hold", () => {
  const input = {
    issues: [issue(4, [labels.triage, labels.running], { triage: null })],
    runs: [
      run({
        continuation: { runKind: "triage" },
        ended: { interrupted: true },
      }),
    ],
  };
  for (const [options, reason] of [
    [{ settings: { caps: { "provider-a": 0 } } }, /already runs its cap/],
    [{ details: { factoryHold: [42] } }, /factory hold \(#42/],
  ] satisfies [Parameters<typeof decide>[0], RegExp][]) {
    const decisions = decide({ ...input, ...options });
    assert.equal(launchOf(decisions), undefined);
    assert.ok(!decisions.some(({ kind }) => kind === "release"));
    assert.match(skipOf(decisions)!.reason, reason);
  }
  assert.partialDeepStrictEqual(launchOf(decide(input)), {
    selection: "recorded",
    continuation: { attempt: 1, runKind: "triage", relaunch: true },
  });
});

test("answered stops on open PRs finish work, while external review and unobserved PRs start it", () => {
  const open = {
    number: 42,
    headBranch: "factory/issue-6",
    state: "open" as const,
    createdAt: pr.createdAt,
  };
  placed(
    "review resumed after an answered review stop",
    {
      issues: [issue(6)],
      claims: [
        {
          issue: 6,
          pullRequest: "open",
          inputResume: {
            pullRequests: [open],
            review: { target: pr, handBacks: 0, gated: false },
          },
        },
      ],
    },
    true,
  );
  placed(
    "fresh attempt on an answered implement stop's open PR",
    {
      issues: [issue(6)],
      claims: [
        {
          issue: 6,
          pullRequest: "open",
          inputResume: { pullRequests: [open] },
        },
      ],
    },
    true,
  );
  placed(
    "fresh attempt on an answered implement stop whose PR closed",
    {
      issues: [issue(6)],
      claims: [
        {
          issue: 6,
          pullRequest: "closed",
          inputResume: { pullRequests: [{ ...open, state: "closed" }] },
        },
      ],
    },
    false,
  );
  for (const draft of [true, false])
    placed(
      `external review of a ${draft ? "draft" : "ready"} PR the factory did not open`,
      {
        issues: [
          issue(7, [], {
            author: owner,
            pullRequest: { target: { ...pr, number: 7 }, draft },
          }),
        ],
      },
      false,
    );
  // The host forgets a failed run, so only a run it still holds can show the PR.
  placed(
    "failed label removed, the open PR observed",
    {
      issues: [issue(6, claimed)],
      runs: [ended({ issue: 6 })],
    },
    true,
  );
  placed("failed label removed, no PR observed", { issues: [issue(6)] }, false);
});

test("a person's triage label starts a claimed triage run on the host's triage default", () => {
  assert.partialDeepStrictEqual(
    decide({
      issues: [issue(4, [labels.triage])],
      settings: { triageModel: "provider-a/model-triage" },
    }),
    [
      { kind: "claim", ...at },
      {
        kind: "launch",
        ...at,
        continuation: {
          runKind: "triage",
          attempt: 1,
          trigger: {
            id: "label:2026-10-04T00:00:00Z",
            at: "2026-10-04T00:00:00Z",
          },
        },
        provider: "provider-a",
        model: "model-triage",
        effort: "medium",
        selection: "host-default",
      },
    ],
  );
  // Without a triage default, triage takes the host's default model.
  assert.equal(
    launchOf(decide({ issues: [issue(4, [labels.triage])] }))?.model,
    "model-impl",
  );
});

test("an issue filed for triage with the configured skip label stays outside the factory", () => {
  const skip = "manual-delivery";
  const details = {
    configuration: { ...configuration(), labels: { ...labels, skip } },
  };
  const filed = issue(4, [labels.triage, skip]);
  assert.deepEqual(decide({ issues: [filed], details }), [
    {
      kind: "skip",
      ...at,
      reason:
        "triage waits: labelled `manual-delivery`; delivered outside the factory",
    },
  ]);
  filed.labels = [labels.triage];
  assert.equal(
    launchOf(decide({ issues: [filed], details }))?.continuation.runKind,
    "triage",
  );
});

test("the configured skip label on a pull request excludes independent review", () => {
  const skip = "manual-delivery";
  const details = {
    configuration: { ...configuration(), labels: { ...labels, skip } },
  };
  for (const draft of [true, false]) {
    const target = issue(pr.number, [skip], {
      author: owner,
      pullRequest: { target: pr, draft },
    });
    const input = { issues: [target], details };
    assert.deepEqual(decide(input), [
      {
        kind: "skip",
        repository: widgets,
        issue: pr.number,
        reason:
          "review waits: labelled manual-delivery; delivered outside the factory",
      },
    ]);
    target.labels = [];
    assert.partialDeepStrictEqual(launchOf(decide(input)), {
      continuation: { runKind: "review", target: pr },
    });
  }
});

const ownedPullRequestContinuations = [
  {
    name: "review handoff",
    previous: ended({}, true),
    continuation: { runKind: "review", target: pr },
    excluded: "skip",
  },
  {
    name: "interrupted review",
    previous: run({
      continuation: { runKind: "review", target: pr },
      ended: { interrupted: true },
    }),
    continuation: { runKind: "review", target: pr, relaunch: true },
    excluded: "skip",
  },
  {
    name: "review hand-back",
    previous: ended({ continuation: { runKind: "review", target: pr } }, true),
    continuation: { target: pr, handBacks: 1 },
    excluded: "skip",
  },
  {
    name: "review hand-back retry",
    previous: run({
      continuation: { target: pr, handBacks: 1 },
      ended: { timedOut: false, pullRequest: "none" },
    }),
    continuation: { target: pr, attempt: 2 },
    excluded: "skip",
  },
] as const;

for (const {
  name,
  previous,
  continuation,
  excluded,
} of ownedPullRequestContinuations) {
  test(`the configured skip label on an owned pull request excludes its ${name}`, () => {
    const skip = "manual-delivery";
    const target = issue(pr.number, [skip], {
      author: owner,
      pullRequest: { target: pr, draft: true },
    });
    const input = {
      issues: [issue(4, claimed), target],
      runs: [previous],
      details: {
        configuration: { ...configuration(), labels: { ...labels, skip } },
        ownedPullRequests: [pr.number],
        skippedPullRequests: [{ number: pr.number }],
      },
    };
    const decisions = decide(input);
    assert.equal(launchOf(decisions), undefined);
    assert.ok(
      decisions.some(({ issue, kind }) => issue === 4 && kind === excluded),
    );

    target.labels = [];
    input.details.skippedPullRequests = [];
    assert.partialDeepStrictEqual(launchOf(decide(input)), {
      ...at,
      continuation,
    });
  });
}

test("a triage label from a bot, or an untraceable one, never starts triage", () => {
  for (const triage of [
    { at: now, actor: { kind: "bot", login: "github-actions[bot]" } as Actor },
    null,
  ]) {
    const decisions = decide({
      issues: [issue(4, [labels.triage], { triage })],
    });
    assert.equal(launchOf(decisions), undefined);
    assert.match(
      skipOf(decisions)!.reason,
      /^triage waits: is refused|^triage waits: no event applying state:triage/,
    );
  }
});

test("without triage, a triage-labelled issue waits for a person's readiness", () => {
  assert.deepEqual(
    decide({ issues: [issue(4, [labels.triage])], kinds: { triage: false } }),
    [],
  );
});

test("a triage run releases its claim once its issue leaves triage, and fails if it never does", () => {
  const triage = run({
    continuation: { runKind: "triage" },
    ended: { timedOut: false, pullRequest: "none" },
  });
  assert.deepEqual(
    decide({
      issues: [issue(4, [labels.ready, labels.running])],
      runs: [triage],
    })[0],
    { kind: "release", ...at },
  );
  assert.deepEqual(
    decide({
      issues: [issue(4, [labels.grill, labels.running])],
      runs: [triage],
    }),
    [{ kind: "release", ...at }],
  );
  assert.deepEqual(
    decide({
      issues: [issue(4, [labels.triage, labels.running])],
      runs: [triage],
    })[0],
    {
      kind: "fail",
      ...at,
      failure:
        "the triage run ended with the issue still labelled state:triage",
      log: triage.log,
    },
  );
});

test("accepted readiness starts implement", () => {
  const launch = launchOf(decide());
  assert.equal(launch?.continuation.runKind, undefined);
  assert.equal(launch?.continuation.attempt, 1);
  assert.equal(launch?.selection, "host-default");
});

test("an implement run ending with a draft PR starts review on that PR, quietly keeping the claim", () => {
  assert.partialDeepStrictEqual(
    decide({
      issues: [issue(4, claimed)],
      runs: [ended({}, true)],
      settings: { reviewModel: "provider-b/model-host" },
    }),
    [
      { kind: "keep", ...at, quiet: true },
      {
        kind: "launch",
        ...at,
        continuation: {
          runKind: "review",
          attempt: 1,
          target: pr,
          handBacks: 0,
          implementedBy: "provider-a",
        },
        provider: "provider-b",
        model: "model-host",
        effort: "medium",
        selection: "host-default",
      },
    ],
  );
});

test("a recorded non-holding review hands a draft back on the same PR", () => {
  const decisions = decide({
    issues: [issue(4, claimed)],
    runs: [
      ended(
        {
          continuation: { runKind: "review", handBacks: 2 },
          provider: "provider-b",
        },
        true,
      ),
    ],
  });
  assert.deepEqual(decisions[0], { kind: "keep", ...at, quiet: true });
  const launch = launchOf(decisions)!;
  assert.equal(launch.continuation.runKind, undefined);
  assert.deepEqual(launch.continuation.target, pr);
  assert.equal(launch.continuation.handBacks, 1);
  assert.equal(launch.continuation.attempt, 1);

  // The hand-back's implement run, ending on that PR, starts the next round.
  const next = launchOf(
    decide({
      issues: [issue(4, claimed)],
      runs: [ended({ continuation: { handBacks: 1, target: pr } })],
    }),
  )!;
  assert.equal(next.continuation.runKind, "review");
  assert.equal(next.continuation.handBacks, 1);
});

test("a review whose PR is ready awaits merge like a run without review", () => {
  const decisions = decide({
    issues: [issue(4, claimed)],
    runs: [
      ended({ continuation: { runKind: "review" }, provider: "provider-b" }),
    ],
  });
  assert.deepEqual(decisions[0], { kind: "keep", ...at });
  assert.equal(launchOf(decisions), undefined);
});

test("a run ending in a state stop leaves its issue there", () => {
  for (const stop of [labels.grill, labels.owner, labels.reporter]) {
    for (const runKind of [undefined, "review"] as const) {
      const decisions = decide({
        issues: [issue(4, [stop, labels.running])],
        runs: [ended({ continuation: { ...(runKind && { runKind }) } })],
      });
      assert.deepEqual(decisions, [{ kind: "release", ...at }], stop);
    }
  }
});

test("returning to the ready state resumes the same work and PR", () => {
  const inputResume = {
    pullRequests: [
      {
        number: 42,
        headBranch: "factory/issue-4",
        state: "open" as const,
        createdAt: pr.createdAt,
      },
    ],
  };
  const claim: Claim = { issue: 4, pullRequest: "open", inputResume };
  assert.deepEqual(
    decide({ issues: [issue(4, [labels.grill])], claims: [claim] }),
    [{ kind: "release", ...at }],
  );
  const decisions = decide({ issues: [issue(4)], claims: [claim] });
  assert.deepEqual(decisions[0], { kind: "claim", ...at });
  assert.deepEqual(launchOf(decisions)?.continuation.inputResume, inputResume);
  assert.equal(launchOf(decisions)?.continuation.runKind, undefined);
});

test("an answered stop returns only by a person applying its next state", () => {
  const answered = "2026-10-10T00:00:00Z";
  const stoppedAt = { lastTriageAt: "2026-10-09T00:00:00Z" };
  const work: Claim = {
    issue: 4,
    pullRequest: "open",
    inputResume: {
      pullRequests: [
        {
          number: 42,
          headBranch: "factory/issue-4",
          state: "open",
          createdAt: pr.createdAt,
        },
      ],
    },
  };
  const review: Claim = {
    ...work,
    inputResume: {
      pullRequests: [],
      review: { target: pr, handBacks: 0, gated: false },
    },
  };
  // A person's triage state after a triage run's owner or grill stop starts
  // triage through the label trigger; it waits while the stop remains.
  const triaged = issue(4, [labels.triage], {
    ...stoppedAt,
    triage: { at: answered, actor: owner },
  });
  assert.deepEqual(launchOf(decide({ issues: [triaged] }))?.continuation, {
    runKind: "triage",
    attempt: 1,
    trigger: { id: `label:${answered}`, at: answered },
  });
  for (const stop of [labels.owner, labels.grill])
    assert.equal(
      launchOf(
        decide({
          issues: [{ ...triaged, labels: [stop, labels.triage] }],
        }),
      ),
      undefined,
      stop,
    );
  // A person's readiness after an implement or review stop resumes its work.
  assert.deepEqual(
    launchOf(decide({ issues: [issue(4)], claims: [work] }))?.continuation
      .inputResume,
    work.inputResume,
  );
  assert.equal(
    launchOf(decide({ issues: [issue(4)], claims: [review] }))?.continuation
      .runKind,
    "review",
  );
  for (const claim of [work, review]) {
    // The carried state holds the request, and a closed issue ends it.
    assert.equal(
      launchOf(
        decide({ issues: [issue(4, [labels.carried])], claims: [claim] }),
      ),
      undefined,
    );
    assert.equal(launchOf(decide({ issues: [], claims: [claim] })), undefined);
    // A comment, even the issue author's, leaves an owner stop where it is.
    assert.equal(
      launchOf(
        decide({
          issues: [
            issue(4, [labels.owner], {
              author: owner,
              authorReply: answered,
              ...stoppedAt,
            }),
          ],
          claims: [claim],
        }),
      ),
      undefined,
    );
    // An answer during a repository hold waits for the hold to end.
    assert.equal(
      launchOf(
        decide({
          issues: [issue(4)],
          claims: [claim],
          details: { factoryHold: [9] },
        }),
      ),
      undefined,
    );
  }
  // After a triage stop too, a comment alone starts nothing, nor does the
  // carried state.
  for (const stop of [labels.owner, labels.grill, labels.carried, undefined])
    assert.equal(
      launchOf(
        decide({
          issues: [
            issue(4, stop ? [stop] : [], {
              author: owner,
              authorReply: answered,
              ...stoppedAt,
            }),
          ],
        }),
      ),
      undefined,
      stop,
    );
  assert.equal(
    launchOf(decide({ issues: [triaged], details: { factoryHold: [9] } })),
    undefined,
  );
  // A reporter's reply to its stop starts triage once, as before.
  const replied = issue(4, [labels.reporter], {
    author: { kind: "user", login: "reporter", role: null },
    reporter: { at: "2026-10-08T00:00:00Z", actor: owner },
    authorReply: answered,
  });
  assert.equal(
    launchOf(decide({ issues: [replied] }))?.continuation.runKind,
    "triage",
  );
  assert.equal(
    launchOf(decide({ issues: [{ ...replied, lastTriageAt: answered }] })),
    undefined,
  );
});

test("each optional-kind combination runs only its kinds", () => {
  for (const triage of [false, true])
    for (const review of [false, true]) {
      const kinds = { triage, review };
      const name = JSON.stringify(kinds);
      assert.equal(
        launchOf(decide({ issues: [issue(4, [labels.triage])], kinds }))
          ?.continuation.runKind,
        triage ? "triage" : undefined,
        name,
      );
      const implement = launchOf(decide({ kinds }));
      assert.ok(
        implement && implement.continuation.runKind === undefined,
        name,
      );
      const delivered = decide({
        issues: [issue(4, claimed)],
        runs: [ended({}, true)],
        kinds,
      });
      // Without review, implement's skill delivers: its open PR awaits merge.
      assert.deepEqual(
        delivered.map(({ kind }) => kind),
        review ? ["keep", "launch"] : ["keep", "skip"],
        name,
      );
      assert.equal(
        delivered[0].kind === "keep" && delivered[0].quiet,
        review ? true : undefined,
        name,
      );
    }
});

test("a review stopped at a gate resumes, claiming again, once the gate is cleared", () => {
  const review = {
    target: pr,
    implementedBy: "provider-a",
    handBacks: 0,
    gated: true,
  };
  const claim: Claim = {
    issue: 4,
    pullRequest: "open",
    inputResume: { pullRequests: [], review },
  };
  const waiting = [labels.owner, labels.ownerReview];
  assert.deepEqual(decide({ issues: [issue(4, waiting)], claims: [claim] }), [
    { kind: "release", ...at },
  ]);
  // A gate on the PR alone still stops it, as does an unreadable gate read.
  for (const gated of [[42], null])
    assert.equal(
      launchOf(
        decide({
          issues: [issue(4, [labels.owner])],
          claims: [claim],
          details: { gated },
        }),
      ),
      undefined,
    );
  const resumed = decide({
    issues: [issue(4, [labels.owner])],
    claims: [claim],
    details: { gated: [] },
  });
  assert.deepEqual(resumed[0], { kind: "claim", ...at });
  const launch = launchOf(resumed)!;
  assert.equal(launch.continuation.runKind, "review");
  assert.deepEqual(launch.continuation.target, pr);
  // Another stop the owner chose keeps it waiting.
  assert.equal(
    launchOf(
      decide({
        issues: [issue(4, [labels.owner, labels.grill])],
        claims: [claim],
      }),
    ),
    undefined,
  );
});

test("a review stopped with its PR ready resumes as review once its issue is ready again", () => {
  const claim: Claim = {
    issue: 4,
    pullRequest: "open",
    inputResume: {
      pullRequests: [],
      review: { target: pr, handBacks: 1, gated: false },
    },
  };
  assert.deepEqual(
    decide({ issues: [issue(4, [labels.owner])], claims: [claim] }),
    [{ kind: "release", ...at }],
  );
  const launch = launchOf(decide({ issues: [issue(4)], claims: [claim] }))!;
  assert.equal(launch.continuation.runKind, "review");
  assert.equal(launch.continuation.handBacks, 1);
});

test("run kinds pass the shared gate: invalid model labels and holds wait on every kind", () => {
  const cases: [string, Parameters<typeof decide>[0]][] = [
    ["triage", { issues: [issue(4, [labels.triage])] }],
    ["implement", {}],
    ["review", { issues: [issue(4, claimed)], runs: [ended({}, true)] }],
    [
      "hand-back",
      {
        issues: [issue(4, claimed)],
        runs: [ended({ continuation: { runKind: "review" } }, true)],
      },
    ],
  ];
  for (const [name, input] of cases) {
    const issues = input!.issues ?? [issue(4)];
    const labelled = issues.map((each) => ({
      ...each,
      labels: [
        ...each.labels,
        "model:provider-a/model-x",
        "model:provider-b/model-y",
      ],
    }));
    const held = decide({ ...input, issues: labelled });
    assert.equal(launchOf(held), undefined, name);
    assert.ok(
      held.some(
        (decision) =>
          decision.kind === "skip" &&
          decision.hold === holdKeys.model &&
          decision.reason.endsWith(
            "several model labels: model:provider-a/model-x, model:provider-b/model-y",
          ),
      ),
      name,
    );
    const paused = decide({
      ...input,
      details: { paused: "its Dockerfile is missing" },
    });
    assert.equal(launchOf(paused), undefined, name);
    assert.ok(
      paused.some(
        (decision) =>
          decision.kind === "skip" && decision.hold === holdKeys.configuration,
      ),
      name,
    );
    const factoryHeld = decide({ ...input, details: { factoryHold: [9] } });
    assert.equal(launchOf(factoryHeld), undefined, name);
  }
});

test("a review merges its own held PR: the factory hold exempts the review's target", () => {
  const decisions = decide({
    issues: [issue(4, claimed)],
    runs: [ended({}, true)],
    details: { factoryHold: [42] },
  });
  assert.equal(launchOf(decisions)?.continuation.runKind, "review");
});

test("with review on, a stale PR's merge relaunch runs review, keeping the release-hold asymmetry", () => {
  const stale = run({
    continuation: { runKind: "review" },
    ended: {
      timedOut: false,
      pullRequest: "open",
      openPullRequest: pr,
      mergeCandidate: pr,
    },
  });
  const decisions = decide({ issues: [issue(4, claimed)], runs: [stale] });
  const launch = launchOf(decisions)!;
  assert.equal(launch.continuation.runKind, "review");
  assert.deepEqual(launch.continuation.mergeRelaunch, pr);
  assert.equal(launch.selection, "recorded");
  // A fresh merge relaunch waits for a release hold...
  assert.match(
    skipOf(
      decide({
        issues: [issue(4, claimed)],
        runs: [stale],
        details: { releaseHold: [9] },
      }),
    )!.reason,
    /^relaunch waits: release hold/,
  );
  // ...while an interrupted one resumes, as before review existed.
  const interrupted = run({
    continuation: { runKind: "review", mergeRelaunch: pr },

    ended: { interrupted: true },
  });
  assert.equal(
    launchOf(
      decide({
        issues: [issue(4, claimed)],
        runs: [interrupted],
        details: { releaseHold: [9] },
      }),
    )?.continuation.runKind,
    "review",
  );
});

test("an unavailable {pullRequest} placeholder prevents launch with a configuration diagnostic", () => {
  const repository = configuration({ review: false });
  if (repository.version === 3)
    repository.runKinds.implement.arguments = "#{issue} pr={pullRequest}";
  const decisions = decideFactory(
    {
      now,
      repositories: [
        {
          name: widgets,
          configuration: repository,
          authorization: { authorizedRoles: ["admin"], neverAuthorize: [] },
          paused: null,
          issues: [issue(4)],
          claims: [],
        },
      ],
      runs: [],
      usage: {},
      holds: {},
      owners: {},
      settings: {
        defaultModel: "provider-a/model-impl",
        retryModel: "provider-b/model-retry",
        caps: { "provider-a": 1 },
        drainThreshold: null,
        pauseThreshold: null,
        timeLimitMinutes: 240,
      },
    },
    models,
  );
  assert.deepEqual(decisions, [
    {
      kind: "skip",
      ...at,
      reason:
        "runKinds.implement.arguments names {pullRequest}, and this launch has no pull request",
    },
  ]);
});

// Model resolution: the issue label selects only the initial implement
// attempt; every stage then takes its policy preference, then the host's
// default for it, always within host capabilities.
const failedFirst = run({ ended: { timedOut: false, pullRequest: "none" } });

test("an inherited triage default uses its own alternatives when the primary is at capacity", () => {
  const resolver = createRegistry(
    {
      codex: { credential: "/codex" },
      "claude-code": { credential: "/claude" },
    },
    {
      effort: "high",
      default: "gpt-primary",
      retry: "gpt-primary",
      alternatives: {
        initial: ["claude-implement"],
        triage: ["claude-triage@medium"],
      },
    },
  );
  const launch = launchOf(
    decide({
      issues: [issue(4, [labels.triage])],
      runs: [run({ issue: 5, provider: "codex" })],
      settings: {
        defaultModel: "gpt-primary",
        caps: { codex: 1, "claude-code": 1 },
      },
      resolver,
    }),
  );
  assert.deepEqual(launch?.modelDecision, {
    stage: "triage",
    primary: {
      provider: "codex",
      model: "gpt-primary",
      effort: "high",
      source: "host-default",
    },
    actual: {
      provider: "claude-code",
      model: "claude-triage",
      effort: "medium",
    },
    reason: "provider-denied",
    authorization: "host-alternatives",
    primaryDenial: {
      kind: "provider-capacity",
      reason: "codex already runs its cap of 1 agent",
    },
    declined: [],
  });
});

const alternativeSettings = {
  defaultModel: "gpt-primary",
  retryModel: "gpt-retry",
  caps: { codex: 2, "claude-code": 2 },
};

function alternativeRegistry() {
  return createRegistry(
    {
      codex: { credential: "/codex" },
      "claude-code": { credential: "/claude" },
    },
    {
      effort: "high",
      default: "gpt-primary",
      retry: "gpt-retry",
      alternatives: {
        initial: [
          "gpt-denied-first",
          "claude-initial@medium",
          "claude-denied-last",
        ],
        retry: ["claude-retry"],
        triage: [],
        review: ["gpt-review-same", "claude-review"],
      },
      metadata: {
        "claude-initial": { narrowerThan: ["claude-code/claude-broader"] },
      },
    },
  );
}

test("each provider denial opens the stage chain and a selected alternative skips pace", () => {
  const resolver = alternativeRegistry();
  const base = { resolver, settings: alternativeSettings };
  for (const [kind, denial] of [
    [
      "provider-capacity",
      {
        settings: {
          ...alternativeSettings,
          caps: { codex: 0, "claude-code": 2 },
        },
      },
    ],
    [
      "usage-threshold",
      { usage: { codex: weekly(80), "claude-code": weekly(15) } },
    ],
    [
      "owner-hold",
      { owners: { codex: { hold: { since: now, used: 85 }, reserve: null } } },
    ],
    [
      "usage-hold",
      {
        holds: {
          codex: {
            used: 85,
            at: now,
            since: now,
            until: "2026-10-09T13:00:00Z",
          },
        },
      },
    ],
  ] satisfies [string, Parameters<typeof decide>[0]][]) {
    const launch = launchOf(decide({ ...base, ...denial }));
    assert.equal(launch?.model, "claude-initial", kind);
    assert.equal(launch?.effort, "medium", kind);
    assert.equal(launch?.standIn, undefined, kind);
    assert.equal(launch?.modelDecision?.primaryDenial?.kind, kind);
    assert.deepEqual(
      launch?.modelDecision?.declined.map(({ model, denial }) => [
        model.model,
        denial.kind,
      ]),
      [["gpt-denied-first", kind]],
    );
  }
  const exhausted = skipOf(
    decide({
      ...base,
      settings: {
        ...alternativeSettings,
        caps: { codex: 0, "claude-code": 0 },
      },
    }),
  )?.modelDecision;
  assert.equal(exhausted?.actual, null);
  assert.deepEqual(
    exhausted?.declined.map(({ model }) => model.model),
    ["gpt-denied-first", "claude-initial", "claude-denied-last"],
  );

  for (const codex of [
    null,
    fresh({ ...weekly(95), at: "2026-10-09T10:00:00Z" }, new Date(now)),
  ])
    assert.equal(
      launchOf(decide({ ...base, usage: { codex } }))?.model,
      "gpt-primary",
    );
});

test("retry, pins, and empty chains keep their stage authority", () => {
  const base = {
    resolver: alternativeRegistry(),
    settings: alternativeSettings,
    usage: { codex: weekly(90) },
  };
  const retry = {
    ...base,
    issues: [issue(4, [...claimed, "model:gpt-label"])],
    runs: [failedFirst],
  };
  assert.equal(launchOf(decide(retry))?.model, "claude-retry");
  const pinned = skipOf(
    decide({
      ...retry,
      policy: {
        version: 1,
        fallback: "host-default",
        runKinds: { implement: { retry: { source: "issue-label" } } },
      },
    }),
  )?.modelDecision;
  assert.equal(pinned?.primary.source, "issue-label");
  assert.equal(pinned?.actual, null);
  assert.deepEqual(pinned?.declined, []);
  assert.equal(
    launchOf(
      decide({
        ...retry,
        policy: {
          version: 1,
          fallback: "host-default",
          runKinds: {
            implement: { retry: { provider: "codex", model: "gpt-preferred" } },
          },
        },
      }),
    )?.model,
    "claude-retry",
  );
  assert.deepEqual(
    skipOf(decide({ ...base, issues: [issue(4, [labels.triage])] }))
      ?.modelDecision?.declined,
    [],
  );
  assert.equal(
    launchOf(decide({ ...base, issues: [issue(4, [labels.triage])] })),
    undefined,
  );

  const wait: ModelPolicy = { version: 1, fallback: "wait", runKinds: {} };
  assert.deepEqual(
    skipOf(decide({ ...base, policy: wait }))?.modelDecision?.declined,
    [],
  );
  assert.equal(launchOf(decide({ ...base, policy: wait })), undefined);
});

test("review prefers authorized diversity while healthy and respects the actual implementing attempt", () => {
  const base = {
    resolver: alternativeRegistry(),
    settings: alternativeSettings,
    issues: [issue(4, claimed)],
    runs: [
      ended(
        { provider: "codex", continuation: { attempt: 2, handBacks: 1 } },
        true,
      ),
    ],
  };
  const requested = { ...base, kinds: { differentProvider: true } };
  const picked = launchOf(decide(requested));
  assert.equal(picked?.model, "claude-review");
  assert.equal(picked?.selection, "diversity");
  assert.deepEqual(picked?.modelDecision?.diversity, {
    implementedBy: "codex",
    outcome: "satisfied",
  });
  assert.equal(launchOf(decide(base))?.model, "gpt-primary");
  assert.equal(launchOf(decide(base))?.modelDecision?.diversity, undefined);
  const drained = decide({
    ...requested,
    usage: { "claude-code": weekly(80) },
  });
  assert.equal(launchOf(drained), undefined);
  assert.match(skipOf(drained)?.reason ?? "", /implementing provider codex/);
  assert.deepEqual(skipOf(drained)?.modelDecision?.diversity, {
    implementedBy: "codex",
    outcome: "waiting",
  });
  assert.deepEqual(
    skipOf(drained)?.modelDecision?.declined.map(({ model, denial }) => [
      model.model,
      denial.kind,
    ]),
    [
      ["gpt-review-same", "review-diversity"],
      ["claude-review", "usage-threshold"],
    ],
  );

  const pinnedPolicy: ModelPolicy = {
    version: 1,
    fallback: "host-default",
    runKinds: { review: { source: "issue-label" } },
  };
  const pinned = launchOf(
    decide({
      ...requested,
      policy: pinnedPolicy,
      issues: [issue(4, [...claimed, "model:claude-pin"])],
    }),
  );
  assert.equal(pinned?.model, "claude-pin");
  assert.equal(pinned?.modelDecision?.diversity?.outcome, "satisfied");

  const retryProvider = decide({
    ...requested,
    runs: [
      ended({ provider: "claude-code", continuation: { attempt: 2 } }, true),
    ],
    usage: { codex: weekly(85) },
  });
  assert.equal(launchOf(retryProvider), undefined);
  assert.deepEqual(
    skipOf(retryProvider)?.modelDecision?.declined.map(({ model, denial }) => [
      model.model,
      denial.kind,
    ]),
    [
      ["gpt-review-same", "usage-threshold"],
      ["claude-review", "review-diversity"],
    ],
  );
});

test("review records its denials and waits when the only independent provider is at its cap", () => {
  const implementation = ended(
    { provider: "codex", model: "gpt-primary" },
    true,
  );
  const otherRun = run({
    issue: 5,
    provider: "claude-code",
    model: "claude-review",
  });
  const input = {
    resolver: alternativeRegistry(),
    settings: { ...alternativeSettings, caps: { codex: 2, "claude-code": 1 } },
    issues: [issue(4, claimed), issue(5, claimed)],
    kinds: { differentProvider: true },
  };

  const decisions = decide({ ...input, runs: [implementation, otherRun] });
  assert.equal(launchOf(decisions), undefined);
  const wait = skipOf(decisions.filter(({ issue }) => issue === 4));
  assert.partialDeepStrictEqual(wait?.modelDecision, {
    stage: "review",
    actual: null,
    primaryDenial: { kind: "review-diversity" },
    diversity: { implementedBy: "codex", outcome: "waiting" },
  });
  assert.deepEqual(
    wait?.modelDecision?.declined.map(({ model, denial }) => [
      model.model,
      denial.kind,
    ]),
    [
      ["gpt-review-same", "review-diversity"],
      ["claude-review", "provider-capacity"],
    ],
  );

  const launch = launchOf(decide({ ...input, runs: [implementation] }));
  assert.partialDeepStrictEqual(launch, {
    ...at,
    provider: "claude-code",
    model: "claude-review",
    continuation: { runKind: "review", target: pr },
  });
});

test("shared implement limits keep diagnostic precedence and prevent alternative selection", () => {
  const base = {
    resolver: alternativeRegistry(),
    settings: alternativeSettings,
  };
  for (const implement of [{ total: 0 }, { perRepository: 0 }]) {
    const input = { ...base, settings: { ...alternativeSettings, implement } };
    for (const codex of [weekly(10), weekly(90)]) {
      const decisions = decide({ ...input, usage: { codex } });
      assert.equal(launchOf(decisions), undefined);
      const skip = skipOf(decisions);
      assert.equal(skip?.modelDecision?.reason, "shared-capacity");
      assert.deepEqual(skip?.modelDecision?.declined, []);
      assert.match(
        skip?.reason ?? "",
        codex.used === 90 ? /codex usage/ : /implement cap/,
      );
    }
  }
  const held = decide({
    ...base,
    details: { factoryHold: [42] },
    usage: { codex: weekly(90) },
  });
  assert.equal(launchOf(held), undefined);
  assert.equal(skipOf(held)?.hold, holdKeys.factory);
});

test("a single-provider host can review until its repository requests diversity", () => {
  for (const [provider, slug] of [
    ["claude-code", "claude-one"],
    ["codex", "gpt-one"],
  ]) {
    const resolver = createRegistry(
      { [provider]: { credential: "/unused" } },
      {
        effort: "high",
        default: slug,
        retry: slug,
        alternatives: { review: [] },
      },
    );
    const settings = {
      defaultModel: slug,
      retryModel: slug,
      caps: { [provider]: 2 },
    };
    assert.deepEqual(stages(undefined, [], settings, resolver), {
      triage: `${provider}/${slug}@high host-default`,
      initial: `${provider}/${slug}@high host-default`,
      retry: `${provider}/${slug}@high host-default`,
      review: `${provider}/${slug}@high host-default`,
    });
    const decisions = decide({
      resolver,
      settings,
      kinds: { differentProvider: true },
      issues: [issue(4, claimed)],
      runs: [ended({ provider }, true)],
    });
    assert.equal(launchOf(decisions), undefined);
    const wait = skipOf(decisions);
    assert.equal(wait?.hold, holdKeys.configuration);
    assert.match(
      wait?.reason ?? "",
      /The review stage has a configuration problem/,
    );
    assert.deepEqual(wait?.modelDecision?.diversity, {
      implementedBy: provider,
      outcome: "waiting",
    });
  }
});

function stages(
  policy?: ModelPolicy,
  issueLabels: string[] = [],
  settings: Partial<Settings> = {},
  resolver: Models = models,
) {
  const model = (decisions: Decision[]) => {
    const launch = launchOf(decisions);
    return launch
      ? `${launch.provider}/${launch.model}@${launch.effort} ${launch.selection}`
      : skipOf(decisions)?.reason;
  };
  return {
    triage: model(
      decide({
        issues: [issue(4, [labels.triage, ...issueLabels])],
        policy,
        settings,
        resolver,
      }),
    ),
    initial: model(
      decide({
        issues: [issue(4, [labels.ready, ...issueLabels])],
        policy,
        settings,
        resolver,
      }),
    ),
    retry: model(
      decide({
        issues: [issue(4, [...claimed, ...issueLabels])],
        runs: [failedFirst],
        policy,
        settings,
        resolver,
      }),
    ),
    review: model(
      decide({
        issues: [issue(4, [...claimed, ...issueLabels])],
        runs: [ended({}, true)],
        policy,
        settings,
        resolver,
      }),
    ),
  };
}

test("all run kinds resolve omitted and explicit effort through the host registry", () => {
  const resolver = createRegistry(
    {
      "claude-code": { credential: "/unused" },
      codex: { credential: "/unused" },
    },
    {
      effort: "medium",
      metadata: { "gpt-work": { effort: "low" } },
    },
  );
  const settings = {
    defaultModel: "claude-work",
    retryModel: "gpt-work",
    caps: { "claude-code": 2, codex: 2 },
  };
  assert.deepEqual(stages(undefined, [], settings, resolver), {
    triage: "claude-code/claude-work@medium host-default",
    initial: "claude-code/claude-work@medium host-default",
    retry: "codex/gpt-work@low host-default",
    review: "claude-code/claude-work@medium host-default",
  });
  assert.deepEqual(
    stages(
      undefined,
      [],
      { ...settings, defaultModel: "gpt-work@xhigh" },
      resolver,
    ),
    {
      triage: "codex/gpt-work@xhigh host-default",
      initial: "codex/gpt-work@xhigh host-default",
      retry: "codex/gpt-work@low host-default",
      review: "codex/gpt-work@xhigh host-default",
    },
  );
  assert.deepEqual(
    stages(
      {
        version: 1,
        fallback: "wait",
        runKinds: {
          triage: { provider: "codex", model: "gpt-work" },
          implement: {
            retry: { provider: "claude-code", model: "claude-other" },
          },
          review: { provider: "codex", model: "gpt-work", effort: "high" },
        },
      },
      ["model:gpt-work@xhigh"],
      settings,
      resolver,
    ),
    {
      triage: "codex/gpt-work@low policy",
      initial: "codex/gpt-work@xhigh issue-label",
      retry: "claude-code/claude-other@medium policy",
      review: "codex/gpt-work@high policy",
    },
  );
  assert.equal(
    stages(undefined, ["model:gpt-work"], settings, resolver).initial,
    "codex/gpt-work@low issue-label",
  );
});

test("fallback and diversity alternatives retain their own host effort resolution", () => {
  const resolver = createRegistry(
    {
      "claude-code": { credential: "/unused" },
      codex: { credential: "/unused" },
    },
    { effort: "medium", metadata: { "gpt-work": { effort: "low" } } },
  );
  const settings = {
    defaultModel: "gpt-work",
    retryModel: "gpt-work",
    reviewModel: "gpt-work",
    caps: { "claude-code": 1, codex: 1 },
  };
  const busy = run({ issue: 8, provider: "claude-code", model: "claude-work" });
  const fallback = launchOf(
    decide({
      issues: [issue(4), issue(8, claimed)],
      runs: [busy],
      settings,
      resolver,
      policy: {
        version: 1,
        fallback: "host-default",
        runKinds: {
          implement: {
            initial: {
              provider: "claude-code",
              model: "claude-work",
              effort: "high",
            },
          },
        },
      },
    }),
  );
  assert.ok(fallback);
  assert.equal(
    `${fallback.provider}/${fallback.model}@${fallback.effort} ${fallback.selection}`,
    "codex/gpt-work@low fallback",
  );
  const diverse = launchOf(
    decide({
      issues: [issue(4, claimed)],
      runs: [ended({ provider: "claude-code", model: "claude-work" }, true)],
      settings,
      resolver,
      kinds: { differentProvider: true },
      policy: {
        version: 1,
        fallback: "host-default",
        runKinds: { review: { provider: "claude-code", model: "claude-work" } },
      },
    }),
  );
  assert.ok(diverse);
  assert.equal(
    `${diverse.provider}/${diverse.model}@${diverse.effort} ${diverse.selection}`,
    "codex/gpt-work@low diversity",
  );
});

test("without a policy every stage takes the host's default, and the label only the initial attempt", () => {
  assert.deepEqual(stages(), {
    triage: "provider-a/model-impl@medium host-default",
    initial: "provider-a/model-impl@medium host-default",
    retry: "provider-b/model-retry@medium host-default",
    review: "provider-a/model-impl@medium host-default",
  });
  assert.deepEqual(
    stages(undefined, ["model:provider-b/model-label@high"], {
      triageModel: "provider-a/model-triage",
      reviewModel: "provider-b/model-host",
    }),
    {
      triage: "provider-a/model-triage@medium host-default",
      initial: "provider-b/model-label@high issue-label",
      retry: "provider-b/model-retry@medium host-default",
      review: "provider-b/model-host@medium host-default",
    },
  );
});

test("a partial policy sets its stages, with explicit effort, and leaves the rest to host defaults", () => {
  const policy: ModelPolicy = {
    version: 1,
    fallback: "wait",
    runKinds: {
      review: { provider: "provider-a", model: "model-review", effort: "high" },
      implement: { initial: { provider: "provider-a", model: "model-host" } },
    },
  };
  assert.deepEqual(stages(policy), {
    triage: "provider-a/model-impl@medium host-default",
    initial: "provider-a/model-host@medium policy",
    retry: "provider-b/model-retry@medium host-default",
    review: "provider-a/model-review@high policy",
  });
  // The issue label still precedes the initial-implement preference.
  assert.equal(
    stages(policy, ["model:provider-b/model-label"]).initial,
    "provider-b/model-label@medium issue-label",
  );
});

test("a stage may reuse the issue's label, which it then needs", () => {
  const policy: ModelPolicy = {
    version: 1,
    fallback: "wait",
    runKinds: {
      triage: { source: "issue-label" },
      implement: { retry: { source: "issue-label" } },
      review: { source: "issue-label" },
    },
  };
  assert.deepEqual(stages(policy, ["model:provider-b/model-label"]), {
    triage: "provider-b/model-label@medium issue-label",
    initial: "provider-b/model-label@medium issue-label",
    retry: "provider-b/model-label@medium issue-label",
    review: "provider-b/model-label@medium issue-label",
  });
  const held = decide({
    issues: [issue(4, claimed)],
    runs: [failedFirst],
    policy,
  });
  assert.deepEqual(skipOf(held), {
    kind: "skip",
    ...at,
    reason:
      "retry waits: the model policy's runKinds.implement.retry selects the issue's model label, and the issue has none",
    hold: holdKeys.model,
  });
});

test("a policy preference outside the host's capabilities holds rather than launching", () => {
  const decisions = decide({
    policy: {
      version: 1,
      fallback: "host-default",
      runKinds: {
        implement: { initial: { provider: "provider-c", model: "x" } },
      },
    },
  });
  assert.equal(launchOf(decisions), undefined);
  assert.deepEqual(skipOf(decisions), {
    kind: "skip",
    ...at,
    reason:
      "the model policy's runKinds.implement.initial is outside this host's capabilities: model provider-c/x is outside this host's capabilities",
    hold: holdKeys.model,
  });
});

// The policy's preference on a provider at its cap: `provider-a` runs two.
const busy = [
  run({ issue: 8, provider: "provider-a" }),
  run({ issue: 9, provider: "provider-a" }),
];

test("an unavailable preference waits, or takes an available host default under host-default", () => {
  const preference = {
    provider: "provider-a",
    model: "model-review",
  };
  const policy = (fallback: ModelPolicy["fallback"]): ModelPolicy => ({
    version: 1,
    fallback,
    runKinds: { implement: { initial: preference } },
  });
  const issues = [issue(4), issue(8, claimed), issue(9, claimed)];
  assert.equal(
    skipOf(
      decide({ issues, runs: busy, policy: policy("wait") }).filter(
        (d) => d.issue === 4,
      ),
    )?.reason,
    "provider-a already runs its cap of 2 agents",
  );
  const fallback = launchOf(
    decide({
      issues,
      runs: busy,
      policy: policy("host-default"),
      settings: { defaultModel: "provider-b/model-host" },
    }),
  )!;
  assert.equal(
    `${fallback.provider}/${fallback.model}`,
    "provider-b/model-host",
  );
  assert.equal(fallback.selection, "fallback");
  assert.equal(
    fallback.modelDecision?.authorization,
    "repository-host-default",
  );
  assert.equal(
    fallback.modelDecision?.primaryDenial?.kind,
    "provider-capacity",
  );
  // An unavailable host default waits too, without any other substitution.
  assert.equal(
    launchOf(decide({ issues, runs: busy, policy: policy("host-default") })),
    undefined,
  );
  // Restored availability launches the preference itself.
  const restored = launchOf(decide({ policy: policy("wait") }))!;
  assert.equal(
    `${restored.model} ${restored.selection}`,
    "model-review policy",
  );
});

test("forbidden labels still hold even when the repository permits fallback", () => {
  for (const label of [
    "model:provider-c/model-x",
    "model:provider-a/nothing",
  ]) {
    const held = decide({
      issues: [issue(4, [labels.ready, label])],
      policy: { version: 1, fallback: "host-default", runKinds: {} },
    });
    assert.equal(launchOf(held), undefined);
    assert.equal(skipOf(held)?.hold, holdKeys.model);
  }
});

test("a retry on a provider other than its first attempt's records its stage's choice", () => {
  const launch = launchOf(
    decide({
      issues: [issue(4, claimed)],
      runs: [failedFirst],
      policy: {
        version: 1,
        fallback: "wait",
        runKinds: {
          implement: { retry: { provider: "provider-b", model: "model-host" } },
        },
      },
    }),
  )!;
  assert.equal(launch.continuation.attempt, 2);
  assert.equal(
    `${launch.provider}/${launch.model} ${launch.selection}`,
    "provider-b/model-host policy",
  );
});

// Provider diversity: implement's PR-producing attempt ran on provider-a.
function review({
  policy,
  reviewModel,
  differentProvider = true,
  implementedBy = "provider-a",
  runs = [],
}: {
  policy?: ModelPolicy;
  reviewModel?: string;
  differentProvider?: boolean;
  implementedBy?: string;
  runs?: Run[];
}) {
  const decisions = decide({
    issues: [
      issue(4, claimed),
      ...runs.map((each) => issue(each.issue, claimed)),
    ],
    runs: [ended({ provider: implementedBy }, true), ...runs],
    kinds: { differentProvider },
    policy,
    settings: reviewModel === undefined ? {} : { reviewModel },
  });
  const launch = launchOf(decisions.filter((decision) => decision.issue === 4));
  return launch
    ? `${launch.provider}/${launch.model} ${launch.selection}`
    : undefined;
}

const reviewPreference = (fallback: ModelPolicy["fallback"]): ModelPolicy => ({
  version: 1,
  fallback,
  runKinds: { review: { provider: "provider-a", model: "model-review" } },
});

test("diversity switches an available same-provider review to the host's review default under host-default", () => {
  assert.equal(
    review({
      policy: reviewPreference("host-default"),
      reviewModel: "provider-b/model-host",
    }),
    "provider-b/model-host diversity",
  );
});

test("a same-provider primary waits when policy or capacity excludes different-provider alternatives", () => {
  assert.equal(
    review({
      policy: reviewPreference("wait"),
      reviewModel: "provider-b/model-host",
    }),
    undefined,
  );
  assert.equal(review({ policy: reviewPreference("host-default") }), undefined);
  assert.equal(
    review({
      policy: reviewPreference("host-default"),
      reviewModel: "provider-a/model-host",
    }),
    undefined,
  );
  // A provider-B default at its cap is unavailable.
  assert.equal(
    review({
      policy: reviewPreference("host-default"),
      reviewModel: "provider-b/model-host",
      runs: [
        run({ issue: 8, provider: "provider-b", model: "model-host" }),
        run({ issue: 9, provider: "provider-b", model: "model-host" }),
      ],
    }),
    undefined,
  );
});

test("without a policy, the host's review default must differ when diversity is requested", () => {
  assert.equal(
    review({ reviewModel: "provider-b/model-host" }),
    "provider-b/model-host host-default",
  );
  assert.equal(review({ reviewModel: "provider-a/model-host" }), undefined);
});

test("diversity compares the provider of the attempt that produced the PR, and only when asked", () => {
  // A retry on provider-b produced the PR, so a provider-a review differs.
  assert.equal(
    review({ policy: reviewPreference("wait"), implementedBy: "provider-b" }),
    "provider-a/model-review policy",
  );
  for (const differentProvider of [false, undefined])
    assert.equal(
      launchOf(
        decide({
          issues: [issue(4, claimed)],
          runs: [ended({}, true)],
          kinds: { differentProvider },
          policy: reviewPreference("host-default"),
          settings: { reviewModel: "provider-b/model-host" },
        }),
      )?.model,
      "model-review",
    );
});

test("a retry changes the implementing provider only when it changes the PR head", () => {
  const context = {
    issues: [issue(4, claimed)],
    kinds: { differentProvider: true },
  };
  const retry = launchOf(
    decide({
      ...context,
      runs: [
        ended({ result: { outcome: "failed", reason: "failed", body: "" } }),
      ],
    }),
  )!;
  assert.equal(retry.provider, "provider-b");
  for (const [headCommit, provider] of [
    [pr.headCommit, "provider-b"],
    ["b".repeat(40), "provider-a"],
  ] as const) {
    const review = launchOf(
      decide({
        ...context,
        runs: [
          ended({
            continuation: retry.continuation,
            provider: retry.provider,
            model: retry.model,
            ended: {
              timedOut: false,
              pullRequest: "open",
              openPullRequest: { ...pr, headCommit },
            },
          }),
        ],
        settings: { reviewModel: `${provider}/model-host` },
      }),
    );
    assert.equal(review?.provider, provider);
  }
});

test("requested diversity holds a recorded review until its model is known to differ", () => {
  const previous = run({
    continuation: { runKind: "review", target: pr },
    ended: { interrupted: true },
  });
  for (const [implementedBy, outcome] of [
    ["provider-a", "waiting"],
    [undefined, "unknown"],
    ["provider-b", "satisfied"],
  ] as const) {
    const decisions = decide({
      issues: [issue(4, claimed)],
      runs: [
        {
          ...previous,
          continuation: { ...previous.continuation, implementedBy },
        },
      ],
      kinds: { differentProvider: true },
      settings: { reviewModel: "provider-b/model-host" },
    });
    const launch = launchOf(decisions);
    const wait = skipOf(decisions);
    if (outcome === "satisfied") {
      assert.equal(launch?.selection, "recorded");
      assert.equal(launch?.provider, "provider-a");
    } else {
      assert.equal(launch, undefined);
      assert.match(
        wait?.reason ?? "",
        /implementing provider (provider-a|is unknown)/,
      );
      assert.equal(wait?.modelDecision?.primary.source, "recorded");
    }
    assert.deepEqual((launch ?? wait)?.modelDecision?.diversity, {
      implementedBy: implementedBy ?? null,
      outcome,
    });
  }
});

test("requested diversity keeps the implementing provider after a review moves its PR head", () => {
  const moved = { ...pr, headCommit: "b".repeat(40) };
  const review = {
    runKind: "review" as const,
    target: pr,
    implementedBy: "provider-b",
  };
  const merge = {
    timedOut: false,
    pullRequest: "open" as const,
    openPullRequest: moved,
    mergeCandidate: moved,
  };
  for (const previous of [
    // A review that pushed its fix and left the PR to merge.
    run({ continuation: review, ended: merge }),
    // A merge relaunch that rebased the PR onto a newer base.
    run({
      continuation: { ...review, relaunch: true, mergeRelaunch: pr },
      ended: merge,
    }),
    // A review interrupted after pushing its fix.
    run({
      continuation: review,
      ended: { interrupted: true },
      observedPullRequestHeads: [moved],
    }),
  ]) {
    const launch = launchOf(
      decide({
        issues: [issue(4, claimed)],
        runs: [previous],
        kinds: { differentProvider: true },
      }),
    );
    assert.equal(launch?.provider, "provider-a");
    assert.equal(launch?.continuation.implementedBy, "provider-b");
    assert.deepEqual(launch?.modelDecision?.diversity, {
      implementedBy: "provider-b",
      outcome: "satisfied",
    });
  }
});

test("requested diversity records why an otherwise different recorded review choice is denied", () => {
  const continuation = {
    runKind: "review" as const,
    target: pr,
    implementedBy: "provider-b",
  };
  for (const [previous, reason] of [
    [
      run({
        continuation,
        model: "removed",
        ended: { interrupted: true },
      }),
      /outside this host's capabilities/,
    ],
    [
      run({
        continuation,
        ended: {
          paused: {
            cause: "usage limit",
            reset: null,
            at: now,
            until: "2026-10-09T13:00:00Z",
          },
        },
      }),
      /provider-a hit its usage limit/,
    ],
  ] as const) {
    const decisions = decide({
      issues: [issue(4, [...claimed, labels.paused])],
      runs: [previous],
      kinds: { differentProvider: true },
    });
    assert.equal(launchOf(decisions), undefined);
    assert.match(
      skipOf(decisions)?.modelDecision?.primaryDenial?.reason ?? "",
      reason,
    );
  }
});

test("requested diversity leaves a review default's missing cap or unavailability without alternatives or stand-ins", () => {
  // A different-provider primary whose provider has no cap waits, as it does
  // without the request, instead of taking the host's review default.
  for (const differentProvider of [true, false]) {
    const missingCap = decide({
      issues: [issue(4, claimed)],
      runs: [ended({ provider: "provider-c" }, true)],
      kinds: { differentProvider },
      policy: reviewPreference("host-default"),
      settings: {
        reviewModel: "provider-b/model-host",
        caps: { "provider-b": 2 },
      },
    });
    assert.equal(launchOf(missingCap), undefined);
    assert.match(skipOf(missingCap)?.reason ?? "", /no cap for provider-a/);
    assert.deepEqual(skipOf(missingCap)?.modelDecision?.declined, []);
  }

  // A drained host default takes no pace stand-in, even on another provider.
  const drained = decide({
    resolver: pairRegistry(),
    settings: { ...pairSettings, reviewModel: "gpt-narrow" },
    issues: [issue(4, claimed)],
    runs: [ended({ provider: "codex", model: "gpt-narrow" }, true)],
    kinds: { differentProvider: true },
    policy: { version: 1, fallback: "wait", runKinds: {} },
    usage: { codex: weekly(85), "claude-code": weekly(30) },
  });
  assert.equal(launchOf(drained), undefined);
  assert.match(skipOf(drained)?.reason ?? "", /implementing provider codex/);
  assert.equal(skipOf(drained)?.modelDecision?.paceDeclined, undefined);
});

test("requested diversity keeps the implementing provider when a hand-back leaves a review-moved head unchanged", () => {
  const moved = { ...pr, headCommit: "c".repeat(40) };
  const handedBack = {
    timedOut: false,
    pullRequest: "open" as const,
    openPullRequest: { ...moved, draft: true as const },
    implementationReviews: {
      nonHoldingHeads: [pr.headCommit],
      holdingHeads: [],
    },
  };
  // The review pushed a fix, reviewed the earlier head and handed back.
  const handBack = launchOf(
    decide({
      issues: [issue(4, claimed)],
      runs: [
        run({
          model: "model-review",
          continuation: {
            runKind: "review",
            target: pr,
            implementedBy: "provider-b",
          },
          ended: handedBack,
        }),
      ],
      kinds: { differentProvider: true },
    }),
  )!;
  assert.equal(handBack.continuation.runKind, undefined);
  assert.equal(handBack.continuation.implementedBy, "provider-b");
  for (const [reviewModel, provider] of [
    ["provider-a/model-host", "provider-a"],
    ["provider-b/model-host", undefined],
  ] as const) {
    const decisions = decide({
      issues: [issue(4, claimed)],
      runs: [
        run({
          provider: "provider-a",
          continuation: handBack.continuation,
          ended: handedBack,
        }),
      ],
      kinds: { differentProvider: true },
      settings: { reviewModel },
    });
    assert.equal(launchOf(decisions)?.provider, provider, reviewModel);
    assert.equal(
      (launchOf(decisions) ?? skipOf(decisions))?.modelDecision?.diversity
        ?.implementedBy,
      "provider-b",
    );
  }
});

test("independent PR review waits when the implementing provider is unknown", () => {
  const decisions = decide({
    issues: [
      issue(pr.number, [], {
        author: owner,
        pullRequest: { target: pr, draft: false },
      }),
    ],
    kinds: { differentProvider: true },
    settings: { reviewModel: "provider-b/model-host" },
  });
  assert.ok(decisions.every(({ kind }) => kind === "skip"));
  const wait = skipOf(decisions);
  assert.match(wait?.reason ?? "", /the implementing provider is unknown/);
  assert.deepEqual(wait?.modelDecision?.diversity, {
    implementedBy: null,
    outcome: "unknown",
  });
});

for (const scenario of [
  { name: "review handoff", review: true, continuation: {} },
  {
    name: "hand-back PR",
    review: true,
    continuation: { target: pr, handBacks: 1 },
  },
  {
    name: "last hand-back PR",
    review: true,
    continuation: { target: pr, handBacks: 2 },
  },
  { name: "merge relaunch", review: false, continuation: {} },
]) {
  for (const [name, result, failure] of [
    [
      "missing result",
      {
        invalid:
          "the run left no run result at /run/factory/result/result.json",
      },
      "the run left no run result at /run/factory/result/result.json",
    ],
    [
      "failed result",
      { outcome: "failed", body: "Failed", reason: "validation failed" },
      "validation failed",
    ],
  ] as const) {
    const previous = ended({
      continuation: scenario.continuation,
      result,
      ended: {
        timedOut: false,
        pullRequest: "open",
        openPullRequest: { ...pr, draft: true },
        mergeCandidate: pr,
      },
    });
    const input = {
      issues: [issue(4, claimed)],
      runs: [previous],
      kinds: { review: scenario.review },
    };

    test(`${scenario.name}: ${name} retries before review or merge`, () => {
      assert.partialDeepStrictEqual(decide(input), [
        {
          kind: "launch",
          ...at,
          provider: "provider-b",
          model: "model-retry",
          effort: "medium",
          selection: "host-default",
          continuation: {
            attempt: 2,
            retry: { failure, log: previous.log },
            ...scenario.continuation,
          },
        },
      ]);
    });

    test(`${scenario.name}: ${name} waits for retry capacity, usage and holds`, () => {
      for (const [options, reason] of [
        [
          { settings: { caps: { "provider-a": 2, "provider-b": 0 } } },
          "provider-b already runs its cap of 0 agents",
        ],
        [
          { usage: { "provider-b": { used: 80, at: now } } },
          "provider-b usage 80% is at or above the 80% drain threshold",
        ],
        [
          { details: { factoryHold: [42] } },
          "factory hold (#42 carries `factory:hold`); pickup and merging resume when the last labelled issue or PR closes or loses the label",
        ],
      ] satisfies [Parameters<typeof decide>[0], string][]) {
        const decisions = decide({ ...input, ...options });
        assert.equal(launchOf(decisions), undefined);
        assert.ok(!decisions.some(({ kind }) => kind === "fail"));
        assert.equal(skipOf(decisions)?.reason, `retry waits: ${reason}`);
      }
    });

    test(`${scenario.name}: ${name} reports the actual retry exclusion`, () => {
      for (const [candidate, reason] of [
        [issue(4, [labels.running]), `it no longer carries ${labels.ready}`],
        [
          issue(4, claimed, { blockedBy: [{ number: 2, state: "open" }] }),
          "blocked by #2",
        ],
        [
          issue(4, [...claimed, labels.failed]),
          "labelled factory:failed; remove the label to run it again",
        ],
        [
          issue(4, claimed, { nativeParent: 3 }),
          "sub-issue of #3, which is not ready; apply state:ready to #3 once its tickets are published",
        ],
      ] satisfies [Issue, string][]) {
        const decisions = decide({
          ...input,
          issues: [
            candidate,
            issue(3, [], { subIssues: [{ number: 4, state: "open" }] }),
          ],
        });
        assert.equal(launchOf(decisions), undefined);
        assert.deepEqual(
          decisions.filter(({ kind }) => kind === "fail"),
          [
            {
              kind: "fail",
              ...at,
              failure: `${failure}, and its retry did not launch: ${reason}`,
              log: previous.log,
            },
          ],
        );
      }
    });

    test(`${scenario.name}: ${name} on attempt 2 fails without review or merge`, () => {
      assert.deepEqual(
        decide({
          ...input,
          runs: [
            {
              ...previous,
              continuation: { ...previous.continuation, attempt: 2 },
            },
          ],
        }),
        [{ kind: "fail", ...at, failure, log: previous.log }],
      );
    });
  }
}

test("a valid implement result still hands its open PR to review", () => {
  const decisions = decide({
    issues: [issue(4, claimed)],
    runs: [
      ended({ result: { outcome: "done", body: "Draft PR delivered" } }, true),
    ],
  });
  assert.equal(launchOf(decisions)?.continuation.runKind, "review");
  assert.ok(!decisions.some(({ kind }) => kind === "fail"));
});

test("a hand-back's failed implement attempt retries on the same PR", () => {
  const launch = launchOf(
    decide({
      issues: [issue(4, claimed)],
      runs: [
        run({
          continuation: { target: pr, handBacks: 1 },

          ended: { timedOut: false, pullRequest: "none" },
        }),
      ],
    }),
  )!;
  assert.equal(launch.continuation.attempt, 2);
  assert.deepEqual(launch.continuation.target, pr);
  assert.equal(launch.continuation.handBacks, 1);
});

test("an authorized issue author triggers triage without a label, including under a validator fallback", () => {
  for (const issueLabels of [[], [labels.triage]]) {
    const candidate = issue(4, issueLabels, {
      author: owner,
      triage: { at: now, actor: { kind: "bot", login: "validator[bot]" } },
    });
    assert.equal(
      launchOf(decide({ issues: [candidate] }))?.continuation.runKind,
      "triage",
    );
    for (const stopped of [
      labels.ready,
      labels.reporter,
      labels.grill,
      labels.owner,
    ])
      assert.notEqual(
        launchOf(decide({ issues: [{ ...candidate, labels: [stopped] }] }))
          ?.continuation.runKind,
        "triage",
      );
  }
});

test("outside issue text waits for a person's trusted label, never a bot fallback", () => {
  const outsider: Actor = { kind: "user", login: "reporter", role: null };
  assert.equal(
    launchOf(decide({ issues: [issue(4, [], { author: outsider })] })),
    undefined,
  );
  for (const actor of [
    outsider,
    { kind: "bot", login: "validator[bot]" },
    { kind: "unknown" },
    { kind: "unreadable", login: "owner" },
    { kind: "user", login: "writer", role: "write" },
  ] as Actor[]) {
    assert.equal(
      launchOf(
        decide({
          issues: [
            issue(4, [labels.triage], {
              author: outsider,
              triage: { at: now, actor },
            }),
          ],
        }),
      ),
      undefined,
      actor.kind,
    );
  }
  assert.equal(
    launchOf(
      decide({ issues: [issue(4, [labels.triage], { author: outsider })] }),
    )?.continuation.runKind,
    "triage",
  );
  assert.equal(
    launchOf(
      decide({
        issues: [issue(4, [], { author: owner })],
        details: {
          authorization: {
            authorizedRoles: ["admin"],
            neverAuthorize: ["OwNeR"],
          },
        },
      }),
    ),
    undefined,
  );
});

test("only a new reporter-state author reply retriggers triage, once, under a trusted stop", () => {
  const candidate = issue(4, [labels.reporter], {
    author: { kind: "user", login: "reporter", role: null },
    reporter: { at: "2026-10-08T00:00:00Z", actor: owner },
    authorReply: "2026-10-09T00:00:00Z",
  });
  assert.equal(
    launchOf(decide({ issues: [candidate] }))?.continuation.runKind,
    "triage",
  );
  for (const details of [
    { authorReply: null },
    { authorReply: candidate.reporter!.at },
    { lastTriageAt: now },
    { reporter: null },
    {
      reporter: {
        at: candidate.reporter!.at,
        actor: { kind: "bot", login: "outside[bot]" } as Actor,
      },
    },
  ])
    assert.equal(
      launchOf(decide({ issues: [{ ...candidate, ...details }] })),
      undefined,
    );
  assert.equal(
    launchOf(
      decide({
        issues: [
          {
            ...candidate,
            trustedHistory: true,
            reporter: {
              at: candidate.reporter!.at,
              actor: { kind: "bot", login: "factory[bot]" },
            },
          },
        ],
      }),
    )?.continuation.runKind,
    "triage",
  );
});

test("a reporter reply still retriggers triage beside a kept v5 grant", () => {
  const candidate = issue(4, [labels.ready, labels.reporter], {
    author: { kind: "user", login: "reporter", role: null },
    reporter: { at: "2026-10-08T00:00:00Z", actor: owner },
    authorReply: "2026-10-09T00:00:00Z",
    grantVerdict: true,
    ready: { at: "2026-10-04T00:00:00Z", verdict: true },
  });
  assert.equal(
    launchOf(decide({ issues: [candidate] }))?.continuation.runKind,
    "triage",
  );
  assert.equal(
    launchOf(decide({ issues: [{ ...candidate, authorReply: null }] })),
    undefined,
  );
});

test("a consumed opening or label cannot repeat triage; a later trusted label can", () => {
  const candidate = issue(4, [], { author: owner, lastTriageAt: now });
  assert.equal(launchOf(decide({ issues: [candidate] })), undefined);
  assert.equal(
    launchOf(
      decide({
        issues: [
          {
            ...candidate,
            labels: [labels.triage],
            triage: { actor: owner, at: "2026-10-10T00:00:00Z" },
          },
        ],
      }),
    )?.continuation.runKind,
    "triage",
  );
});

test("a host-verified factory finding triggers triage; an unverified bot citation does not", () => {
  const candidate = issue(4, [], {
    author: { kind: "bot", login: "factory[bot]" },
    filingRun: "run-id",
  });
  assert.equal(launchOf(decide({ issues: [candidate] })), undefined);
  assert.equal(
    launchOf(decide({ issues: [{ ...candidate, filedByTrustedRun: true }] }))
      ?.continuation.runKind,
    "triage",
  );
});

test("trusted unowned draft and ready PRs start review with and without linked issues, through the shared gate", () => {
  for (const draft of [true, false])
    for (const nativeParent of [null, 3]) {
      const candidate = issue(42, [], {
        createdAt: pr.createdAt,
        author: owner,
        nativeParent,
        pullRequest: { target: pr, draft },
      });
      const review = launchOf(decide({ issues: [candidate] }));
      assert.equal(review?.continuation.runKind, "review");
      assert.equal(review?.issue, 42);
      assert.equal(review?.continuation.target?.number, 42);
      // A ready PR returns to draft, so the review's draft-only endings apply.
      assert.deepEqual(
        decide({ issues: [candidate] }).find(
          (decision) => decision.kind === "claim",
        ),
        {
          kind: "claim",
          repository: widgets,
          issue: 42,
          ...(!draft && { returnToDraft: 42 }),
        },
      );
      for (const details of [
        { author: { kind: "user", login: "outsider", role: null } as Actor },
        { author: { kind: "bot", login: "app[bot]" } as Actor },
        { reviewedHeads: [pr.headCommit] },
      ])
        assert.equal(
          launchOf(decide({ issues: [{ ...candidate, ...details }] })),
          undefined,
        );
      for (const details of [
        { ownedPullRequests: [42] },
        { factoryHold: [90] },
        {
          authorization: {
            authorizedRoles: ["admin"],
            neverAuthorize: ["OWNER"],
          },
        },
      ])
        assert.equal(
          launchOf(decide({ issues: [candidate], details })),
          undefined,
        );
      assert.equal(
        launchOf(
          decide({ issues: [{ ...candidate, labels: ["model:forbidden"] }] }),
        ),
        undefined,
      );
      assert.equal(
        launchOf(decide({ issues: [candidate], kinds: { review: false } })),
        undefined,
      );
      assert.equal(
        launchOf(
          decide({
            issues: [
              {
                ...candidate,
                pullRequest: {
                  target: { ...pr, headBranch: "factory/issue-4" },
                  draft,
                },
              },
            ],
            runs: [run()],
          }),
        ),
        undefined,
      );
    }
});

test("removing review configuration makes its stale PR relaunch implement", () => {
  const stale = run({
    continuation: { runKind: "review" },
    ended: {
      timedOut: false,
      pullRequest: "open",
      openPullRequest: pr,
      mergeCandidate: pr,
    },
  });
  const launch = launchOf(
    decide({
      issues: [issue(4, claimed)],
      runs: [stale],
      kinds: { review: false },
    }),
  )!;
  assert.ok(launch);
  assert.equal(launch.continuation.runKind, undefined);
  assert.deepEqual(launch.continuation.mergeRelaunch, pr);
});

test("triage and review bypass implement limits but retain provider, usage and repository gates", () => {
  const inputs = [
    { issues: [issue(4, [labels.triage])] },
    { issues: [issue(4, claimed)], runs: [ended({}, true)] },
  ];
  const implement = { total: 0, perRepository: 0 };
  for (const input of inputs) {
    const launch = launchOf(decide({ ...input, settings: { implement } }));
    assert.ok(launch?.continuation.runKind);
    assert.equal(
      launchOf(
        decide({
          ...input,
          settings: { implement, caps: { "provider-a": 0 } },
        }),
      ),
      undefined,
    );
    assert.equal(
      launchOf(
        decide({
          ...input,
          settings: { implement },
          usage: { "provider-a": { used: 90, at: now } },
        }),
      ),
      undefined,
    );
    assert.equal(
      launchOf(
        decide({
          ...input,
          settings: { implement },
          details: { factoryHold: [99] },
        }),
      ),
      undefined,
    );
  }
  // An active triage or review occupies provider capacity, but no implement slot.
  for (const runKind of ["triage", "review"] as const) {
    const decisions = decide({
      runs: [run({ issue: 9, continuation: { runKind } })],
      settings: { implement: { total: 1, perRepository: 1 } },
    });
    assert.equal(launchOf(decisions)?.issue, 4);
  }
});

test("a review hand-back reacquires implement capacity across providers", () => {
  const previous = ended(
    { continuation: { runKind: "review" }, provider: "provider-b" },
    true,
  );
  const input = { issues: [issue(4, claimed)], runs: [previous] };
  assert.equal(launchOf(decide(input))?.continuation.runKind, undefined);
  assert.ok(launchOf(decide(input)));
  for (const implement of [{ total: 1 }, { perRepository: 1 }]) {
    const decisions = decide({
      ...input,
      runs: [previous, run({ issue: 9, provider: "provider-b" })],
      settings: { implement },
    });
    assert.equal(launchOf(decisions), undefined);
    assert.match(skipOf(decisions)!.reason, /implement cap/);
  }
});
