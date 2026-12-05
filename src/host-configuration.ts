// The host configuration: the operator's one JSON file for this host. Every
// field is required unless it is optional, such as the Claude usage credential,
// or has a default; unknown fields are refused, and nothing comes from the
// environment.
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { PlatformName } from "@lutzseverino/postern";
import {
  adapterNames,
  createRegistry,
  modelStages,
  type ModelSettings,
  type ProviderSettings,
} from "./providers.ts";
import { imageBuilders, type ImageBuilder } from "./sandbox-image.ts";
import { readStorageFilesystem } from "./storage-filesystem.ts";

export type HostConfiguration = {
  // Each repository the factory serves, as `<owner>/<name>`.
  repositories: string[];
  providers: Record<string, ProviderSettings & { cap: number }>;
  implement?: ImplementLimits;
  // The default models for an implement attempt and its retry, and optional
  // defaults for triage and review runs, which otherwise take `default`.
  models: ModelSettings & {
    default: string;
    retry: string;
  };
  timeLimitMinutes: number;
  usage: UsagePolicy;
  pollSeconds: number;
  // Each hosting platform's settings, by the platform Postern detects from a
  // served repository's remote. A repository on a platform without settings
  // isn't served.
  platforms: Partial<Record<PlatformName, PlatformSettings>>;
  // Path prefixes the factory's GitHub App can't push, such as
  // `.github/workflows/`.
  unpushablePaths: string[];
  stateDirectory: string;
  actionRequestJournalConsumed?: boolean;
  gitIdentity: { name: string; email: string };
  // Where sandbox images build: the daemon's own builder unless the host opts
  // into the factory builder and the pruning of its cache.
  imageBuilder: ImageBuilder;
  imageRetention: ImageRetention;
  imageStorage?: ImageStoragePolicy;
  // The host-written, non-secret credential observations document the
  // factory reads on each pass, or absent when the host writes none.
  credentialObservations?: string;
  // The repositories whose named runner this host is, and the command that
  // prints the runner account's token for one of them.
  runner?: RunnerSettings;
  // Host-owned user token source, supplied only to implement runs for uploads.
  // Seam (deferred): attachment-upload credential source; consumers: 1; extract at 3.
  attachmentUploadCredential?: AttachmentUploadCredential;
};

export type RunnerSettings = {
  repositories: string[];
  tokenCommand: string[];
};

export type AttachmentUploadCredential =
  { command: string[] } | { file: string };

// Optional sandbox admission limits across providers; omission adds no limit.
export type ImplementLimits = { total?: number; perRepository?: number };

// How many obsolete sandbox image pairs the host keeps beyond every
// repository's current pair and the pairs containers use, and how old the
// factory builder's cache must be before it is pruned, on a host that builds
// there.
export type ImageRetention = {
  obsoletePairs: number;
  cacheMinimumAgeHours: number;
  cacheMaximumBytes?: number;
};

// The operator identifies every local filesystem backing Docker's actual
// content/snapshot stores, plus the dedicated builder's cache when selected.
export type ImageStoragePolicy = {
  storePaths: string[];
  cachePath?: string;
  reserveBytes: number;
  resumeBytes: number;
};

// What each provider's usage does to its work: at or above `drainThreshold`
// it claims no new issue, and at or above `pauseThreshold` its running runs
// stop too; either is null when off. `afterDrain` says what reopens claims:
// a reading below the drain threshold, or only the owner's resume request.
export type UsagePolicy = {
  drainThreshold: number | null;
  pauseThreshold: number | null;
  afterDrain: AfterDrain;
};

export const afterDrains = ["auto-resume", "owner-resume"] as const;
export type AfterDrain = (typeof afterDrains)[number];

export type PlatformSettings = {
  // The executable and arguments that print a token for the repository whose
  // path, such as `<owner>/<name>`, is appended to them.
  tokenCommand: string[];
  // The platform's role names, exactly as it reports them, whose holders'
  // readiness the factory accepts.
  authorizedRoles: string[];
  // The accounts, by the login the platform reports, whose readiness the
  // factory never accepts, whatever their role. Required where the platform
  // marks no bots.
  neverAuthorize?: string[];
};

// Each platform's repository role names.
export const roles = {
  github: ["admin", "maintain", "write", "triage", "read"],
} as const satisfies Record<PlatformName, readonly string[]>;

const platformNames = Object.keys(roles) as PlatformName[];

// The settings in the form before `platforms`, read as GitHub's.
type GitHubShorthand = {
  readiness: { authorizedRoles: string[] };
  github: { tokenCommand: string[] };
};

// Reads and validates the host configuration, or throws naming every problem.
// A valid configuration that still uses a deprecated form tells `warn`, or
// writes to stderr when no callback is supplied.
export function readHostConfiguration(
  path: string,
  warn: (warning: string) => void = console.warn,
): HostConfiguration {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`The host configuration ${path} is unreadable: ${error}`, {
      cause: error,
    });
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`The host configuration ${path} is not JSON: ${error}`, {
      cause: error,
    });
  }
  const problems: string[] = [];
  const warnings: string[] = [];
  const configuration = migrated(value, problems, warnings);
  problems.push(...hostConfigurationProblems(configuration));
  if (problems.length === 0) {
    const storage = (configuration as HostConfiguration).imageStorage;
    if (storage) {
      const paths: [string, string][] = storage.storePaths.map(
        (path, index) => [`imageStorage.storePaths[${index}]`, path],
      );
      if (storage.cachePath)
        paths.push(["imageStorage.cachePath", storage.cachePath]);
      for (const [field, path] of paths) {
        try {
          readStorageFilesystem(path);
        } catch (error) {
          problems.push(
            `${field}: cannot measure configured storage path ${path}: ${error}`,
          );
        }
      }
    }
  }
  if (problems.length > 0)
    throw new Error(
      [
        `The host configuration ${path} is invalid:`,
        ...problems.map((problem) => `- ${problem}`),
      ].join("\n"),
    );
  for (const warning of warnings)
    warn(`The host configuration ${path}: ${warning}`);
  return withDefaults(configuration as HostConfiguration);
}

type Check = (value: unknown, path: string, problems: string[]) => void;

// For one factory release, the legacy `usageThreshold` is read as
// `usage.drainThreshold`, with a warning; setting both is a problem rather
// than a choice between them.
function migrated(
  value: unknown,
  problems: string[],
  warnings: string[],
): unknown {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !Object.hasOwn(value, "usageThreshold")
  )
    return value;
  const { usageThreshold, ...rest } = value as Record<string, unknown>;
  if (Object.hasOwn(rest, "usage")) {
    problems.push(
      "usageThreshold: is the deprecated form of usage.drainThreshold and can't be set with usage; remove it",
    );
    return rest;
  }
  const found = problems.length;
  percentage(usageThreshold, "usageThreshold", problems);
  warnings.push(
    `usageThreshold is deprecated and read as usage.drainThreshold for this factory release; replace it with "usage": { "drainThreshold": ${usageThreshold} }`,
  );
  // An invalid legacy value is named once, as itself.
  return {
    ...rest,
    usage: {
      drainThreshold: problems.length === found ? usageThreshold : null,
    },
  };
}

function withDefaults(
  configuration: HostConfiguration & Partial<GitHubShorthand>,
): HostConfiguration {
  const usage: Partial<UsagePolicy> = configuration.usage;
  const retention: Partial<ImageRetention> = configuration.imageRetention ?? {};
  const { readiness, github, ...rest } = configuration;
  return {
    ...rest,
    platforms: configuration.platforms ?? {
      github: {
        tokenCommand: github!.tokenCommand,
        authorizedRoles: readiness!.authorizedRoles,
      },
    },
    usage: {
      drainThreshold: usage.drainThreshold!,
      pauseThreshold: usage.pauseThreshold ?? null,
      afterDrain: usage.afterDrain ?? "auto-resume",
    },
    imageBuilder: configuration.imageBuilder ?? "daemon",
    imageRetention: {
      obsoletePairs: retention.obsoletePairs ?? 3,
      cacheMinimumAgeHours: retention.cacheMinimumAgeHours ?? 24,
      ...(retention.cacheMaximumBytes !== undefined && {
        cacheMaximumBytes: retention.cacheMaximumBytes,
      }),
    },
  };
}

function hostConfigurationProblems(value: unknown): string[] {
  const problems: string[] = [];
  // `readiness` and `github` are GitHub's settings in the form before
  // `platforms`, which still reads them, but not alongside `platforms`.
  const given = (
    typeof value === "object" && value !== null ? value : {}
  ) as Record<string, unknown>;
  const has = (name: string) => Object.hasOwn(given, name);
  const shorthand = !has("platforms") && (has("readiness") || has("github"));
  if (has("platforms"))
    for (const name of ["readiness", "github"].filter(has))
      problems.push(
        `${name}: is GitHub's setting in the form before platforms and can't be set with platforms; move it into platforms.github`,
      );
  object(
    {
      repositories: list(
        text(
          (name) => /^[\w.-]+\/[\w.-]+$/.test(name),
          "is not <owner>/<name>",
        ),
        { unique: (name) => name.toLowerCase(), nonEmpty: true },
      ),
      providers: record(
        (entry, path, problems, name) =>
          object(
            {
              cap: sandboxCap,
              credential: text(isAbsolute, "is not an absolute path"),
              ...(name === "claude-code" && {
                usageCredential: text(isAbsolute, "is not an absolute path"),
              }),
            },
            ["usageCredential"],
          )(entry, path, problems),
        (name) =>
          adapterNames.includes(name)
            ? null
            : `has no adapter; choose ${adapterNames.join(" or ")}`,
      ),
      implement: object({ total: sandboxCap, perRepository: sandboxCap }, [
        "total",
        "perRepository",
      ]),
      models: object(
        {
          effort: text(),
          default: text(),
          retry: text(),
          triage: text(),
          review: text(),
          alternatives: object(
            Object.fromEntries(
              modelStages.map((stage) => [stage, list(text(), {})]),
            ),
            [...modelStages],
          ),
          allowed: list(text(), { nonEmpty: true }),
          metadata: record(
            (entry, path, problems) => {
              object(
                {
                  guidance: text(),
                  effort: text(),
                  narrowerThan: list(text(), { nonEmpty: true }),
                },
                ["guidance", "effort", "narrowerThan"],
              )(entry, path, problems);
              if (
                typeof entry === "object" &&
                entry !== null &&
                Object.keys(entry).length === 0
              )
                problems.push(
                  `${path}: needs guidance, effort or narrowerThan`,
                );
            },
            () => null,
          ),
        },
        ["triage", "review", "alternatives", "allowed", "metadata"],
      ),
      // Both durations become timers, which wait at most 2^31 - 1 milliseconds.
      timeLimitMinutes: number(
        (minutes) => timer(minutes * 60_000),
        "is not a positive number of minutes a timer can wait",
      ),
      usage: object(
        {
          drainThreshold: nullable(percentage),
          pauseThreshold: nullable(percentage),
          afterDrain: text(
            (choice) => (afterDrains as readonly string[]).includes(choice),
            `is not one of ${afterDrains.join(", ")}`,
          ),
        },
        ["pauseThreshold", "afterDrain"],
      ),
      pollSeconds: number(
        (seconds) => timer(seconds * 1000),
        "is not a positive number of seconds a timer can wait",
      ),
      readiness: object({ authorizedRoles: authorizedRoles("github") }),
      platforms: (platforms, path, problems) => {
        record(
          (entry, path, problems, name) =>
            object(
              {
                tokenCommand: list(text(), { nonEmpty: true }),
                authorizedRoles: authorizedRoles(name as PlatformName),
                neverAuthorize: list(
                  text((login) => !/\s/.test(login), "is not an account login"),
                  { unique: (login) => login.toLowerCase() },
                ),
              },
              ["neverAuthorize"],
            )(entry, path, problems),
          (name) =>
            (platformNames as string[]).includes(name)
              ? null
              : `is not a platform Postern serves; choose ${platformNames.join(" or ")}`,
        )(platforms, path, problems);
        if (
          typeof platforms === "object" &&
          platforms !== null &&
          Object.keys(platforms).length === 0
        )
          problems.push(`${path}: is empty`);
      },
      unpushablePaths: list(
        text(
          (prefix) => !isAbsolute(prefix) && !prefix.split("/").includes(".."),
          "is not a path inside the repository",
        ),
        { unique: (prefix) => prefix },
      ),
      stateDirectory: text(isAbsolute, "is not an absolute path"),
      actionRequestJournalConsumed: (value, path, problems) => {
        if (typeof value !== "boolean")
          problems.push(`${path}: is not a boolean`);
      },
      gitIdentity: object({ name: text(), email: text() }),
      github: object({ tokenCommand: list(text(), { nonEmpty: true }) }),
      imageBuilder: text(
        (builder) => (imageBuilders as readonly string[]).includes(builder),
        `is not one of ${imageBuilders.join(", ")}`,
      ),
      imageStorage: object(
        {
          storePaths: list(storePath, {
            nonEmpty: true,
            unique: (path) => path,
          }),
          cachePath: storePath,
          reserveBytes: bytes,
          resumeBytes: bytes,
        },
        ["cachePath"],
      ),
      credentialObservations: text(isAbsolute, "is not an absolute path"),
      runner: object({
        repositories: list(
          text(
            (name) =>
              ((given.repositories as unknown[] | undefined) ?? []).some(
                (served) =>
                  typeof served === "string" &&
                  served.toLowerCase() === name.toLowerCase(),
              ),
            "is not one of repositories",
          ),
          { unique: (name) => name.toLowerCase() },
        ),
        tokenCommand: list(text(), { nonEmpty: true }),
      }),
      attachmentUploadCredential: (source, path, problems) => {
        if (
          !valid(
            object({ command: list(text(), { nonEmpty: true }) }),
            source,
          ) &&
          !valid(
            object({ file: text(isAbsolute, "is not an absolute path") }),
            source,
          )
        )
          problems.push(
            `${path}: must name exactly one command (a nonempty argument array) or file (an absolute path)`,
          );
      },
      imageRetention: object(
        {
          obsoletePairs: number(
            (pairs) => Number.isSafeInteger(pairs) && pairs >= 0,
            "is not a whole number of image pairs",
          ),
          cacheMaximumBytes: bytes,
          cacheMinimumAgeHours: number(
            (hours) => Number.isSafeInteger(hours) && hours > 0,
            "is not a positive whole number of hours",
          ),
        },
        ["obsoletePairs", "cacheMinimumAgeHours", "cacheMaximumBytes"],
      ),
    },
    [
      "implement",
      "imageBuilder",
      "imageRetention",
      "imageStorage",
      "credentialObservations",
      "runner",
      "attachmentUploadCredential",
      "actionRequestJournalConsumed",
      ...(shorthand ? ["platforms"] : ["readiness", "github"]),
    ],
  )(value, "", problems);
  const usage = (value as { usage?: Partial<UsagePolicy> } | null)?.usage;
  const { drainThreshold: drain, pauseThreshold: pause } = usage ?? {};
  if (
    [drain, pause].every((percent) => valid(percentage, percent)) &&
    pause! < drain!
  )
    problems.push(
      `usage.pauseThreshold: ${pause} is below usage.drainThreshold, ${drain}`,
    );
  const storage = (value as HostConfiguration | null)?.imageStorage;
  if (storage && typeof storage === "object") {
    if (
      valid(bytes, storage.reserveBytes) &&
      valid(bytes, storage.resumeBytes) &&
      storage.resumeBytes <= storage.reserveBytes
    )
      problems.push(
        "imageStorage.resumeBytes: must be greater than imageStorage.reserveBytes",
      );
    if (
      (value as HostConfiguration).imageBuilder === "factory" &&
      !storage.cachePath
    )
      problems.push(
        "imageStorage.cachePath: is required for the factory builder",
      );
  }
  if (problems.length === 0) {
    const configuration = value as HostConfiguration;
    try {
      createRegistry(configuration.providers, configuration.models);
    } catch (error) {
      problems.push(...(error as Error).message.split("\n"));
    }
  }
  return problems;
}

function authorizedRoles(platform: PlatformName): Check {
  const names: readonly string[] = roles[platform];
  return list(
    text((role) => names.includes(role), `is not one of ${names.join(", ")}`),
    { unique: (role) => role, nonEmpty: true },
  );
}

const sandboxCap = number(
  (cap) => Number.isSafeInteger(cap) && cap >= 0,
  "is not a whole number of agents",
);

const bytes = number(
  (value) => Number.isSafeInteger(value) && value > 0,
  "is not a positive whole number of bytes",
);
const storePath = text(
  (path) =>
    isAbsolute(path) && !path.includes("\0") && !path.split("/").includes(".."),
  "is not an absolute store path without parent traversal or NUL",
);

const percentage = number(
  (percent) => percent >= 0 && percent <= 100,
  "is not a percentage from 0 to 100",
);

function valid(check: Check, value: unknown): boolean {
  const problems: string[] = [];
  check(value, "", problems);
  return problems.length === 0;
}

function timer(milliseconds: number): boolean {
  return milliseconds > 0 && milliseconds <= 2 ** 31 - 1;
}

function field(path: string, name: string): string {
  return path === "" ? name : `${path}.${name}`;
}

function object(fields: Record<string, Check>, optional: string[] = []): Check {
  return (value, path, problems) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      problems.push(`${path || "the configuration"}: is not an object`);
      return;
    }
    for (const name of Object.keys(value))
      if (!Object.hasOwn(fields, name))
        problems.push(
          `${field(path, name)}: is not a host configuration field`,
        );
    for (const [name, check] of Object.entries(fields))
      if (!Object.hasOwn(value, name)) {
        if (!optional.includes(name))
          problems.push(`${field(path, name)}: is missing`);
      } else
        check(
          (value as Record<string, unknown>)[name],
          field(path, name),
          problems,
        );
  };
}

function record(
  check: (
    value: unknown,
    path: string,
    problems: string[],
    name: string,
  ) => void,
  key: (name: string) => string | null,
): Check {
  return (value, path, problems) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      problems.push(`${path}: is not an object`);
      return;
    }
    for (const [name, entry] of Object.entries(value)) {
      const problem = key(name);
      if (problem) problems.push(`${field(path, name)}: ${problem}`);
      else check(entry, field(path, name), problems, name);
    }
  };
}

function list(
  check: Check,
  {
    unique,
    nonEmpty = false,
  }: { unique?: (item: string) => string; nonEmpty?: boolean },
): Check {
  return (value, path, problems) => {
    if (!Array.isArray(value)) {
      problems.push(`${path}: is not a list`);
      return;
    }
    if (nonEmpty && value.length === 0) problems.push(`${path}: is empty`);
    const seen = new Set<string>();
    value.forEach((item, index) => {
      check(item, `${path}[${index}]`, problems);
      if (unique && typeof item === "string") {
        if (seen.has(unique(item)))
          problems.push(`${path}[${index}]: repeats ${JSON.stringify(item)}`);
        seen.add(unique(item));
      }
    });
  };
}

function text(
  valid: (value: string) => boolean = () => true,
  invalid = "",
): Check {
  return (value, path, problems) => {
    if (typeof value !== "string" || value.trim() === "")
      problems.push(`${path}: is not a non-empty string`);
    else if (!valid(value))
      problems.push(`${path}: ${JSON.stringify(value)} ${invalid}`);
  };
}

function nullable(check: Check): Check {
  return (value, path, problems) => {
    if (value !== null) check(value, path, problems);
  };
}

function number(valid: (value: number) => boolean, invalid: string): Check {
  return (value, path, problems) => {
    if (typeof value !== "number" || !Number.isFinite(value))
      problems.push(`${path}: is not a number`);
    else if (!valid(value)) problems.push(`${path}: ${value} ${invalid}`);
  };
}
