import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  pruneSandboxCache,
  retainSandboxImages,
} from "../src/image-retention.ts";
import {
  AGENT_LAYER_VERSION,
  buildSandboxImage,
  docker,
  sandboxBuilder,
  sandboxImageTag,
  stopSandboxes,
} from "../src/sandbox-image.ts";

let dockerAvailable = false;
try {
  execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
  dockerAvailable = true;
} catch {
  // Local package development can run without a Docker daemon; CI cannot.
}

test(
  "CI has Docker for the sandbox image contract tests",
  {
    skip: !process.env.CI,
  },
  () => {
    assert.ok(dockerAvailable, "CI must build and run the sandbox images");
  },
);

test(
  "an altered amd64 digest fails at Git's checksum and tags no image",
  { skip: !dockerAvailable, timeout: 900_000 },
  (t) => {
    const image = `factory-digest-mismatch:${randomUUID()}`;
    t.after(() => spawnSync("docker", ["image", "rm", "--force", image]));
    const layer = readFileSync(
      new URL("../src/agent-layer.Dockerfile", import.meta.url),
      "utf8",
    );
    const altered = layer.replace(
      /git_sha256_amd64=[0-9a-f]{64};/,
      `git_sha256_amd64=${"0".repeat(64)};`,
    );
    assert.notEqual(altered, layer, "the test alters the Git amd64 pin");
    const build = spawnSync(
      "docker",
      [
        "build",
        "--platform",
        "linux/amd64",
        "--progress",
        "plain",
        "--tag",
        image,
        "--build-arg",
        "TOOLCHAIN_IMAGE=debian:bookworm-slim",
        "--build-arg",
        "AGENT_UID=2345",
        "--build-arg",
        "AGENT_GID=3456",
        "-",
      ],
      {
        input: altered,
        encoding: "utf8",
        timeout: 840_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    assert.ifError(build.error);
    assert.notEqual(build.status, 0, "the image build must fail");
    assert.match(
      build.stdout + build.stderr,
      /\/tmp\/factory-tools\/git.tar.gz: FAILED/,
    );
    assert.match(
      build.stdout + build.stderr,
      /computed checksum did NOT match/,
    );
    const inspect = spawnSync("docker", ["image", "inspect", image], {
      encoding: "utf8",
    });
    assert.ifError(inspect.error);
    assert.notEqual(
      inspect.status,
      0,
      "the failed build must not tag an image",
    );
  },
);

// Asserts the image's provider policy as agent: Codex's apps stay off whatever
// the agent configures or passes, and agent can read but not change or replace
// either policy file.
function assertProviderPolicy(image: string): void {
  const asAgent = (script: string) =>
    execFileSync(
      "docker",
      ["run", "--rm", "--entrypoint", "sh", image, "-ec", script],
      { encoding: "utf8", timeout: 60_000 },
    );
  const assertPinned = (list: string) => {
    // Each row is the feature, its stage and its effective value.
    const values = new Map(
      list
        .split("\n")
        .map((row) => row.trim().split(/\s+/))
        .filter((columns) => columns.length >= 3)
        .map((columns) => [columns[0], columns.at(-1)]),
    );
    // A Codex pin that renames apps fails here instead of passing silently.
    assert.equal(values.get("apps"), "false", "Codex lists apps as false");
    for (const feature of ["enable_mcp_apps", "codex_apps_mcp_2026_07_28"])
      if (values.has(feature)) assert.equal(values.get(feature), "false");
  };
  const [defaults, overridden] = asAgent(
    "codex features list; echo ---; mkdir -p ~/.codex; " +
      "printf '%s\\n' '[features]' 'apps = true' 'enable_mcp_apps = true' " +
      "'codex_apps_mcp_2026_07_28 = true' > ~/.codex/config.toml; " +
      "codex -c features.apps=true --enable apps features list",
  ).split("\n---\n");
  assertPinned(defaults!);
  assertPinned(overridden!);
  // Under `sh -e` a command negated with `!` never stops the script, so each
  // refused change exits explicitly when it succeeds.
  asAgent(
    'refused() { if "$@" 2>/dev/null; then echo "agent could: $*" >&2; exit 1; fi; }; ' +
      'test "$(id -un)" = agent; ' +
      'test "$(ls -A /etc/codex)" = requirements.toml; ' +
      'test "$(ls -A /etc/claude-code)" = managed-settings.json; ' +
      "for path in /etc/codex/requirements.toml /etc/claude-code/managed-settings.json; do " +
      'test -r "$path"; test "$(stat -c %U:%G:%a "$path")" = root:root:644; ' +
      'test "$(stat -c %U:%G:%a "${path%/*}")" = root:root:755; ' +
      'refused sh -c \'echo >> "$1"\' sh "$path"; refused rm -f "$path"; ' +
      'refused mv "$path" "$path.moved"; refused mv "${path%/*}" "${path%/*}.moved"; done',
  );
  const settings = JSON.parse(
    asAgent("cat /etc/claude-code/managed-settings.json"),
  );
  assert.equal(settings.disableClaudeAiConnectors, true);
}

async function assertBundledGit(t: TestContext, image: string): Promise<void> {
  const cleanGit = 'env -i HOME="$HOME" PATH="$PATH" git';
  const cases = [
    [
      "git init uses shipped templates with the image environment",
      "git init repo",
    ],
    ["git init uses shipped templates without GIT_*", `${cleanGit} init repo`],
    [
      "local git clone uses shipped templates without GIT_*",
      `${cleanGit} init --bare source.git && ${cleanGit} clone ./source.git repo`,
    ],
  ] as const;
  const run = (script: string) => {
    return execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--entrypoint",
        "sh",
        image,
        "-ec",
        `test "$(id -un)" = agent
         test "$(command -v git)" = /opt/factory/git/bin/git
         cd "$(mktemp -d)"
         exec 2>&1
         ${script}`,
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
  };
  for (const [name, command] of cases) {
    await t.test(name, () =>
      assert.doesNotMatch(
        run(`
      ${command}
      for file in hooks/post-update.sample description info/exclude; do
        cmp "/opt/factory/git/share/git-core/templates/$file" "repo/.git/$file"
      done
    `),
        /templates not found/,
      ),
    );
  }
  await t.test("git init honors the caller's GIT_TEMPLATE_DIR", () =>
    assert.doesNotMatch(
      run(`
    mkdir custom
    echo caller > custom/marker
    GIT_TEMPLATE_DIR="$PWD/custom" git init repo
    cmp custom/marker repo/.git/marker
    test ! -e repo/.git/hooks/post-update.sample
  `),
      /templates not found/,
    ),
  );

  const bundledHelpers = (git: string) => `
    helpers=$(${git} --exec-path)
    test "$(readlink -f "$helpers")" = /opt/factory/git/libexec/git-core
    test -x "$helpers/git-remote-https"
  `;
  await t.test("git --exec-path finds bundled helpers without GIT_*", () => {
    run(bundledHelpers(cleanGit));
  });
  for (const [environment, git] of [
    ["without GIT_*", cleanGit],
    ["with the image environment", "git"],
  ] as const) {
    await t.test(
      `git ls-remote uses bundled HTTPS helpers ${environment}`,
      () => {
        assert.match(
          run(`
          ${bundledHelpers(git)}
          ${git} ls-remote https://github.com/lutzseverino/scriptorium.git HEAD
        `),
          /^[a-f0-9]{40}\tHEAD$/m,
        );
      },
    );
  }
  await t.test("git --exec-path honors the caller's GIT_EXEC_PATH", () => {
    run(`
      mkdir caller
      test "$(GIT_EXEC_PATH="$PWD/caller" git --exec-path)" = "$PWD/caller"
    `);
  });
  await t.test("git --exec-path honors the caller's --exec-path option", () => {
    run(`
      mkdir caller option
      test "$(GIT_EXEC_PATH="$PWD/caller" git --exec-path="$PWD/option" --exec-path)" = "$PWD/option"
    `);
  });
}

function assertProcessCensus(image: string): void {
  const output = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--entrypoint",
      "sh",
      image,
      "-ec",
      'test "$(id -un)" = agent; ps -axo pgid=,stat=',
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  const rows = output.trim().split("\n");
  for (const row of rows)
    assert.match(row, /^\s*[1-9]\d*\s+[A-Za-z][<NLsl+]*\s*$/);
}

// No init is supplied by docker run: the image must provide its production
// startup. The sleep override is only the negative control for the old layer.
function assertOrphanReaping(
  image: string,
  uid: number,
  gid: number,
  previousEntrypoint = false,
): void {
  const workspace = mkdtempSync(join(tmpdir(), "factory-reaping-"));
  chmodSync(workspace, 0o777);
  const container = `factory-reaping-${randomUUID()}`;
  const run = (args: string[]) =>
    execFileSync("docker", args, { encoding: "utf8", timeout: 30_000 }).trim();
  try {
    run([
      "run",
      "--detach",
      "--name",
      container,
      "--mount",
      `type=bind,src=${workspace},dst=/workspace`,
      ...(previousEntrypoint ? ["--entrypoint", "sleep"] : []),
      image,
      ...(previousEntrypoint ? ["infinity"] : []),
    ]);
    assert.equal(run(["exec", container, "pwd"]), "/home/agent");
    const output = run([
      "exec",
      "--workdir",
      "/workspace",
      container,
      "sh",
      "-ec",
      `
        test "$(id -un)" = agent
        test "$(id -u)" = ${uid}
        test "$(id -g)" = ${gid}
        test "$HOME" = /home/agent
        test -w "$HOME"
        test "$PWD" = /workspace
        for attempt in 1 2 3; do
          gate="/workspace/exit-$attempt"
          # The intermediate shell exits without waiting. Redirect all child
          # streams so command substitution cannot wait on an inherited pipe.
          pid=$(sh -c '
            (while [ ! -e "$1" ]; do sleep 0.05; done) </dev/null >/dev/null 2>&1 &
            echo $!
          ' sh "$gate")
          adopted=false
          for poll in $(seq 1 100); do
            if grep -Eq '^PPid:[[:space:]]+1$' "/proc/$pid/status"; then
              adopted=true
              break
            fi
            sleep 0.05
          done
          test "$adopted" = true
          if grep -Eq '^State:[[:space:]]+Z' "/proc/$pid/status"; then
            echo "orphan exited before adoption was observed" >&2
            exit 1
          fi
          : > "$gate"
          for poll in $(seq 1 100); do
            if [ ! -e "/proc/$pid" ]; then break; fi
            sleep 0.05
          done
          if [ -e "/proc/$pid" ]; then
            echo "orphan was not reaped" >&2
            cat "/proc/$pid/status" >&2
            exit 1
          fi
          echo "reaped orphan $attempt"
        done
        test "$(id -un)" = agent
        test "$HOME" = /home/agent
        test "$PWD" = /workspace
        printf 'still available\\n' > /workspace/available
      `,
    ]);
    assert.equal(output, "reaped orphan 1\nreaped orphan 2\nreaped orphan 3");
    assert.equal(
      readFileSync(join(workspace, "available"), "utf8"),
      "still available\n",
    );
    assert.equal(
      run(["inspect", "--format", "{{.State.Running}}", container]),
      "true",
    );
    assert.equal(run(["exec", container, "id", "-u"]), String(uid));
    // Tini forwards TERM to sleep and exits with its status, without Docker
    // needing to escalate to KILL (137) after the stop grace period.
    run(["stop", "--time", "5", container]);
    assert.equal(
      run(["inspect", "--format", "{{.State.ExitCode}}", container]),
      "143",
    );
  } finally {
    spawnSync("docker", ["rm", "--force", container]);
    rmSync(workspace, { recursive: true, force: true });
  }
}

// Asserts as agent that Codex finds its code-mode host, without which the
// factory's code-mode-only Codex models have no tools. Codex looks for the host
// beside its own resolved executable and reports code mode before the turn
// reaches the provider, so a provider on a dead loopback port needs no
// credentials; sed ends each run at `turn.started`.
function assertCodeModeHost(image: string): void {
  const asAgent = (script: string) =>
    execFileSync(
      "docker",
      ["run", "--rm", "--entrypoint", "sh", image, "-ec", script],
      { encoding: "utf8", timeout: 120_000 },
    );
  assert.match(
    asAgent(
      'codex=$(readlink -f "$(command -v codex)"); host="${codex%/*}/codex-code-mode-host"; ' +
        'test "$(stat -c "%F %U:%G:%a" "$host")" = "regular file root:root:755"; ' +
        '"$host" --help',
    ),
    /--listen/,
  );
  const startupMessages = (...flags: string[]) => {
    const events = asAgent(
      "timeout 60 codex exec --skip-git-repo-check --json -m gpt-6.1-sol " +
        "-c model_provider=probe -c 'model_providers.probe.name=\"probe\"' " +
        "-c 'model_providers.probe.base_url=\"http://127.0.0.1:9/v1\"' " +
        "-c 'model_providers.probe.wire_api=\"responses\"' " +
        "-c model_providers.probe.request_max_retries=0 " +
        `-c model_providers.probe.stream_max_retries=0 ${flags.join(" ")} ok ` +
        '</dev/null 2>/dev/null | sed \'/"type":"turn.started"/q\'',
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(events.at(-1)?.type, "turn.started");
    return events.map((event) => event.item?.message ?? event.message ?? "");
  };
  const unavailable = /Code Mode is unavailable/;
  const started = startupMessages();
  assert.equal(
    started.filter((message) => unavailable.test(message)).length,
    0,
    started.join("\n"),
  );
  // The control fails if Codex renames the message or the model stops being
  // code-mode-only, which would let the check above pass silently.
  assert.ok(
    startupMessages("-c features.code_mode_host=false").some((message) =>
      unavailable.test(message),
    ),
  );
}

test(
  "the factory layer runs its pinned tools as agent on a minimal Debian image without Node",
  {
    skip: !dockerAvailable,
    timeout: 900_000,
  },
  async (t) => {
    const image = await buildSandboxImage({
      dockerfile: "FROM debian:bookworm-slim\n",
      uid: 2345,
      gid: 3456,
    });
    t.after(() =>
      execFileSync("docker", ["image", "rm", image, `${image}-toolchain`]),
    );
    const output = execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--entrypoint",
        "sh",
        image,
        "-ec",
        'test "$(id -un)" = agent; test "$(id -u)" = 2345; test "$(id -g)" = 3456; ' +
          'test "$HOME" = /home/agent; test -w "$HOME"; ! command -v node; ' +
          "git --version; gh --version; claude --version; codex --version",
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    assert.match(output, /git version 2\.53\.0/);
    assert.match(output, /gh version 2\.102\.0/);
    assert.match(output, /2\.1\.287 \(Claude Code\)/);
    assert.match(output, /codex-cli 0\.172\.0/);
    await assertBundledGit(t, image);
    assertProcessCensus(image);
    await t.test(
      "production startup reaps repeated orphans on minimal Debian",
      () => {
        assertOrphanReaping(image, 2345, 3456);
      },
    );
    await t.test(
      "the previous sleep startup fails the orphan-reaping regression",
      () => {
        // Match the probe's stderr: the error message also quotes the script.
        assert.throws(() => assertOrphanReaping(image, 2345, 3456, true), {
          stderr: /^orphan was not reaped$/m,
        });
      },
    );
    assertProviderPolicy(image);
    assertCodeModeHost(image);
    const config = JSON.parse(
      execFileSync("docker", ["image", "inspect", image], {
        encoding: "utf8",
      }),
    )[0].Config;
    assert.equal(config.User, "agent");
    assert.equal(config.WorkingDir, "/home/agent");
    assert.deepEqual(config.Entrypoint, [
      "/usr/bin/tini",
      "--",
      "sleep",
      "infinity",
    ]);
    assert.equal(
      await buildSandboxImage({
        dockerfile: "FROM debian:bookworm-slim\n",
        uid: 2345,
        gid: 3456,
      }),
      image,
    );
  },
);

test(
  "a default build starts from a base image only the local daemon has",
  { skip: !dockerAvailable, timeout: 900_000 },
  async (t) => {
    const base = `factory-local-base:${randomUUID()}`;
    execFileSync("docker", ["pull", "--quiet", "debian:bookworm-slim"]);
    execFileSync("docker", ["tag", "debian:bookworm-slim", base]);
    const dockerfile = `FROM ${base}\n`;
    const image = sandboxImageTag(dockerfile, AGENT_LAYER_VERSION);
    t.after(() =>
      spawnSync("docker", ["image", "rm", image, `${image}-toolchain`, base]),
    );
    // The factory builder pulls base images itself, so it can't find one.
    await assert.rejects(
      buildSandboxImage({
        dockerfile,
        uid: 2345,
        gid: 3456,
        builder: "factory",
      }),
      /factory-local-base/,
    );
    assert.equal(
      await buildSandboxImage({ dockerfile, uid: 2345, gid: 3456 }),
      image,
    );
    assert.equal(
      execFileSync(
        "docker",
        ["run", "--rm", "--entrypoint", "id", image, "-u"],
        { encoding: "utf8", timeout: 60_000 },
      ).trim(),
      "2345",
    );
  },
);

test(
  "an opted-in host builds both images in the factory builder and prunes only its cache",
  { skip: !dockerAvailable, timeout: 900_000 },
  async (t) => {
    const dockerfile =
      'FROM debian:bookworm-slim\nLABEL factory.test.builder="factory"\n';
    const image = await buildSandboxImage({
      dockerfile,
      uid: 2345,
      gid: 3456,
      builder: "factory",
    });
    t.after(() =>
      execFileSync("docker", ["image", "rm", image, `${image}-toolchain`]),
    );
    assert.equal(
      execFileSync(
        "docker",
        ["run", "--rm", "--entrypoint", "sh", image, "-ec", "id -u; id -g"],
        { encoding: "utf8", timeout: 60_000 },
      ),
      "2345\n3456\n",
    );
    // The image the factory builder loaded is reused by either builder.
    for (const builder of ["factory", "daemon"] as const)
      assert.equal(
        await buildSandboxImage({ dockerfile, uid: 2345, gid: 3456, builder }),
        image,
      );
    // The build ran in the factory's own builder, whose cache is the only one
    // retention prunes; none of it is a day old yet, and a host back on the
    // daemon's builder prunes none of it.
    assert.match(
      execFileSync("docker", ["buildx", "inspect", sandboxBuilder], {
        encoding: "utf8",
      }),
      /Driver:\s+docker-container/,
    );
    const usage = () =>
      execFileSync("docker", ["buildx", "du", "--builder", sandboxBuilder], {
        encoding: "utf8",
      });
    assert.match(usage(), /^Total:\s+(?!0B\s*$)/m);
    const prune = (builder: "daemon" | "factory", hours: number) =>
      pruneSandboxCache((args) => docker(args), { builder, hours });
    assert.equal(await prune("factory", 24), null);
    const before = /^Total:.*$/m.exec(usage())?.[0];
    assert.equal(await prune("daemon", 1), null);
    assert.equal(/^Total:.*$/m.exec(usage())?.[0], before);
  },
);

for (const major of [24, 26]) {
  test(
    `the factory layer replaces node's UID 1000 and reuses its GID on node:${major}-bookworm`,
    {
      skip: !dockerAvailable,
      timeout: 900_000,
    },
    async (t) => {
      const image = await buildSandboxImage({
        // The toolchain's own policy files, which the factory layer replaces.
        dockerfile:
          `FROM node:${major}-bookworm\n` +
          "RUN mkdir -p /etc/codex /etc/claude-code/managed-settings.d && " +
          "printf '[features]\\napps = true\\n' > /etc/codex/requirements.toml && " +
          "echo '{' > /etc/claude-code/managed-settings.d/toolchain.json && " +
          "chown -R node /etc/codex /etc/claude-code\n" +
          "USER node\n",
        uid: 1000,
        gid: 1000,
      });
      t.after(() =>
        execFileSync("docker", ["image", "rm", image, `${image}-toolchain`]),
      );
      const output = execFileSync(
        "docker",
        [
          "run",
          "--rm",
          "--entrypoint",
          "sh",
          image,
          "-ec",
          'test "$(id -un)" = agent; test "$(id -u)" = 1000; test "$(id -g)" = 1000; ' +
            'test "$HOME" = /home/agent; test -w "$HOME"; ' +
            "git --version; gh --version; claude --version; codex --version; node --version",
        ],
        { encoding: "utf8", timeout: 60_000 },
      );
      assert.match(output, /git version 2\.53\.0/);
      assert.match(output, /gh version 2\.102\.0/);
      assert.match(output, /2\.1\.287 \(Claude Code\)/);
      assert.match(output, /codex-cli 0\.172\.0/);
      assert.match(output, new RegExp(`^v${major}\\.`, "m"));
      await assertBundledGit(t, image);
      assertProcessCensus(image);
      await t.test(
        `production startup reaps repeated orphans on Node ${major}`,
        () => {
          assertOrphanReaping(image, 1000, 1000);
        },
      );
      assertProviderPolicy(image);
      assertCodeModeHost(image);
    },
  );
}

test(
  "stopping the sandboxes removes every container of a sandbox image and no other",
  {
    skip: !dockerAvailable,
    timeout: 900_000,
  },
  async (t) => {
    const image = await buildSandboxImage({
      dockerfile: "FROM debian:bookworm-slim\n",
      uid: 2345,
      gid: 3456,
    });
    t.after(() =>
      execFileSync("docker", ["image", "rm", image, `${image}-toolchain`]),
    );
    const start = (args: string[]) =>
      execFileSync("docker", ["run", "--detach", ...args], {
        encoding: "utf8",
      }).trim();
    const sandbox = start([image]);
    const stopped = start([image]);
    execFileSync("docker", ["stop", "--time", "0", stopped]);
    const other = start([`${image}-toolchain`, "sleep", "infinity"]);
    try {
      stopSandboxes();
      const remaining = execFileSync(
        "docker",
        ["ps", "--all", "--quiet", "--no-trunc"],
        { encoding: "utf8" },
      ).split("\n");
      assert.equal(remaining.includes(sandbox), false);
      assert.equal(remaining.includes(stopped), false);
      assert.equal(remaining.includes(other), true);
    } finally {
      execFileSync("docker", ["rm", "--force", other]);
    }
  },
);

test(
  "retention removes an obsolete pair by its tags, keeping aliases and pairs containers use",
  { skip: !dockerAvailable, timeout: 300_000 },
  async (t) => {
    const run = (args: string[], input?: string) =>
      execFileSync("docker", args, { encoding: "utf8", input }).trim();
    const unique = randomUUID();
    const hash = (name: string) =>
      createHash("sha256").update(`${unique}${name}`).digest("hex");
    const pairs = {
      current: hash("current"),
      used: hash("used"),
      old: hash("old"),
    };
    const tags = Object.values(pairs).flatMap((pair) => [
      `factory-sandbox:${pair}`,
      `factory-sandbox:${pair}-toolchain`,
    ]);
    const alias = `factory-retention-alias:${unique}`;
    let container = "";
    t.after(() => {
      if (container) spawnSync("docker", ["rm", "--force", container]);
      spawnSync("docker", ["image", "rm", ...tags, alias]);
    });
    for (const tag of tags)
      run(
        ["build", "--quiet", "--tag", tag, "-"],
        `FROM debian:bookworm-slim\nLABEL factory.retention.test="${unique} ${tag}"\n`,
      );
    run(["tag", `factory-sandbox:${pairs.old}`, alias]);
    container = run(["create", `factory-sandbox:${pairs.used}`]);
    // Pairs other tests left keep their place as current ones.
    const others = run(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"])
      .split("\n")
      .filter(
        (tag) => tag.startsWith("factory-sandbox:") && !tags.includes(tag),
      );
    const before = run(["image", "inspect", "--format", "{{.Id}}", alias]);
    const result = await retainSandboxImages((args) => docker(args), {
      repositories: [],
      current: [`factory-sandbox:${pairs.current}`, ...others],
      running: [],
      obsoletePairs: 0,
    });
    assert.deepEqual(result, {
      removed: [
        `factory-sandbox:${pairs.old}`,
        `factory-sandbox:${pairs.old}-toolchain`,
      ],
      problems: [],
    });
    assert.equal(
      run(["image", "inspect", "--format", "{{.Id}}", alias]),
      before,
    );
    for (const pair of [pairs.current, pairs.used])
      run([
        "image",
        "inspect",
        `factory-sandbox:${pair}`,
        `factory-sandbox:${pair}-toolchain`,
      ]);
    // Without --force the daemon itself refuses an image a stopped container
    // uses, which guards a container created after retention's inventory.
    const refused = spawnSync(
      "docker",
      ["image", "rm", `factory-sandbox:${pairs.used}`],
      { encoding: "utf8" },
    );
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /must force|is using its referenced image/);
  },
);
