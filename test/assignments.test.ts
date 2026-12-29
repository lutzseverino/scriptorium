// Drives the real `scriptorium` command and its detached runners over real Git
// repositories, with a stand-in for the Codex CLI.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  effective,
  eligible,
  progressing,
} from "../src/assignments/schedule.ts";
import type { Assignment } from "../src/assignments/store.ts";

const scriptorium = fileURLToPath(
  new URL("../bin/scriptorium", import.meta.url),
);

// The last `do:` line of its prompt is what this worker does.
const worker = `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const resumed = args[1] === "resume";
if (resumed && args.includes("--no-subagents")) process.exit(2);
const prompt = readFileSync(0, "utf8");
appendFileSync(process.env.HOME + "/launches", JSON.stringify({ resumed, prompt, env: Object.keys(process.env) }) + "\\n");
if (!resumed) console.log(JSON.stringify({ type: "thread.started", thread_id: "session-1" }));
// Told nothing, it claims success without a change.
const action = prompt.match(/do: .*/g)?.at(-1).slice(4) ?? "say nothing";
const finish = (output) => writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ summary: "did it", commit: "feat: change", question: null, outcome: "completed", ...output }));
const [verb, name, ...content] = action.split(" ");
if (verb === "write") { writeFileSync(name, content.join(" ")); finish({}); }
if (verb === "ask") finish({ outcome: "needs_input", question: { text: "Which?", options: ["a", "b"], recommendation: "a" } });
if (verb === "say") finish({ summary: name });
if (verb === "sleep") { writeFileSync("started", ""); setTimeout(() => finish({}), 60000); }
if (verb === "fail") process.exit(1);
`;

const checksRun =
  spawnSync("bwrap", [
    "--ro-bind",
    "/",
    "/",
    "--proc",
    "/proc",
    "--unshare-net",
    "--unshare-pid",
    "true",
  ]).status === 0;
const needsSandbox = checksRun
  ? {}
  : { skip: "bubblewrap cannot create a sandbox here" };

const needsScopes =
  spawnSync("systemd-run", ["--user", "--scope", "--quiet", "true"]).status ===
  0
    ? {}
    : { skip: "no systemd user manager here" };

function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "scriptorium-test-"));
  const path = (name: string) => join(root, name);
  for (const name of ["bin", "home", "repository"]) mkdirSync(path(name));
  writeFileSync(path("bin/codex"), worker);
  chmodSync(path("bin/codex"), 0o755);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: path("repository"),
      encoding: "utf8",
    }).trim();
  writeFileSync(
    path("home/.gitconfig"),
    "[user]\n\tname = Test\n\temail = test@example.com\n",
  );
  git("init", "--quiet", "--initial-branch=main");
  writeFileSync(path("repository/base.txt"), "base\n");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--quiet",
    "-m",
    "base",
  );
  const environment = (session: string) => ({
    PATH: `${path("bin")}:${process.env.PATH}`,
    HOME: path("home"),
    SCRIPTORIUM_HOME: path("state"),
    SCRIPTORIUM_SESSION: session,
    GH_TOKEN: "secret",
  });
  const call = (session: string, args: string[], input = "") =>
    spawnSync(scriptorium, args, {
      cwd: root,
      input,
      encoding: "utf8",
      timeout: 30_000,
      env: environment(session),
    });
  const ok = (args: string[], input?: string, session = "one") => {
    const result = call(session, [...args, "--json"], input);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const refused = (args: string[], input?: string, session = "one") => {
    const result = call(session, args, input);
    assert.equal(result.status, 2, result.stdout);
    return result.stderr;
  };
  let keys = 0;
  const submission = (action: string, more: object = {}) =>
    JSON.stringify({
      version: 1,
      key: `key-${++keys}`,
      operation: "implement",
      title: "Change it",
      brief: `do: ${action}`,
      branch: `branch-${keys}`,
      check: "test -f good",
      ...more,
    });
  t.after(() => {
    for (const { assignment, root: owner } of ok(["status"]).running)
      if (assignment === owner)
        call("one", ["cancel", assignment, "--reason", "test ended"]);
    rmSync(root, { recursive: true, force: true });
  });
  return {
    path,
    environment,
    git,
    ok,
    refused,
    submission,
    submit: (input: string, ...args: string[]) =>
      ok(
        ["submit", "--local", path("repository"), "--input", "-", ...args],
        input,
      ),
    refuse: (input: string) =>
      refused(["submit", "--local", path("repository"), "--input", "-"], input),
    background: (args: string[]) =>
      promisify(execFile)(scriptorium, args, {
        cwd: root,
        env: environment("one"),
        timeout: 30_000,
      }).then(({ stdout }) => stdout),
    launches: () =>
      readFileSync(path("home/launches"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}

test(
  "a change is checked, returned on its branch and closed once",
  needsSandbox,
  (t) => {
    const w = world(t);
    const input = w.submission("write good yes");
    assert.equal(w.submit(input).assignment, "A1");
    const done = w.ok(["wait", "A1"]);
    assert.equal(done.state, "completed");
    assert.equal(done.checks, "passed");
    assert.equal(done.review, null);
    assert.equal(w.git("rev-parse", "branch-1"), done.head);
    assert.equal(w.git("show", "branch-1:good"), "yes");
    assert.equal(w.git("status", "--porcelain"), "");
    assert.equal(w.git("branch", "--show-current"), "main");
    // The worker learns neither who called nor any credential.
    for (const name of ["SCRIPTORIUM_SESSION", "GH_TOKEN"])
      assert.ok(!w.launches()[0].env.includes(name));

    assert.equal(w.submit(input).assignment, "A1");
    assert.match(
      w.refuse(JSON.stringify({ ...JSON.parse(input), brief: "other" })),
      /different content/,
    );
    assert.equal(w.launches().length, 1);

    w.ok(["note", "A1", "--text", "Chose yes"]);
    const replied = w.ok(["reply", "A1", "--closing", "--text", "Done"]);
    assert.equal(replied.closingReply, "unconfirmed");
    assert.equal(replied.pendingNotes.length, 1);
    assert.match(
      w.refused(["reply", "A1", "--closing", "--text", "Done"]),
      /already has its closing reply/,
    );
    assert.deepEqual(w.ok(["delivered"]).delivered, ["A1.R1"]);
    assert.deepEqual(w.ok(["delivered"]).delivered, []);
    const status = w.ok(["status"]);
    assert.deepEqual(status.needsAttention, []);
    assert.deepEqual(status.done[0].pendingNotes, []);
  },
);

test(
  "a question returns to the same worker with its answer, once",
  needsSandbox,
  (t) => {
    const w = world(t);
    w.submit(w.submission("ask"));
    const asked = w.ok(["wait", "A1"]);
    assert.equal(asked.next.reason, "needs_input");
    assert.equal(asked.question.recommendation, "a");
    assert.match(
      w.refused(["reply", "A1", "--closing", "--text", "Done"]),
      /unsettled/,
    );
    w.ok(["answer", "A1.Q1", "--text", "do: write good a"]);
    assert.match(
      w.refused(["answer", "A1.Q1", "--text", "again"]),
      /already answered/,
    );
    assert.equal(w.ok(["wait", "A1"]).state, "completed");
    assert.equal(w.launches()[1].resumed, true);

    w.ok(["resume", "A1", "--text", "do: write more b"]);
    const corrected = w.ok(["wait", "A1"]);
    assert.equal(w.git("show", "branch-1:more"), "b");
    assert.equal(
      w.git("rev-parse", "branch-1^"),
      corrected.attempts[1].revision,
    );
  },
);

test("two failed attempts stop for the owner", needsSandbox, (t) => {
  const w = world(t);
  w.submit(w.submission("write bad no"));
  const limited = w.ok(["wait", "A1"]);
  assert.equal(limited.attempts.length, 2);
  assert.equal(limited.next.reason, "attempt_limit");
  assert.equal(limited.question.recipient, "owner");
  assert.throws(() => w.git("rev-parse", "--verify", "--quiet", "branch-1"));
  w.ok(["answer", limited.question.id, "--text", "do: write good now"]);
  assert.equal(w.ok(["wait", "A1"]).checks, "passed");
});

test("a killed worker is recovered without a duplicate", async (t) => {
  const w = world(t);
  w.submit(
    w.submission("sleep", {
      operation: "run",
      branch: undefined,
      check: undefined,
    }),
  );
  // Read-only is enforced by the real Codex; the stand-in marks its start.
  while (!existsSync(w.path("repository/started")))
    await new Promise((resolve) => setTimeout(resolve, 50));
  const listed = execFileSync(
    "sh",
    [
      "-c",
      `grep -lzE '^HOME=${w.path("home")}$' /proc/[0-9]*/environ 2>/dev/null || true`,
    ],
    { encoding: "utf8" },
  );
  for (const line of listed.trim().split("\n"))
    try {
      process.kill(Number(line.split("/")[2]), "SIGKILL");
    } catch {
      // It was a process of the listing itself.
    }
  await new Promise((resolve) => setTimeout(resolve, 5200));
  assert.equal(w.ok(["status"]).needsAttention[0].state, "interrupted");
  w.ok(["resume", "A1"]);
  const recovered = w.ok(["wait", "A1"]);
  assert.equal(recovered.state, "completed");
  assert.equal(recovered.attempts.length, 1);
  assert.deepEqual(
    w.launches().map(({ resumed }) => resumed),
    [false, true],
  );
  w.ok(["resume", "A1", "--text", "do: sleep"]);
  const cancelled = w.ok(["cancel", "A1", "--reason", "enough"]);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.closingReply, "due");
});

test(
  "work under a root waits for dependencies and builds on results",
  needsSandbox,
  (t) => {
    const w = world(t);
    const outcome = {
      operation: "outcome",
      branch: undefined,
      check: undefined,
    };
    w.ok(["submit", "--input", "-"], w.submission("nothing", outcome));
    w.submit(w.submission("write good 1", { root: "A1", group: "g" }));
    w.submit(w.submission("write next 2", { root: "A1", base: "A2" }));
    // One wait for each of the two results.
    w.ok(["wait", "A1"]);
    const settled = w.ok(["wait", "A1"]);
    assert.equal(settled.next.reason, "closing_reply_due");
    assert.equal(w.git("show", "branch-3:good"), "1");

    w.ok(["hold", "g", "--reason", "frozen"]);
    w.submit(w.submission("write good 3", { root: "A1", group: "g" }));
    const held = w
      .ok(["status"])
      .needsAttention.find(
        (entry: { assignment: string }) => entry.assignment === "A4",
      );
    assert.equal(held.next.reason, "held");
    w.ok(["release", "g"]);
    assert.equal(w.ok(["wait", "A4"]).state, "completed");
  },
);

test("an outcome keeps its owner's question before any worker starts", (t) => {
  const w = world(t);
  w.submit(
    w.submission("plan", {
      operation: "outcome",
      branch: undefined,
      check: undefined,
    }),
  );
  w.ok(["ask", "A1", "--text", "Which report?"]);
  assert.match(w.refused(["ask", "A1", "--text", "Again?"]), /already/);
  assert.match(
    w.refused(["reply", "A1", "--closing", "--text", "done"]),
    /unsettled/,
  );
  const question = w.ok(["status"]).needsAttention[0].question;
  assert.equal(question.text, "Which report?");
  assert.equal(question.recipient, "owner");
  w.ok(["takeover", "A1", "--if-current", "1"], "", "two");
  assert.match(
    w.refused(["answer", question.id, "--text", "x"]),
    /another conversation/,
  );
  const answered = w.ok(["answer", question.id, "--text", "short"], "", "two");
  assert.equal(answered.questions[0].answer, "short");
  assert.equal(answered.next.reason, "no_work");
  assert.deepEqual(answered.attempts, []);
  assert.match(
    w.refused(["answer", question.id, "--text", "long"], "", "two"),
    /already/,
  );
});

test("a wake leaves a result actionable until judged, even across takeover", (t) => {
  const w = world(t);
  const run = {
    operation: "run",
    branch: undefined,
    check: undefined,
    root: "A1",
  };
  w.submit(
    w.submission("plan", { ...run, operation: "outcome", root: undefined }),
  );
  w.submit(w.submission("say hello", run));
  w.submit(w.submission("sleep", run));
  try {
    w.ok(["wait", "A1"]);
    assert.equal(w.ok(["status"]).needsAttention[0].next.reason, "result_due");
    w.ok(["takeover", "A1", "--if-current", "1"], "", "two");
    const handle = ["handled", "A2", "--if-current", "1"];
    assert.match(w.refused(handle), /another conversation/);
    w.ok(handle, "", "two");
    assert.deepEqual(w.ok(["status"]).needsAttention, []);
    w.ok(["resume", "A2", "--text", "do: say corrected"], "", "two");
    const corrected = w.ok(["wait", "A2"], "", "two");
    assert.equal(corrected.next.reason, "result_due");
    assert.match(w.refused(handle, "", "two"), /run 2/);
    w.ok(["handled", "A2", "--if-current", "2"], "", "two");
    assert.deepEqual(w.ok(["status"]).needsAttention, []);
  } finally {
    const session = w.ok(["show", "A1"]).yours ? "one" : "two";
    w.ok(["cancel", "A3", "--reason", "done"], "", session);
  }
});

test("takeover moves one root and shuts out its former conversation", (t) => {
  const w = world(t);
  const answer = { operation: "run", branch: undefined, check: undefined };
  w.submit(w.submission("say hello", answer));
  w.submit(w.submission("say other", answer));
  w.ok(["wait", "A1"]);
  w.ok(["wait", "A2"]);
  assert.match(
    w.refused(["reply", "A1", "--text", "x"], "", "two"),
    /belongs to another conversation \(session 1\)/,
  );
  assert.equal(
    w.ok(["takeover", "A1", "--if-current", "1"], "", "two").session,
    2,
  );
  assert.match(
    w.refused(["takeover", "A1", "--if-current", "1"], "", "three"),
    /session 2, not 1/,
  );
  assert.match(
    w.refused(["note", "A1", "--text", "x"]),
    /another conversation/,
  );
  assert.equal(w.ok(["show", "A2"]).yours, true);
});

test("the current conversation can amend an open root without changing its work or wait", async (t) => {
  const w = world(t);
  const outcome = {
    operation: "outcome",
    branch: undefined,
    check: undefined,
  };
  const input = w.submission("Export as CSV", outcome);
  const root = w.submit(input);
  assert.deepEqual(root.amendments, []);
  w.submit(
    w.submission("say ready", { ...outcome, operation: "run", root: "A1" }),
  );
  w.ok(["wait", "A2"]);
  const child = w.ok(["handled", "A2", "--if-current", "1"]);
  assert.equal(Object.hasOwn(child, "amendments"), false);
  w.ok(["note", "A1", "--text", "Tell the requester about the export"]);
  const expect = ["expect", "A1", "--until", "2099-01-01T00:00:00Z", "--text"];
  const before = w.ok([...expect, "CSV approved"]);

  const amend = ["amend", "A1", "--text"];
  assert.match(
    w.refused([...amend, "Use TSV"], "", "two"),
    /another conversation/,
  );
  assert.match(w.refused([...amend, "-"], " \n\t "), /amend needs --text/);
  assert.match(w.refused(["amend", "A2", "--text", "Use TSV"]), /not a root/);
  assert.deepEqual(w.ok([...amend, "Use TSV"]), {
    ...before,
    amendments: ["Use TSV"],
  });

  const replaced = w.ok([...expect, "TSV approved"]);
  assert.equal(replaced.outside.text, "TSV approved");
  assert.deepEqual(replaced.amendments, ["Use TSV"]);
  w.ok(["takeover", "A1", "--if-current", "1"], "", "two");
  assert.match(w.refused([...amend, "Keep TSV"]), /another conversation/);
  const amendments = ["Use TSV", "Use JSON\nInclude headers"];
  w.ok([...amend, "-"], amendments[1], "two");
  const waiting = w.ok(["status"], "", "two").waiting[0];
  assert.equal(waiting.brief, root.brief);
  assert.deepEqual(waiting.amendments, amendments);
  assert.deepEqual(waiting.outside, replaced.outside);

  w.ok(["expect", "A1", "--clear"], "", "two");
  const shown = w.ok(["show", "A1"], "", "two");
  assert.equal(shown.outside, null);
  assert.equal(shown.brief, root.brief);
  assert.deepEqual(shown.amendments, amendments);
  assert.deepEqual(shown.notes, before.notes);
  assert.equal(w.submit(input).assignment, "A1");
  assert.deepEqual(w.ok(["show", "A2"]), {
    ...child,
    session: 2,
    yours: false,
  });
  assert.equal(w.launches().length, 1);
  const plain = await w.background(["show", "A1"]);
  assert.ok(
    plain.includes(
      [
        "Brief",
        "  do: Export as CSV",
        "",
        "Amendments (later instructions override earlier conflicts)",
        "  1. Use TSV",
        "  2. Use JSON",
        "     Include headers",
      ].join("\n"),
    ),
    plain,
  );
  w.ok(["reply", "A1", "--closing", "--text", "Done"], "", "two");
  assert.match(w.refused([...amend, "Use CSV"], "", "two"), /open root/);
  assert.deepEqual(w.ok(["show", "A1"]).amendments, amendments);

  w.submit(w.submission("Export again", outcome));
  w.ok(["cancel", "A3", "--reason", "abandoned"]);
  assert.match(w.refused(["amend", "A3", "--text", "Use CSV"]), /open root/);
});

test("submissions that cannot run as asked are refused", (t) => {
  const w = world(t);
  assert.match(
    w.refuse(w.submission("x", { operation: "implement_and_review" })),
    /no review was requested or performed/,
  );
  assert.match(
    w.refuse(w.submission("x", { extra: 1 })),
    /unknown field extra/,
  );
  assert.match(
    w.refuse(w.submission("x", { branch: "main" })),
    /already exists/,
  );
  assert.match(w.refuse(w.submission("x", { check: undefined })), /no check/);
  writeFileSync(w.path("repository/base.txt"), "edited\n");
  assert.match(w.refuse(w.submission("x")), /uncommitted changes/);
});

test("a wait on a root returns each result once, even to concurrent waits", async (t) => {
  const w = world(t);
  const answer = { operation: "run", branch: undefined, check: undefined };
  w.ok(
    ["submit", "--input", "-"],
    w.submission("x", { ...answer, operation: "outcome" }),
  );
  w.submit(w.submission("say x", { ...answer, root: "A1" }));
  w.ok(["wait", "A2"], "", "observer");
  w.submit(w.submission("sleep", { ...answer, root: "A1" }));
  const states = (view: { work: { state: string }[] }) =>
    view.work.map(({ state }) => state);
  // Hold the write lock until both waits have read the same new result.
  const lock = new DatabaseSync(w.path("state/assignments.sqlite"));
  lock.exec("BEGIN IMMEDIATE");
  const waits = [1, 2].map(() => w.background(["wait", "A1", "--json"]));
  await delay(1500);
  lock.exec("COMMIT");
  lock.close();
  const first = await Promise.race(waits);
  assert.deepEqual(states(JSON.parse(first)), ["completed", "running"]);
  // The other has nothing new to return until the remaining work ends.
  await delay(1500);
  w.ok(["cancel", "A3", "--reason", "enough"]);
  const seen = (await Promise.all(waits)).map((output) =>
    states(JSON.parse(output)).at(1),
  );
  assert.deepEqual(seen.sort(), ["cancelled", "running"]);
});

test(
  "a run survives the scope of the conversation that started it",
  needsScopes,
  async (t) => {
    const w = world(t);
    const unit = `scriptorium-test-${process.pid}.scope`;
    const submitted = spawnSync(
      "systemd-run",
      [
        "--user",
        "--scope",
        "--quiet",
        `--unit=${unit}`,
        "sh",
        "-c",
        '"$0" submit --input - && sleep 1 && systemctl --user stop "$1"; sleep 20',
        scriptorium,
        unit,
      ],
      {
        input: w.submission("sleep", {
          operation: "run",
          branch: undefined,
          check: undefined,
        }),
        env: { ...process.env, ...w.environment("one") },
        timeout: 30_000,
      },
    );
    assert.equal(submitted.signal, "SIGTERM");
    // A run without a process only shows as interrupted after its start-up time.
    await delay(5500);
    assert.equal(w.ok(["show", "A1"]).state, "running");
  },
);

test("requests that would need each other are refused", (t) => {
  const w = world(t);
  const outcome = { operation: "outcome", branch: undefined, check: undefined };
  const answer = { ...outcome, operation: "run" };
  w.ok(["submit", "--input", "-"], w.submission("x", outcome));
  w.ok(["submit", "--input", "-"], w.submission("x", outcome));
  w.submit(w.submission("say x", { ...answer, root: "A1", dependsOn: ["A2"] }));
  assert.match(
    w.refuse(
      w.submission("say x", { ...answer, root: "A2", dependsOn: ["A1"] }),
    ),
    /A1 already needs A2/,
  );
  assert.equal(w.ok(["status"]).version, 1);
});

test("recovery waits for a worker slot", (t) => {
  const w = world(t);
  const answer = { operation: "run", branch: undefined, check: undefined };
  w.submit(w.submission("fail", answer));
  assert.equal(w.ok(["wait", "A1"]).next.reason, "worker_failed");
  w.submit(w.submission("sleep", answer));
  w.submit(w.submission("sleep", answer));
  w.ok(["resume", "A1"]);
  const status = w.ok(["status"]);
  assert.equal(status.running.length, 2);
  assert.equal(status.ready[0].assignment, "A1");
  w.ok(["cancel", "A2", "--reason", "make room"]);
  const again = w.ok(["wait", "A1"]);
  assert.equal(again.state, "completed");
  assert.equal(again.attempts.length, 1);
});

test(
  "installed packages reach the checks and never the branch",
  needsSandbox,
  (t) => {
    const w = world(t);
    writeFileSync(w.path("repository/.gitignore"), "node_modules/\n");
    w.git("add", ".");
    w.git(
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "ignore",
    );
    mkdirSync(w.path("repository/node_modules/tool"), { recursive: true });
    writeFileSync(w.path("repository/node_modules/tool/index.js"), "");
    w.submit(
      w.submission("write good yes", {
        check: "test -f node_modules/tool/index.js",
      }),
    );
    assert.equal(w.ok(["wait", "A1"]).checks, "passed");
    assert.equal(
      w.git("ls-tree", "-r", "--name-only", "branch-1"),
      ".gitignore\nbase.txt\ngood",
    );
  },
);

test("a prerequisite that lost its worker ends a wait elsewhere", () => {
  const entry = (id: number, more: object) =>
    ({
      id,
      operation: "run",
      root: null,
      dependsOn: [],
      group: null,
      hold: null,
      ...more,
    }) as unknown as Assignment;
  const first = entry(1, { state: "running" });
  const second = entry(2, { state: "accepted", dependsOn: [1] });
  const snapshot = { assignments: [first, second], holds: [] };
  assert.equal(
    progressing(snapshot, second, () => false),
    true,
  );
  assert.equal(
    progressing(snapshot, second, (each) => each.id === 1),
    false,
  );
});

test("urgency and priority reach a shared prerequisite, except through a hold", () => {
  const make = (id: number, more: Partial<Assignment>) =>
    ({
      id,
      title: String(id),
      operation: "run",
      state: "accepted",
      root: null,
      dependsOn: [],
      priority: "normal",
      group: null,
      hold: null,
      urgentSince: null,
      runs: [],
      createdAt: `2026-01-0${id}`,
      ...more,
    }) as unknown as Assignment;
  const assignments = [
    make(1, {}),
    make(2, { priority: "low" }),
    make(3, { dependsOn: [2] }),
    make(4, { dependsOn: [3], priority: "high", urgentSince: "2026-02-01" }),
  ];
  const order = () => eligible({ assignments, holds: [] }).map(({ id }) => id);
  assert.deepEqual(order(), [2, 1]);
  assert.deepEqual(effective({ assignments, holds: [] }, assignments[1]), {
    priority: "high",
    urgentSince: "2026-02-01",
  });
  assignments[3].hold = "later";
  assert.deepEqual(order(), [1, 2]);
});

test("an outside wait wakes on evidence or deadline and blocks closure", (t) => {
  const w = world(t);
  w.submit(
    w.submission("plan", {
      operation: "outcome",
      branch: undefined,
      check: undefined,
    }),
  );
  const expect = ["expect", "A1", "--text", "artifact published", "--until"];
  const file = w.path("artifact");
  w.ok([...expect, "2099-01-01T00:00:00Z", "--file", file]);
  assert.equal(w.ok(["status"]).waiting[0].outside.file, file);
  assert.match(
    w.refused(["reply", "A1", "--closing", "--text", "done"]),
    /outside/,
  );
  writeFileSync(file, "ready");
  assert.equal(w.ok(["wait", "A1"]).next.reason, "outside_met");
  w.ok([...expect, "2000-01-01T00:00:00Z"]);
  assert.equal(w.ok(["wait", "A1"]).next.reason, "outside_due");
  w.ok(["expect", "A1", "--clear"]);
  assert.equal(w.ok(["status"]).needsAttention[0].next.reason, "no_work");
});

test("quiet workers and cancelled prerequisites cannot trap wait", (t) => {
  const w = world(t);
  const run = { operation: "run", branch: undefined, check: undefined };
  w.submit(w.submission("sleep", run));
  writeFileSync(
    w.path("state/config.json"),
    JSON.stringify({ idleSeconds: 1 }),
  );
  const quiet = w.ok(["wait", "A1"]);
  assert.equal(quiet.next.reason, "stalled");
  assert.match(quiet.next.instruction, /since .*limit 1s/);
  w.submit(w.submission("say child", { ...run, dependsOn: ["A1"] }));
  w.ok(["cancel", "A1", "--reason", "done"]);
  assert.equal(w.ok(["wait", "A2"]).next.reason, "dependency_cancelled");
});
