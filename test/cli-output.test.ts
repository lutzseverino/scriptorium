import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { requestsDirectory } from "../src/owner.ts";
import { resumeUsage } from "../src/resume.ts";
import { directory } from "./fakes.ts";

const cwd = new URL("..", import.meta.url);
const timeout = 10_000;

function configuration(t: TestContext, repositories?: string[]) {
  const root = directory(t);
  const path = join(root, "host.json");
  const state = join(root, "state");
  const valid = JSON.parse(
    readFileSync(
      new URL("fixtures/host-configuration/valid.json", import.meta.url),
      "utf8",
    ),
  );
  writeFileSync(
    path,
    JSON.stringify({
      ...valid,
      stateDirectory: state,
      ...(repositories && { repositories }),
    }),
  );
  return { path, state };
}

const repositories = Array.from(
  { length: 2400 },
  (_, index) => `acme/repo-${index}`,
);

function readSlowStatus(path: string, ...options: string[]) {
  // Start the delay after output arrives so startup time cannot hide backpressure.
  const result = spawnSync(
    "bash",
    [
      "-o",
      "pipefail",
      "-c",
      '"$@" | { IFS= read -r first; printf "%s\\n" "$first"; sleep 0.1; cat; }',
      "status-pipe",
      process.execPath,
      "src/main.ts",
      "status",
      path,
      ...options,
    ],
    { cwd, encoding: "utf8", timeout, maxBuffer: 2 * 1024 * 1024 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.ok(Buffer.byteLength(result.stdout) > 65_536);
  return result.stdout;
}

test("status JSON delivers every repository through a slow pipe reader", (t) => {
  const { path } = configuration(t, repositories);
  const stdout = readSlowStatus(path, "--json");
  assert.deepEqual(
    JSON.parse(stdout).coverage.repositories.map(
      ({ repository }: { repository: string }) => repository,
    ),
    repositories,
  );
});

test("status text delivers every repository and its final newline through a slow pipe reader", (t) => {
  const { path } = configuration(t, repositories);
  const stdout = readSlowStatus(path);
  for (const section of ["implement", "configuration", "pass"])
    assert.deepEqual(
      [
        ...stdout.matchAll(
          new RegExp(`^(acme/repo-\\d+): ${section}[ =]`, "gm"),
        ),
      ].map((match) => match[1]),
      repositories,
    );
  const lines = stdout.split("\n");
  assert.ok(lines.at(-2)?.startsWith("  problems="));
  assert.equal(lines.at(-1), "");
});

function resumeCli(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ["src/main.ts", "resume", ...args],
    {
      cwd,
      encoding: "utf8",
      timeout,
    },
  );
  assert.ifError(result.error);
  return result;
}

test("resume prints its complete confirmation and queues one request", (t) => {
  const { path, state } = configuration(t);
  const result = resumeCli(path, "codex");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const requests = readdirSync(requestsDirectory(state));
  assert.equal(requests.length, 1);
  const [id] = requests;
  assert.equal(
    result.stdout,
    `Queued resume request ${id} to lift codex's owner hold. The running factory applies it on its next pass, within 300 seconds of its current one, and logs "resume request ${id} applied".\n`,
  );
});

test("resume reports malformed and refused requests without queuing them", (t) => {
  const { path, state } = configuration(t);
  const malformed = resumeCli(path);
  assert.equal(malformed.status, 2);
  assert.equal(malformed.stdout, "");
  assert.equal(
    malformed.stderr,
    `resume needs the host configuration and a provider\nUsage: ${resumeUsage}\n`,
  );

  const refused = resumeCli(path, "codex", "--drain-threshold", "96");
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "");
  assert.equal(
    refused.stderr,
    "The resume request was not queued: the drain threshold can be raised only above its configured 90%, up to the 95% pause threshold\n",
  );
  assert.throws(() => readdirSync(requestsDirectory(state)), {
    code: "ENOENT",
  });
});

for (const command of ["status", "resume", "results"] as const)
  test(`${command} reports a closed stdout pipe and exits with an error`, async (t) => {
    const { path, state } = configuration(t);
    const args = {
      status: [path, "--json"],
      resume: [path, "codex"],
      results: ["--author", "factory[bot]"],
    }[command];
    const child = spawn(process.execPath, ["src/main.ts", command, ...args], {
      cwd,
      timeout,
    });
    const closed = once(child, "close");
    child.stdout.destroy();
    child.stdin.end(command === "results" ? "[]" : undefined);
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    assert.deepEqual(await closed, [1, null], stderr);
    assert.match(
      stderr,
      /^Could not write (the observation|the resume confirmation): write EPIPE\n$/,
    );
    if (command === "resume")
      assert.equal(readdirSync(requestsDirectory(state)).length, 1);
  });
