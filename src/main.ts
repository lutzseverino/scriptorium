// The factory process: `node src/main.ts <host configuration>` serves every
// repository the host configuration lists until it is stopped, and
// `node src/main.ts resume <host configuration> <provider>` queues the owner's
// resume request for it. `status <host configuration> [--json]` reads the
// operational observations without serving repositories, and `watch <host
// configuration>` redraws them for a person until interrupted. `results --author
// <account>` reads terminal result facts from tracker comments on stdin.
import { join } from "node:path";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { connect, detectPlatform } from "@lutzseverino/postern";
import {
  hostGitEnvironment,
  localGitEnvironment,
  runCloneGit,
  type GitCommand,
} from "./git.ts";
import { tokenCommand } from "./github-token.ts";
import { createHost } from "./host.ts";
import { readHostConfiguration } from "./host-configuration.ts";
import { createImageStorage, observeImageStorage } from "./image-storage.ts";
import { createRegistry } from "./providers.ts";
import { pruneSandboxCache, retainSandboxImages } from "./image-retention.ts";
import { resume, resumeUsage } from "./resume.ts";
import { status, statusUsage } from "./status-command.ts";
import { terminalResults, terminalResultsUsage } from "./terminal-results.ts";
import { watch, watchUsage } from "./watch.ts";
import {
  buildSandboxImage,
  docker,
  removeContainer,
  stopSandboxes,
} from "./sandbox-image.ts";
import { runEntryPoint } from "./runner.ts";
import { captureRelease } from "./release-identity.ts";

const command = process.argv[2];
if (command === "watch") {
  const interrupt = new AbortController();
  // Keep handling signals until terminal restoration and output draining finish.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => interrupt.abort());
  let failed: Error | null = null;
  const outputFailed = (error: Error) => {
    failed ??= error;
    interrupt.abort();
  };
  process.stdout.on("error", outputFailed);
  let lastWrite: Promise<void> | undefined;
  const code = await watch(process.argv.slice(3), {
    now: () => new Date(),
    write: (text) => {
      if (!failed)
        lastWrite = new Promise((resolve) => {
          process.stdout.write(text, (error) => {
            if (error) outputFailed(error);
            resolve();
          });
        });
    },
    error: (line) => console.error(line),
    sleep: (milliseconds, signal) =>
      sleep(milliseconds, undefined, { signal }).catch(() => {}),
    interrupt: interrupt.signal,
    terminal: {
      isTTY: process.stdout.isTTY === true,
      columns: () => process.stdout.columns,
      rows: () => process.stdout.rows,
      onResize(listener) {
        process.stdout.on("resize", listener);
        return () => process.stdout.off("resize", listener);
      },
    },
    env: process.env,
  }).finally(() => lastWrite);
  if (failed)
    console.error(`Could not write the view: ${(failed as Error).message}`);
  process.exit(failed ? 1 : code);
}
if (command === "results" || command === "status" || command === "resume") {
  const args = process.argv.slice(3);
  let output = "";
  const ports = {
    now: () => new Date(),
    print(line: string) {
      output += `${line}\n`;
    },
    error: (line: string) => console.error(line),
  };
  let code;
  switch (command) {
    case "results":
      code = await terminalResults(args, {
        ...ports,
        async read() {
          const chunks: Buffer[] = [];
          for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
          return Buffer.concat(chunks).toString("utf8");
        },
      });
      break;
    case "status":
      code = await status(args, ports);
      break;
    case "resume":
      code = resume(args, ports);
      break;
  }
  if (output) {
    // Pipes can accept only part of a write before the reader makes room.
    // The callback reports write failures; the listener handles the event.
    process.stdout.on("error", () => {});
    const error = await new Promise<Error | null | undefined>((resolve) =>
      process.stdout.write(output, resolve),
    );
    if (error) {
      const subject =
        command === "resume" ? "the resume confirmation" : "the observation";
      console.error(`Could not write ${subject}: ${error.message}`);
      code = 1;
    }
  }
  process.exit(code);
}

const path = command;
if (process.argv.length !== 3) {
  console.error(
    `Usage: node src/main.ts <host configuration>\n   or: ${resumeUsage}\n   or: ${statusUsage}\n   or: ${watchUsage}\n   or: ${terminalResultsUsage}`,
  );
  process.exit(2);
}
// The process log. Every line reaches it through the host, which redacts it,
// apart from the host configuration's warnings, which hold no secret.
function log(line: string) {
  console.log(`${new Date().toISOString()} ${line}`);
}

let configuration;
try {
  configuration = readHostConfiguration(path, log);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

// Every Git the process starts, including Sandcastle's own calls in the run
// clones, never prompts and treats its Git directory as untrusted.
Object.assign(process.env, hostGitEnvironment(process.env));

const run = promisify(execFile);
const maxBuffer = 64 * 1024 * 1024;

// Git asks this helper for GitHub credentials, and it answers with the token
// in its environment, so the token is in no command line or Git config.
const credentialHelper =
  '!f() { test "$1" = get && echo username=x-access-token && echo "password=$FACTORY_GITHUB_TOKEN"; }; f';

const registry = createRegistry(configuration.providers, configuration.models);
const remoteUrl = (repository: string) =>
  `https://github.com/${repository}.git`;

const storage = createImageStorage(configuration.imageStorage, {
  observe: (paths) =>
    observeImageStorage(paths, { builder: configuration.imageBuilder }),
  reclaim: (pressure) =>
    pruneSandboxCache(docker, {
      builder: configuration.imageBuilder,
      hours: configuration.imageRetention.cacheMinimumAgeHours,
      maximumBytes: configuration.imageRetention.cacheMaximumBytes,
      minimumFreeBytes: pressure
        ? configuration.imageStorage?.resumeBytes
        : undefined,
    }),
  now: () => new Date(),
  statePath: join(configuration.stateDirectory, "image-storage.json"),
  checkCache:
    configuration.imageBuilder === "factory" &&
    configuration.imageRetention.cacheMaximumBytes !== undefined,
});

const release = await captureRelease(async (cwd) => {
  // Select the package's Git directory or gitfile with no ambient selectors.
  const { stdout } = await run(
    "git",
    ["--git-dir=.git", "rev-parse", "--verify", "HEAD^{commit}"],
    {
      cwd,
      env: {
        ...hostGitEnvironment({
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_NO_LAZY_FETCH: "1",
        }),
        GIT_ALLOW_PROTOCOL: "",
      },
      timeout: 1_000,
      killSignal: "SIGKILL",
    },
  );
  return stdout;
});

const host = createHost(configuration, registry, {
  release: release ?? undefined,
  connect,
  async git(token, cwd, args, options) {
    const execute: GitCommand = async (cwd, args, environment, input) => {
      const child = run(
        "git",
        [
          "-c",
          "credential.https://github.com.helper=",
          "-c",
          `credential.https://github.com.helper=${credentialHelper}`,
          ...args,
        ],
        {
          cwd,
          env: {
            ...(options?.local
              ? localGitEnvironment(process.env)
              : process.env),
            ...environment,
            FACTORY_GITHUB_TOKEN: token,
          },
          maxBuffer,
        },
      );
      child.child.stdin?.on("error", () => {});
      child.child.stdin?.end(input);
      return (await child).stdout;
    };
    return options?.runClone
      ? runCloneGit(execute, cwd, args)
      : execute(cwd, args);
  },
  // The token command of the repository's platform.
  async token(repository, permissions) {
    const { platform } = detectPlatform(remoteUrl(repository));
    const settings = configuration.platforms[platform];
    if (!settings)
      throw new Error(
        `the host configuration has no settings for ${repository}'s platform, ${platform}`,
      );
    return tokenCommand(settings.tokenCommand)(repository, permissions);
  },
  remoteUrl,
  buildImage: (dockerfile) =>
    buildSandboxImage({
      dockerfile,
      uid: process.getuid?.() ?? 1000,
      gid: process.getgid?.() ?? 1000,
      builder: configuration.imageBuilder,
      storage,
    }),
  imageStorageStatus: storage.status,
  retainImages: (current, running) =>
    retainSandboxImages((args) => docker(args), {
      repositories: configuration.repositories,
      current,
      running,
      obsoletePairs: configuration.imageRetention.obsoletePairs,
    }),
  pruneBuildCache: storage.maintain,
  readUsage: (provider) => registry.providers.get(provider)!.readUsage(),
  launch: (provider, request) =>
    registry.providers.get(provider)!.launch(request),
  stopSandboxes,
  ...(configuration.runner && {
    runnerToken: tokenCommand(configuration.runner.tokenCommand),
  }),
  runEntryPoint,
  removeContainer: (name) => removeContainer((args) => docker(args), name),
  now: () => new Date(),
  report: log,
});

// A restart doesn't drain: the process records its running runs as
// interrupted, so they launch again as the same attempts, removes their
// sandboxes and exits. Registered before any launch, this handler runs before
// Sandcastle's own, which would exit without those records.
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    host.report(`${signal} received; interrupting the running runs`);
    try {
      host.interrupt();
    } catch (error) {
      host.report(`the runs were not fully interrupted: ${error}`);
      process.exit(1);
    }
    process.exit(0);
  });

// Tokens are refreshed every minute, whether or not a pass is running, so a
// long pass or poll never lets a running sandbox's token expire.
(async () => {
  for (;;) {
    await sleep(60_000);
    await host.refreshTokens();
  }
})();

for (;;) {
  try {
    for (const decision of await host.tick())
      if (decision.kind !== "skip") host.report(JSON.stringify(decision));
  } catch (error) {
    host.report(`pass failed: ${error}`);
  }
  await sleep(configuration.pollSeconds * 1000);
}
