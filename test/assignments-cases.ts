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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  test as nodeTest,
  type TestContext,
  type TestFn,
  type TestOptions,
} from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dispatch } from "../src/assignments/dispatch.ts";
import {
  effective,
  eligible,
  progressing,
} from "../src/assignments/schedule.ts";
import { openStore, type Assignment } from "../src/assignments/store.ts";
import {
  limitReset,
  readReview,
  runProcesses,
} from "../src/assignments/worker.ts";

const cases: [string, TestOptions, TestFn][] = [];

function test(name: string, ...args: [TestFn] | [TestOptions, TestFn]) {
  cases.push(args.length === 1 ? [name, {}, args[0]] : [name, ...args]);
}

const shares = [1, 2, 3, 4] as const;

export function registerAssignmentCases(share: (typeof shares)[number]) {
  // Synchronous CLI calls block each process, so spread cases across files.
  for (const [index, args] of cases.entries())
    if (shares[index % shares.length] === share) nodeTest(...args);
}

const scriptorium = fileURLToPath(
  new URL("../bin/scriptorium", import.meta.url),
);

// The last `do:` line of its prompt is what this worker does.
const worker = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const resumed = args[1] === "resume";
if (resumed && args.includes("--no-subagents")) process.exit(2);
const prompt = readFileSync(0, "utf8");
const sandbox = args.filter((arg, i) => args[i - 1] === "-c" && !arg.startsWith("model_"));
appendFileSync(process.env.HOME + "/launches", JSON.stringify({ resumed, prompt, args, sandbox, env: Object.keys(process.env) }) + "\\n");
if (!resumed) console.log(JSON.stringify({ type: "thread.started", thread_id: "session-1" }));
const schema = JSON.parse(readFileSync(args[args.indexOf("--output-schema") + 1], "utf8"));
if (schema.properties.findings) {
  const { execFileSync } = require("node:child_process");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const [, base, head] = /Base: ([a-f0-9]+)\\nHead: ([a-f0-9]+)/.exec(prompt);
  const diff = readFileSync(/diff at (.+?)\\. Inspect/.exec(prompt)[1], "utf8");
  if (resumed || !args.includes("--no-subagents") || !args.includes('sandbox_mode="read-only"') ||
      git("rev-parse", "HEAD") !== head || git("status", "--porcelain") !== "" ||
      diff.trim() !== git("diff", "--binary", base, head, "--")) process.exit(2);
  const path = process.env.HOME + "/review-action";
  const action = existsSync(path) ? readFileSync(path, "utf8") : "clear";
  const log = /Read (.+?checks\\.log) for the full output/.exec(prompt);
  if (log ? readFileSync(log[1], "utf8").trim() !== "review evidence" :
      !prompt.includes("No check command was supplied.")) process.exit(3);
  if (action === "missing") process.exit(0);
  const faulty = action === "fault" || action === "incomplete";
  writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({
    base, head: action === "stale" ? base : head,
    design: action === "undesigned" ? "" : "design summary",
    summary: "review summary",
    findings: faulty ? [{
      requirement: "return receipts",
      reproduce: "do: write good fixed",
      expected: action === "incomplete" ? "" : "a receipt",
    }] : [],
  }));
  if (action === "sleep") setTimeout(() => {}, 60000);
  else process.exit(action === "failed-exit" ? 1 : 0);
  return;
}
// Told nothing, it claims success without a change.
const action = prompt.includes("conflict markers")
  ? "write good both"
  : (prompt.match(/do: .*/g)?.at(-1).slice(4) ?? "say nothing");
const record = { summary: "Good was missing.", evidence: "The tests pass.", risk: "Revert it.", review: null, issue: null };
if (prompt.includes("fresh reviewer")) record.review = "It asked for receipts, now added.";
const finish = (output) => writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ summary: "did it", commit: "feat: change", record, question: null, outcome: "completed", ...output }));
const [verb, name, ...content] = action.split(" ");
if (verb === "write") { writeFileSync(name, content.join(" ")); finish({}); }
if (verb === "untold") { writeFileSync(name, "yes"); finish({ record: null }); }
if (verb === "leak") { writeFileSync(name, "yes"); finish({ record: { ...record, evidence: "See " + process.env.HOME + "/notes" } }); }
if (verb === "ask") finish({ outcome: "needs_input", question: { text: "Which?", options: ["a", "b"], recommendation: "a" } });
if (verb === "say") finish({ summary: name });
if (verb === "sleep") { writeFileSync("started", ""); setTimeout(() => finish({}), 60000); }
if (verb === "fail") process.exit(1);
`;

// Writes through the shell it is given, as Claude Code does.
const claude = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
const say = (event) => console.log(JSON.stringify(event));
appendFileSync(process.env.HOME + "/launches", JSON.stringify({ prompt, args }) + "\\n");
say({ type: "system", subtype: "init", session_id: "claude-1" });
if (existsSync(process.env.HOME + "/limited")) {
  say({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Date.now() / 1000 + 3600 } });
  say({ type: "result", is_error: true, result: "You've hit your session limit" });
  process.exit(1);
}
const shell = (command) => spawnSync(process.env.CLAUDE_CODE_SHELL_PREFIX, [command], { encoding: "utf8" });
const wrote = shell("printf yes > good");
const outside = shell("echo no > " + process.env.HOME + "/outside");
const online = shell("node -e 'process.exit(Object.keys(os.networkInterfaces()).length > 1 ? 0 : 1)'");
const service = shell("test -e /run/user || test -e /run/systemd");
const summary = [wrote, outside, online, service].map(({ status }) => status === 0).join(" ");
say({ type: "result", is_error: false, structured_output: { outcome: "completed", summary, commit: "feat: change", question: null } });
`;

// GitHub, as far as `gh` shows it. The file `gh` in HOME says what it knows.
const github = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.HOME + "/gh-calls", JSON.stringify(args) + "\\n");
const { down, required, checks = [], state = "OPEN", steps = 3, stale } = JSON.parse(readFileSync(process.env.HOME + "/gh", "utf8"));
const say = (value) => console.log(typeof value === "string" ? value : JSON.stringify(value));
const fail = (text) => { console.error(text); process.exit(1); };
const [noun, verb] = args;
if (down === noun) fail("HTTP 503");
if (down === "account") fail("not signed in");
if (noun === "pr" && verb === "create") say("https://github.com/o/r/pull/7");
if (noun === "pr" && verb === "view") say({ state, statusCheckRollup: checks, headRefOid: stale ? "older" : require("node:child_process").execFileSync("git", ["ls-remote", "origin", "refs/heads/scriptorium/a*"], { encoding: "utf8" }).trim().split("\\n").sort((a, b) => a.split("/a")[1] - b.split("/a")[1]).at(-1).split("\\t")[0] });
if (noun === "run") say("the log says why");
if (noun === "api" && verb.includes("/jobs/")) say(String(steps));
if (noun === "api" && verb.includes("/rules/")) {
  if (!required) fail("Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)");
  say([{ type: "deletion" }, { type: "required_status_checks", parameters: { required_status_checks: required.map((context) => ({ context })) } }]);
}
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
  writeFileSync(path("bin/claude"), claude);
  for (const name of ["codex", "claude"]) chmodSync(path(`bin/${name}`), 0o755);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: path("repository"),
      encoding: "utf8",
      env: { ...process.env, HOME: path("home") },
    }).trim();
  writeFileSync(
    path("home/.gitconfig"),
    "[user]\n\tname = Test\n\temail = test@example.com\n",
  );
  git("init", "--quiet", "--initial-branch=main");
  writeFileSync(path("repository/base.txt"), "base\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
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
  const plain = (args: string[]) => {
    const result = call("one", args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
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
    plain,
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

test("two failed attempts stop for the submitter", needsSandbox, (t) => {
  const w = world(t);
  w.submit(w.submission("write bad no"));
  const stopped = w.ok(["wait", "A1"]);
  assert.equal(stopped.attempts.length, 2);
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.next.reason, "checks_failed");
  assert.equal(stopped.question, null);
  assert.throws(() => w.git("rev-parse", "--verify", "--quiet", "branch-1"));
  w.ok(["resume", "A1", "--text", "do: write good now"]);
  assert.equal(w.ok(["wait", "A1"]).checks, "passed");
  assert.match(w.launches().at(-1).prompt, /failed on your change/);
});

test("a plain resume reruns only a failed check", needsSandbox, (t) => {
  const w = world(t);
  // The check sees the host read-only, except for a private /tmp.
  const outside = mkdtempSync("/var/tmp/scriptorium-test-");
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const check = `test -f ${join(outside, "ready")}`;
  w.submit(w.submission("write good yes", { check }));
  assert.equal(w.ok(["wait", "A1"]).next.reason, "checks_failed");
  const launched = w.launches().length;
  writeFileSync(join(outside, "ready"), "");
  w.ok(["resume", "A1"]);
  assert.equal(w.ok(["wait", "A1"]).checks, "passed");
  assert.equal(w.launches().length, launched);
  assert.equal(w.git("show", "branch-1:good"), "yes");
});

test("a review waits for its check to pass", needsSandbox, (t) => {
  const w = world(t);
  // The check sees the host read-only, except for a private /tmp.
  const outside = mkdtempSync("/var/tmp/scriptorium-test-");
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  w.git("commit", "--quiet", "--allow-empty", "-m", "change");
  w.submit(
    w.submission("review", {
      operation: "review",
      branch: undefined,
      base: w.git("rev-parse", "HEAD^"),
      head: w.git("rev-parse", "HEAD"),
      check: `test -f ${join(outside, "ready")} && echo review evidence`,
    }),
  );
  const stopped = w.ok(["wait", "A1"]);
  assert.equal(stopped.next.reason, "checks_failed");
  assert.equal(stopped.review, null);
  assert.equal(existsSync(w.path("home/launches")), false);
  writeFileSync(join(outside, "ready"), "");
  w.ok(["resume", "A1"]);
  assert.deepEqual(w.ok(["wait", "A1"]).review.findings, []);
  assert.equal(w.launches().length, 1);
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
  for (const { sandbox } of w.launches())
    assert.deepEqual(sandbox, ['sandbox_mode="read-only"']);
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
    w.submit(
      w.submission("write next 2", {
        root: "A1",
        base: "A2",
        operation: "implement_and_review",
        check: "test -f good && echo review evidence",
      }),
    );
    // One wait for each of the two results.
    w.ok(["wait", "A1"]);
    const settled = w.ok(["wait", "A1"]);
    assert.equal(settled.next.reason, "closing_reply_due");
    assert.equal(w.git("show", "branch-3:good"), "1");
    const reviewed = w.ok(["show", "A3"]).review;
    assert.deepEqual(reviewed.findings, []);
    w.ok(["resume", "A2", "--text", "do: write good amended"]);
    w.ok(["wait", "A2"]);
    assert.deepEqual(w.ok(["show", "A3"]).review, reviewed);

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

test("plain show separates pending and delivered notes in their original order", (t) => {
  const w = world(t);
  w.ok(
    ["submit", "--input", "-"],
    w.submission("plan", {
      operation: "outcome",
      branch: undefined,
      check: undefined,
    }),
  );
  w.ok(["note", "A1", "--text", "First delivered decision"]);
  w.ok(["note", "A1", "--text", "Second delivered decision"]);
  w.ok(["reply", "A1", "--text", "Delivered both decisions"]);
  w.ok(["delivered", "A1"]);
  w.ok(["note", "A1", "--text", "First pending decision"]);
  w.ok(["note", "A1", "--text", "Second pending decision"]);

  assert.match(
    w.plain(["show", "A1"]),
    /^Tell the requester\n {2}First pending decision\n {2}Second pending decision\n\nDelivered notes\n {2}First delivered decision\n {2}Second delivered decision$/m,
  );
  assert.doesNotMatch(
    w.plain(["reply", "A1", "--text", "Cover both pending decisions"]),
    /^Delivered notes$|delivered decision/m,
  );
});

test("plain show omits empty note sections", (t) => {
  const w = world(t);
  w.ok(
    ["submit", "--input", "-"],
    w.submission("plan", {
      operation: "outcome",
      branch: undefined,
      check: undefined,
    }),
  );
  assert.doesNotMatch(
    w.plain(["show", "A1"]),
    /^(Tell the requester|Delivered notes)$/m,
  );

  w.ok(["note", "A1", "--text", "Saved decision"]);
  const pending = w.plain(["show", "A1"]);
  assert.match(pending, /^Tell the requester\n {2}Saved decision$/m);
  assert.doesNotMatch(pending, /^Delivered notes$/m);

  w.ok(["reply", "A1", "--text", "Sent the decision"]);
  w.ok(["delivered", "A1"]);
  const delivered = w.plain(["show", "A1"]);
  assert.match(delivered, /^Delivered notes\n {2}Saved decision$/m);
  assert.doesNotMatch(delivered, /^Tell the requester$/m);
});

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
    assert.equal(corrected.review, null);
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

test("submissions that cannot run as asked are refused", (t) => {
  const w = world(t);
  assert.match(
    w.refuse(w.submission("x", { operation: "review", branch: undefined })),
    /explicit committed base and head/,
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

test("review output requires the exact pair and actionable findings", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "scriptorium-review-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const pair = { base: "a".repeat(40), head: "b".repeat(40) };
  const output = join(directory, "output.json");
  assert.equal(readReview(directory, pair), null);
  const review = {
    ...pair,
    summary: "Export them directly\n\nA receipt is missing",
    findings: [
      {
        requirement: "return receipts",
        reproduce: "Export an order",
        expected: "A receipt",
      },
    ],
  };
  const written = {
    ...review,
    design: "Export them directly",
    summary: "A receipt is missing",
  };
  writeFileSync(output, JSON.stringify(written));
  assert.deepEqual(readReview(directory, pair), review);
  assert.equal(readReview(directory, { ...pair, base: "c".repeat(40) }), null);
  assert.equal(readReview(directory, { ...pair, head: "c".repeat(40) }), null);
  for (const invalid of [
    { design: " " },
    { findings: [{ ...review.findings[0], expected: " " }] },
  ]) {
    writeFileSync(output, JSON.stringify({ ...written, ...invalid }));
    assert.equal(readReview(directory, pair), null);
  }
  writeFileSync(output, JSON.stringify({ ...written, findings: [] }));
  assert.deepEqual(readReview(directory, pair), { ...review, findings: [] });
});

test("a standalone review advises once, and a clarification starts a fresh one", (t) => {
  const w = world(t);
  writeFileSync(w.path("home/review-action"), "fault");
  w.submit(
    w.submission("unused", {
      operation: "review",
      branch: undefined,
      check: undefined,
      base: "HEAD",
      head: "HEAD",
    }),
  );
  const first = w.ok(["wait", "A1"]);
  assert.equal(first.review.findings.length, 1);
  assert.match(first.next.instruction, /^Weigh the review/);

  writeFileSync(w.path("home/review-action"), "missing");
  w.ok(["resume", "A1", "--text", "Clarify the receipt requirement"]);
  const pending = w.ok(["wait", "A1"]);
  assert.equal(pending.next.reason, "review_pending");
  assert.equal(pending.review, null);

  writeFileSync(w.path("home/review-action"), "clear");
  w.ok(["resume", "A1", "--text", "Confirm the current brief"]);
  assert.deepEqual(w.ok(["wait", "A1"]).review.findings, []);
  const { prompt } = w.launches().at(-1);
  assert.match(prompt, /Confirm the current brief/);
  // It judges afresh, without the earlier reviewer's findings.
  assert.doesNotMatch(prompt, /return receipts/);
});

test(
  "standalone review pins commits, serves the advice and preserves the checkout",
  needsSandbox,
  (t) => {
    const w = world(t);
    const base = w.git("rev-parse", "HEAD");
    w.git("branch", "comparison", base);
    writeFileSync(w.path("repository/base.txt"), "committed head\n");
    w.git("commit", "-am", "change");
    const head = w.git("rev-parse", "HEAD");
    w.git("branch", "candidate", head);
    writeFileSync(w.path("repository/base.txt"), "dirty checkout\n");
    writeFileSync(w.path("home/review-action"), "fault");
    w.submit(
      w.submission("unused", {
        operation: "review",
        branch: undefined,
        check:
          "test -f base.txt && touch check-artifact && echo review evidence",
        base: "comparison",
        head: "candidate",
        intent: "Extra acceptance criterion",
        references: ["receipt guide"],
      }),
    );
    const done = w.ok(["wait", "A1"]);
    assert.equal(done.state, "completed");
    assert.equal(done.failedAttempts, 0);
    assert.equal(done.checks, "passed");
    assert.deepEqual(done.review, {
      base,
      head,
      summary: "design summary\n\nreview summary",
      findings: [
        {
          requirement: "return receipts",
          reproduce: "do: write good fixed",
          expected: "a receipt",
        },
      ],
    });
    assert.match(
      w.plain(["show", "A1"]),
      /Failed requirement: return receipts/,
    );
    assert.match(
      w.launches()[0].prompt,
      /Extra acceptance criterion[\s\S]*receipt guide/,
    );
    assert.equal(w.git("rev-parse", "HEAD"), head);
    assert.equal(
      readFileSync(w.path("repository/base.txt"), "utf8"),
      "dirty checkout\n",
    );
    for (const [ref, moved, pinned] of [
      ["comparison", head, base],
      ["candidate", base, head],
    ]) {
      w.git("branch", "-f", ref, moved);
      assert.deepEqual(w.ok(["show", "A1"]).review, done.review);
      w.git("branch", "-D", ref);
      assert.deepEqual(w.ok(["show", "A1"]).review, done.review);
      w.git("branch", ref, pinned);
    }
  },
);

test(
  "combined review recovers only the reviewer and discards invalid and interrupted output",
  needsSandbox,
  async (t) => {
    const w = world(t);
    writeFileSync(w.path("home/review-action"), "sleep");
    w.submit(
      w.submission("ask", {
        operation: "implement_and_review",
        intent: "Initial intent",
        check: "test -f good && echo review evidence",
      }),
    );
    const asked = w.ok(["wait", "A1"]);
    w.ok([
      "answer",
      asked.question.id,
      "--text",
      "Clarification\ndo: write good first",
    ]);
    const db = openStore(w.path("state"));
    t.after(() => db.close());
    const run = db.read().assignments[0].runs.at(-1)!;
    const output = w.path(
      `state/runs/A1/${run.number}/reviews/${run.token}/output.json`,
    );
    for (let tries = 0; !existsSync(output) && tries < 200; tries++)
      await delay(50);
    assert.ok(existsSync(output));
    const testedHead = db.read().assignments[0].head;
    assert.ok(testedHead);
    for (const pid of runProcesses(run.token)) process.kill(pid, "SIGKILL");
    for (let tries = 0; runProcesses(run.token).length && tries < 100; tries++)
      await delay(50);
    for (const invalid of [
      "missing",
      "stale",
      "incomplete",
      "undesigned",
      "failed-exit",
    ]) {
      writeFileSync(w.path("home/review-action"), invalid);
      w.ok(["resume", "A1"]);
      const pending = w.ok(["wait", "A1"]);
      assert.equal(pending.next.reason, "review_pending");
      assert.equal(pending.reviewPending, true);
      assert.equal(pending.review, null);
      assert.equal(pending.failedAttempts, 0);
      assert.equal(pending.head, testedHead);
      assert.equal(pending.attempts.length, run.number);
      assert.equal(w.git("branch", "--list", "branch-1"), "");
    }
    writeFileSync(w.path("home/review-action"), "clear");
    const retries = w.launches();
    assert.equal(retries.length, 8);
    for (const { sandbox } of retries.slice(2))
      assert.deepEqual(sandbox, ['sandbox_mode="read-only"']);
    w.ok(["resume", "A1", "--text", "Correction\ndo: write good corrected"]);
    const done = w.ok(["wait", "A1"]);
    assert.equal(done.state, "completed");
    assert.equal(done.review.head, done.head);
    assert.equal(done.review.base, done.base);
    assert.deepEqual(done.review.findings, []);
    assert.equal(w.git("rev-parse", "branch-1"), done.head);
    const launches = w.launches();
    assert.notEqual(done.head, testedHead);
    assert.equal(w.git("rev-parse", "branch-1^"), testedHead);
    assert.equal(w.git("show", "branch-1^:good"), "first");
    assert.equal(w.git("show", "branch-1:good"), "corrected");
    assert.equal(done.failedAttempts, 0);
    assert.equal(launches.length, 10);
    for (const { sandbox } of [launches[0], launches[1], launches.at(-2)])
      assert.deepEqual(sandbox, [
        "features.network_proxy=true",
        'default_permissions="worker"',
        'permissions.worker={extends=":workspace",filesystem={":workspace_roots"={".agents"="write"}},network={enabled=true,allow_local_binding=true}}',
      ]);
    assert.match(launches.at(-2).prompt, /do: write good corrected/);
    assert.deepEqual(
      launches.map(({ resumed }) => resumed),
      [false, true, false, false, false, false, false, false, true, false],
    );
    assert.match(
      launches.at(-1).prompt,
      /Initial intent[\s\S]*Clarification[\s\S]*do: write good corrected/,
    );
    assert.match(launches.at(-1).prompt, /It passed\. Read/);
    w.git("merge", "--ff-only", "branch-1");
    assert.deepEqual(w.ok(["show", "A1"]).review, done.review);
    w.git("branch", "-f", "branch-1", done.base);
    assert.deepEqual(w.ok(["show", "A1"]).review, done.review);
    w.git("branch", "-D", "branch-1");
    assert.deepEqual(w.ok(["show", "A1"]).review, done.review);
  },
);

test(
  "a correction after a combined review repeats the check without another review",
  needsSandbox,
  (t) => {
    const w = world(t);
    const base = w.git("rev-parse", "HEAD");
    writeFileSync(w.path("home/review-action"), "fault");
    w.submit(
      w.submission("write good initial", {
        operation: "implement_and_review",
        check: "test -f good && echo review evidence",
      }),
    );
    const advised = w.ok(["wait", "A1"]);
    assert.equal(advised.state, "completed");
    assert.equal(advised.checks, "passed");
    assert.equal(advised.failedAttempts, 0);
    assert.equal(advised.attempts.length, 1);
    assert.equal(advised.attempts[0].outcome, "completed");
    assert.equal(w.launches().length, 2);
    assert.equal(w.git("rev-parse", "branch-1"), advised.head);
    assert.equal(w.git("show", "branch-1:good"), "initial");
    assert.deepEqual(advised.review, {
      base,
      head: advised.head,
      summary: "design summary\n\nreview summary",
      findings: [
        {
          requirement: "return receipts",
          reproduce: "do: write good fixed",
          expected: "a receipt",
        },
      ],
    });
    assert.deepEqual(w.ok(["show", "A1"]).review, advised.review);
    assert.match(advised.next.instruction, /^Weigh the review/);
    w.ok(["resume", "A1", "--text", "do: write good final"]);
    const done = w.ok(["wait", "A1"]);
    assert.equal(done.state, "completed");
    assert.equal(done.checks, "passed");
    assert.equal(done.head, w.git("rev-parse", "branch-1"));
    assert.equal(w.git("show", "branch-1:good"), "final");
    assert.equal(w.git("rev-parse", "branch-1^"), advised.head);
    // The advice still names the commits it was about.
    assert.deepEqual(done.review, advised.review);
    assert.doesNotMatch(done.next.instruction, /Weigh the review/);
    const launches = w.launches();
    assert.equal(launches.length, 3);
    assert.equal(launches[2].resumed, true);
  },
);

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
    w.git("commit", "-qm", "ignore");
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

// These tests exercise the detached runner with fixture commands on a
// temporary checkout. The real bubblewrap contract has its own coverage.
function reclamationWorld(t: TestContext) {
  const w = world(t);
  writeFileSync(
    w.path("bin/bwrap"),
    `#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  if [ "$1" = "--chdir" ]; then shift; cd "$1" || exit; fi
  shift
done
shift
exec "$@"
`,
    { mode: 0o755 },
  );
  mkdirSync(w.path("repository/node_modules"));
  writeFileSync(w.path("repository/node_modules/tool"), "package");
  writeFileSync(w.path("repository/.git/info/exclude"), "node_modules/\n");
  return w;
}

test("closing a request reclaims combined and cancelled dependencies after correction", (t) => {
  const w = reclamationWorld(t);
  w.submit(
    w.submission("say root", {
      operation: "outcome",
      branch: undefined,
      check: undefined,
    }),
  );
  w.submit(
    w.submission("write good first", {
      root: "A1",
      operation: "implement_and_review",
      check: "test -f node_modules/tool && echo review evidence",
    }),
  );
  const first = w.ok(["wait", "A2"]);
  const tree = w.path("state/work/A2/repository");
  assert.deepEqual(first.review.findings, []);
  writeFileSync(join(tree, "node_modules/cache"), "keep until closure");
  w.ok(["resume", "A2", "--text", "do: write good corrected"]);
  const corrected = w.ok(["wait", "A2"]);
  assert.equal(corrected.state, "completed");
  assert.equal(w.git("rev-parse", "branch-2^"), first.head);
  assert.ok(existsSync(join(tree, "node_modules/cache")));
  assert.equal(existsSync(join(tree, "node_modules/node_modules")), false);

  w.submit(w.submission("write good private", { root: "A1", check: "false" }));
  const failed = w.ok(["wait", "A3"]);
  assert.equal(failed.state, "stopped");
  w.ok(["cancel", "A3", "--reason", "Done trying"]);
  const privateTree = w.path("state/work/A3/repository");
  assert.ok(existsSync(join(privateTree, "node_modules/tool")));
  writeFileSync(join(privateTree, "good"), "uncommitted");
  w.ok(["reply", "A1", "--closing", "--text", "Done"]);
  for (const copy of [tree, privateTree])
    assert.equal(existsSync(join(copy, "node_modules")), false);
  assert.equal(
    w.git("-C", privateTree, "show", `${failed.head}:good`),
    "private",
  );
  assert.equal(readFileSync(join(privateTree, "good"), "utf8"), "uncommitted");
  assert.ok(existsSync(join(failed.logs, "checks.log")));
  assert.ok(existsSync(join(first.logs, "reviews")));
});

test("a standalone correction restores packages on the same branch and skips symlink parents", (t) => {
  const w = reclamationWorld(t);
  w.submit(
    w.submission("write good first", { check: "test -f node_modules/tool" }),
  );
  const first = w.ok(["wait", "A1"]);
  const tree = w.path("state/work/A1/repository");
  const outside = w.path("outside");
  mkdirSync(outside);
  symlinkSync(outside, join(tree, "tools"));
  symlinkSync(
    w.path("repository/node_modules"),
    join(tree, "node_modules/link"),
  );
  w.ok(["reply", "A1", "--closing", "--text", "Done"]);
  assert.equal(existsSync(join(tree, "node_modules")), false);
  assert.ok(existsSync(w.path("repository/node_modules/tool")));

  mkdirSync(w.path("repository/tools/node_modules"), { recursive: true });
  writeFileSync(w.path("repository/tools/node_modules/tool"), "nested");
  w.ok(["resume", "A1", "--text", "do: write good corrected"]);
  const corrected = w.ok(["wait", "A1"]);
  assert.equal(corrected.state, "completed");
  assert.equal(w.git("rev-parse", "branch-1^"), first.head);
  assert.ok(existsSync(join(tree, "node_modules/tool")));
  assert.equal(existsSync(join(outside, "node_modules")), false);
});

test("low disk is visible and retryable before the first attempt", (t) => {
  const w = world(t);
  const store = openStore(w.path("state"));
  try {
    writeFileSync(w.path("state/config.json"), '{"workers":0}');
    w.submit(
      w.submission("say result", {
        operation: "run",
        branch: undefined,
        check: undefined,
      }),
    );
    writeFileSync(w.path("state/config.json"), '{"workers":1}');
    dispatch(store, () => ({ filesystem: "test", availableBytes: 512 }));
    dispatch(store, () => ({ filesystem: "test", availableBytes: 512 }));
    const queued = w.ok(["wait", "A1"]);
    assert.equal(queued.state, "accepted");
    assert.equal(queued.next.reason, "low_disk");
    assert.match(w.plain(["status"]), /Free space.*scriptorium resume A1/);
    assert.equal(queued.attempts.length, 0);
    assert.equal(queued.failedAttempts, 0);
    assert.equal(existsSync(w.path("state/runs/A1")), false);
  } finally {
    store.close();
  }
  w.ok(["resume", "A1"]);
  const finished = w.ok(["wait", "A1"]);
  assert.equal(finished.state, "completed");
  assert.equal(finished.attempts.length, 1);
});

test("child and root waits sleep through an automatic check retry", async (t) => {
  const w = reclamationWorld(t);
  w.submit(
    w.submission("say root", {
      operation: "outcome",
      branch: undefined,
      check: undefined,
    }),
  );
  // With a free slot, the retry may be accepted inside the transaction
  // but must be running at commit, when either wait could see it.
  const database = new DatabaseSync(w.path("state/assignments.sqlite"));
  database.exec(`
    CREATE TABLE allowed (state TEXT PRIMARY KEY);
    INSERT INTO allowed VALUES ('running');
    CREATE TABLE retry (
      state TEXT REFERENCES allowed(state) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE TRIGGER check_retry AFTER UPDATE ON assignments
    WHEN json_extract(NEW.document, '$.failedAttempts') = 1
    BEGIN
      DELETE FROM retry;
      INSERT INTO retry VALUES (json_extract(NEW.document, '$.state'));
    END;
  `);
  database.close();

  w.submit(w.submission("write good private", { root: "A1", check: "false" }));
  const [child, root] = await Promise.all(
    ["A2", "A1"].map((id) => w.background(["wait", id, "--json"])),
  );
  for (const result of [JSON.parse(child), JSON.parse(root).work[0]]) {
    assert.equal(result.state, "stopped", result.next?.instruction);
    assert.equal(result.next.reason, "checks_failed");
    assert.equal(result.failedAttempts, 2);
  }
});

test("wait surfaces a check retry stranded without a worker", (t) => {
  const w = reclamationWorld(t);
  // Withdraw capacity during the first check, before the runner dispatches.
  w.submit(
    w.submission("write good private", {
      check: `echo '{"workers":0}' > "$SCRIPTORIUM_HOME/config.json"; false`,
    }),
  );
  const queued = w.ok(["wait", "A1"]);
  assert.equal(queued.next.reason, "blocked");
  assert.equal(queued.failedAttempts, 1);
});

// A repository whose origin another writer can move.
function deliveryWorld(t: TestContext) {
  const w = world(t);
  const origin = w.path("origin.git");
  w.git("init", "--quiet", "--bare", "--initial-branch=main", origin);
  w.git("remote", "add", "origin", origin);
  w.git("push", "--quiet", "origin", "main");
  const other = w.path("other");
  w.git("clone", "--quiet", origin, other);
  return {
    ...w,
    origin,
    onMain: (...args: string[]) => w.git("-C", origin, ...args),
    // Lands somebody else's change.
    land: (name: string, content: string) => {
      w.git("-C", other, "pull", "--quiet", "--rebase");
      writeFileSync(join(other, name), content);
      w.git("-C", other, "add", ".");
      w.git("-C", other, "commit", "--quiet", "-m", `other ${name}`);
      w.git("-C", other, "push", "--quiet", "origin", "main");
    },
    deliver: (action: string, more: object = {}) =>
      w.submit(
        w.submission(action, {
          operation: "implement_and_review",
          branch: undefined,
          deliver: "main",
          check: "test -f good && echo review evidence",
          ...more,
        }),
      ).assignment as string,
    // Withdraws or restores worker slots.
    slots: (workers: number) =>
      writeFileSync(w.path("state/config.json"), JSON.stringify({ workers })),
    // Makes origin a GitHub repository in this state.
    github: (state: object) => {
      const url = "https://github.com/o/r.git";
      w.git("remote", "set-url", "origin", url);
      w.git("config", `url.${origin}.insteadOf`, url);
      writeFileSync(w.path("bin/gh"), github, { mode: 0o755 });
      writeFileSync(w.path("home/gh"), JSON.stringify(state));
    },
    // Lets a pause end now, and a pull request be that old.
    expire: (id: string, since?: string) => {
      const database = new DatabaseSync(w.path("state/assignments.sqlite"));
      database
        .prepare(
          "UPDATE assignments SET document = json_set(document, '$.pause.until', '2020-01-01') WHERE id = ?",
        )
        .run(Number(id.slice(1)));
      if (since)
        database
          .prepare(
            "UPDATE assignments SET document = json_set(document, '$.pull.since', ?) WHERE id = ?",
          )
          .run(since, Number(id.slice(1)));
      database.close();
    },
    // What the timer runs.
    tick: () => w.plain(["tick"]),
  };
}

test(
  "reviewed work lands on origin's main as one commit",
  needsSandbox,
  (t) => {
    const w = deliveryWorld(t);
    writeFileSync(w.path("repository/draft"), "somebody else's edit");
    const before = w.git("rev-parse", "main");
    const id = w.deliver("write good yes", {
      check: "test -f good && ls >> $PWD/../seen; echo review evidence",
    });
    const done = w.ok(["wait", id]);
    assert.equal(done.state, "completed", done.next?.instruction);
    assert.equal(done.attempts.length, 1);
    assert.equal(w.onMain("rev-parse", "main"), done.head);
    assert.equal(w.onMain("rev-parse", "main^"), before);
    assert.equal(
      w.onMain("log", "-1", "--format=%B", "main"),
      `feat: change

## Summary

Good was missing.

## Evidence

The tests pass.

The repository's own check passed on this commit before it was pushed.

Review: one fresh review found nothing to fix.

## Merge Danger

Revert it.

## Related issue

Direct change: requested by the maintainer without an issue.`,
    );
    assert.equal(w.onMain("branch", "--format=%(refname:short)"), "main");
    // The requester's checkout and branches stay as they were.
    assert.equal(w.git("rev-parse", "main"), before);
    assert.equal(w.git("branch", "--format=%(refname:short)"), "main");
    assert.equal(w.git("status", "--porcelain"), "?? draft");

    // A correction afterwards goes on top.
    w.land("later", "x");
    w.ok(["resume", id, "--text", "do: write good corrected"]);
    const corrected = w.ok(["wait", id]);
    assert.equal(corrected.state, "completed", corrected.next?.instruction);
    assert.equal(w.onMain("show", "main:good"), "corrected");
    assert.equal(w.onMain("rev-list", "--count", "main"), "4");
    assert.match(
      w.onMain("log", "-1", "--format=%B", "main"),
      /wasn't reviewed again/,
    );
  },
);

test("a change goes out only with its record", needsSandbox, (t) => {
  const w = deliveryWorld(t);
  for (const [action, problem] of [
    ["untold good", /only a title/],
    ["leak more", /names the host path/],
  ] as const) {
    const id = w.deliver(action);
    const done = w.ok(["wait", id]);
    assert.equal(done.state, "completed", done.next?.instruction);
    assert.deepEqual(
      done.attempts.map(({ outcome }: { outcome: string }) => outcome),
      ["no_record", "completed"],
    );
    assert.match(done.attempts[1].instruction, problem);
    assert.match(w.onMain("log", "-1", "--format=%B", "main"), /^Good was/m);
  }
});

test(
  "a pull request merges once the checks its host requires pass",
  needsSandbox,
  (t) => {
    const w = deliveryWorld(t);
    const job = (conclusion: string, more: object = {}) => ({
      name: "Test",
      status: conclusion ? "COMPLETED" : "IN_PROGRESS",
      conclusion,
      detailsUrl: "https://github.com/o/r/actions/runs/1/job/2",
      ...more,
    });
    const required = ["Test"];
    const again = (id: string, since?: string) => {
      w.expire(id, since);
      w.tick();
      return until(id);
    };
    // Once something ticks, a pause is nobody's business and `wait` goes on.
    const until = (id: string) => {
      for (;;) {
        const entry = w.ok(["show", id]);
        if (entry.pause || entry.state === "completed" || entry.next)
          return entry;
        spawnSync("sleep", ["0.3"]);
      }
    };
    const old = "2020-01-01";

    w.github({ required });
    const id = w.deliver("write good yes");
    const held = w.ok(["wait", id]);
    assert.equal(held.next.reason, "checks_waiting");
    assert.equal(held.checks, "passed");
    assert.equal(w.onMain("rev-parse", "scriptorium/a1"), held.head);
    assert.match(w.plain(["show", id]), /github\.com\/o\/r\/pull\/7/);
    // A running check is waited for, however long it takes.
    w.github({ required, checks: [job("")] });
    assert.equal(again(id, old).pause.reason, "checks_waiting");
    // Results of an earlier commit don't count for this one.
    w.github({ required, checks: [job("SUCCESS")], stale: true });
    assert.equal(again(id, old).pause.reason, "checks_waiting");
    // Only the latest result of a required check counts.
    w.github({
      required,
      checks: [
        job("SUCCESS", { startedAt: "2026-01-02" }),
        job("FAILURE", { startedAt: "2026-01-01" }),
        job("FAILURE", { name: "Optional" }),
      ],
    });
    const done = again(id);
    assert.equal(done.state, "completed", done.next?.instruction);
    assert.equal(done.head, held.head);
    assert.equal(w.onMain("rev-parse", "main"), held.head);
    const calls = readFileSync(w.path("home/gh-calls"), "utf8");
    assert.equal(calls.match(/"create"/g)?.length, 1);

    // A real failure returns to the writer with its log, then stops.
    w.github({ required, checks: [job("FAILURE")] });
    const failing = w.deliver("write more yes");
    const failed = w.ok(["wait", failing]);
    assert.equal(failed.next.reason, "checks_failed");
    assert.equal(failed.attempts.length, 2);
    assert.match(failed.attempts[1].instruction, /`Test`[^]*the log says why/);
    // Rerun there, it passes.
    w.github({ required, checks: [job("SUCCESS")] });
    w.ok(["resume", failing]);
    assert.equal(w.ok(["wait", failing]).state, "completed");

    // A job that never got a runner doesn't block, and neither does an outage.
    for (const [name, state] of [
      ["idle", { required, checks: [job("FAILURE")], steps: 0 }],
      ["outage", { required, down: "api" }],
    ] as const) {
      w.github(state);
      const stuck = w.deliver(`write ${name} yes`);
      assert.equal(until(stuck).pause.reason, "checks_waiting");
      const merged = again(stuck, old);
      assert.equal(merged.state, "completed", merged.next?.instruction);
      assert.match(merged.pull.note, /didn't run/);
      assert.equal(w.onMain("rev-parse", "main"), merged.head);
    }

    // Nothing merges without its pull request.
    w.github({ down: "pr" });
    const unopened = w.deliver("write unopened yes");
    assert.equal(until(unopened).pause.reason, "push_waiting");
    w.github({});
    assert.equal(again(unopened).state, "completed");
    w.github({ down: "account" });
    const refused = until(w.deliver("write refused yes"));
    assert.equal(refused.next.reason, "push_refused");

    // A repository that can't require checks merges straight away.
    w.github({});
    const free = w.ok(["wait", w.deliver("write free yes")]);
    assert.equal(free.state, "completed", free.next?.instruction);

    w.github({ required, state: "CLOSED" });
    const closed = w.ok(["wait", w.deliver("write last yes")]);
    assert.equal(closed.next.reason, "pull_request_closed");
  },
);

test("the writer weighs the advice once before the push", needsSandbox, (t) => {
  const w = deliveryWorld(t);
  writeFileSync(w.path("home/review-action"), "fault");
  const id = w.deliver("write good yes");
  const done = w.ok(["wait", id]);
  assert.equal(done.state, "completed", done.next?.instruction);
  assert.equal(done.attempts.length, 2);
  assert.match(done.attempts[1].instruction, /return receipts/);
  assert.equal(done.review.findings.length, 1);
  assert.equal(w.onMain("show", "main:good"), "fixed");
  assert.equal(w.onMain("rev-list", "--count", "main"), "2");
  assert.match(
    w.onMain("log", "-1", "--format=%B", "main"),
    /^Review: It asked for receipts, now added\.$/m,
  );
  // The writer, one reviewer and the writer again.
  assert.equal(w.launches().length, 3);
});

test(
  "a main that moved is checked again, and a conflict returns to the writer",
  needsSandbox,
  async (t) => {
    const w = deliveryWorld(t);
    // The first check waits until somebody else has landed.
    const gate = "until test -f base.txt; do sleep 0.1; done";
    const id = w.deliver("write good yes", {
      check: `${gate}; test ! -f broken && test -f good && echo review evidence`,
      base: "main",
    });
    w.land("unrelated", "x");
    const merged = w.ok(["wait", id]);
    assert.equal(merged.state, "completed", merged.next?.instruction);
    assert.equal(w.onMain("show", "main:unrelated"), "x");
    assert.equal(w.onMain("show", "main:good"), "yes");

    const start = w.git("rev-parse", "main");
    w.land("good", "theirs\n");
    const second = w.deliver("write good mine", { base: start });
    const done = w.ok(["wait", second]);
    assert.equal(done.state, "completed", done.next?.instruction);
    assert.deepEqual(
      done.attempts.map(({ outcome }: { outcome: string }) => outcome),
      ["conflict", "completed"],
    );
    assert.match(done.attempts[1].instruction, /CONFLICT.*good/);
    assert.equal(done.failedAttempts, 0);
    assert.equal(w.onMain("show", "main:good"), "both");

    // Fine alone, but not together with what landed.
    w.land("broken", "x");
    const third = w.deliver("write new yes", {
      base: start,
      check: "test ! -f broken && echo review evidence",
    });
    const failed = w.ok(["wait", third]);
    assert.equal(failed.next.reason, "checks_failed");
    assert.throws(() => w.onMain("show", "main:new"));
  },
);

test("an unreachable origin holds back only the push", needsSandbox, (t) => {
  const w = deliveryWorld(t);
  w.git("remote", "set-url", "origin", "https://127.0.0.1:1/x.git");
  const first = w.deliver("write good yes");
  const held = w.ok(["wait", first]);
  assert.equal(held.next.reason, "push_waiting");
  assert.equal(held.pushPending, true);
  assert.equal(held.failedAttempts, 0);
  // Work on top of it carries on.
  const second = w.deliver("write more yes", { base: first });
  assert.equal(w.ok(["wait", second]).pushPending, true);
  assert.equal(w.ok(["show", second]).review.findings.length, 0);

  w.git("remote", "set-url", "origin", w.origin);
  w.tick();
  assert.equal(w.ok(["show", first]).next, null);
  for (const id of [first, second]) {
    w.expire(id);
    w.tick();
    const done = w.ok(["wait", id]);
    assert.equal(done.state, "completed", done.next?.instruction);
    assert.equal(done.attempts.length, 1);
  }
  assert.equal(w.onMain("show", "main:more"), "yes");
  assert.equal(w.onMain("rev-list", "--count", "main"), "3");
});

test(
  "a push that is refused, or already arrived, is not repeated",
  needsSandbox,
  (t) => {
    const w = deliveryWorld(t);
    const hook = join(w.origin, "hooks/pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho no thanks >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const id = w.deliver("write good yes");
    const refused = w.ok(["wait", id]);
    assert.equal(refused.next.reason, "push_refused");
    assert.match(refused.next.instruction, /no thanks/);

    // As if the runner died between the push and its record.
    rmSync(hook);
    w.git("push", "--quiet", "origin", `${refused.head}:main`);
    w.land("later", "x");
    w.ok(["resume", id]);
    const done = w.ok(["wait", id]);
    assert.equal(done.state, "completed", done.next?.instruction);
    assert.equal(done.head, refused.head);
    assert.equal(w.onMain("rev-list", "--count", "main"), "3");
    // Only the requested branch goes out, whatever the requester's settings.
    w.git("config", "push.followTags", "true");
    w.git("tag", "-a", "-m", "private", "private", "main");
    w.ok(["resume", id, "--text", "do: write good again"]);
    assert.equal(w.ok(["wait", id]).state, "completed");
    assert.equal(w.onMain("show", "main:good"), "again");
    assert.equal(w.onMain("tag"), "");
  },
);

test("deliver is refused where it cannot work", (t) => {
  const w = world(t);
  const more = { operation: "implement_and_review", deliver: "main" };
  assert.match(
    w.refuse(w.submission("write good yes", { ...more, branch: undefined })),
    /origin has no branch main/,
  );
  assert.match(
    w.refuse(w.submission("write good yes", more)),
    /takes the place of branch/,
  );
  assert.match(
    w.refuse(w.submission("write good yes", { deliver: "main" })),
    /needs implement_and_review/,
  );
});

test("a tick continues lost work and gives up on work that keeps dying", async (t) => {
  const w = world(t);
  const work = { operation: "run", branch: undefined, check: undefined };
  mkdirSync(w.path("state"), { recursive: true });
  openStore(w.path("state")).close();
  const database = new DatabaseSync(w.path("state/assignments.sqlite"));
  const lose = async (id: number, recoveries: number) => {
    const row = database
      .prepare("SELECT document FROM assignments WHERE id = ?")
      .get(id)!;
    const [{ token }] = JSON.parse(row.document as string).runs;
    // Its worker has started its session, which recovery continues.
    const events = w.path(`state/runs/A${id}/1/events.jsonl`);
    while (!existsSync(events) || !readFileSync(events, "utf8"))
      await delay(100);
    for (const process_ of runProcesses(token)) process.kill(process_, 9);
    // A run that only just started may not have its process yet.
    database
      .prepare(
        "UPDATE assignments SET document = json_set(document, '$.runs[0].startedAt', '2020-01-01', '$.runs[0].recoveries', ?) WHERE id = ?",
      )
      .run(recoveries, id);
  };
  try {
    w.submit(w.submission("sleep", work));
    await lose(1, 2);
    w.plain(["tick"]);
    const continued = w.ok(["wait", "A1"]);
    assert.equal(continued.state, "completed", continued.next?.instruction);
    assert.equal(continued.attempts.length, 1);

    w.submit(w.submission("sleep", work));
    await lose(2, 3);
    w.plain(["tick"]);
    assert.equal(w.ok(["show", "A2"]).next.reason, "interrupted");
  } finally {
    database.close();
  }
});

test("a tick wakes an idle conversation once per thing it owes", (t) => {
  const w = world(t);
  const thread = (value: object, text = "") =>
    writeFileSync(
      w.path("home/thread"),
      JSON.stringify({
        thread: { status: "idle", pendingRequestCount: 0, ...value },
        messages: [{ role: "assistant", text }],
      }),
    );
  writeFileSync(
    w.path("bin/t3"),
    `#!/bin/sh
if [ "$2" = send ]; then echo "$3 $4" >> "$HOME/sent"; else cat "$HOME/thread"; fi
`,
  );
  chmodSync(w.path("bin/t3"), 0o755);
  const sent = () =>
    existsSync(w.path("home/sent"))
      ? readFileSync(w.path("home/sent"), "utf8").trim().split("\n")
      : [];
  const session = "t3:thread:1";
  const outcome = w.submission("say root", {
    operation: "outcome",
    branch: undefined,
    check: undefined,
  });
  w.ok(["submit", "--input", "-"], outcome, session);
  for (const busy of [
    { activeRunId: "run" },
    { pendingRequestCount: 1 },
    { snoozed: true },
  ]) {
    thread(busy);
    w.plain(["tick"]);
  }
  assert.deepEqual(sent(), []);
  thread({});
  w.plain(["tick"]);
  w.plain(["tick"]);
  assert.equal(sent().length, 1);
  assert.match(sent()[0], /^thread:1 Scriptorium wake for A1\./);

  // Something new wakes it again. Settling one thing repeats no other.
  const child = w.submission("say it", {
    root: "A1",
    operation: "run",
    branch: undefined,
    check: undefined,
  });
  w.ok(["submit", "--input", "-"], child, session);
  w.ok(["wait", "A2"]);
  w.plain(["tick"]);
  w.plain(["tick"]);
  assert.equal(sent().length, 2);
  w.ok(["handled", "A2", "--if-current", "1"], undefined, session);
  w.plain(["tick"]);
  assert.equal(sent().length, 2);

  // A question for the owner is theirs to answer.
  w.ok(["ask", "A1", "--text", "Which?"], undefined, session);
  w.plain(["tick"]);
  assert.equal(sent().length, 2);
  w.ok(["answer", "A1.Q1", "--text", "This"], undefined, session);
  w.ok(["reply", "A1", "--closing", "--text", "All done"], undefined, session);

  // A reply that is visible in the conversation counts as delivered.
  thread({}, "All done\n");
  w.plain(["tick"]);
  assert.equal(w.ok(["show", "A1"]).closingReply, "delivered");
  assert.equal(sent().length, 2);
});

test(
  "Claude works in its own sandbox and waits out a usage limit",
  needsSandbox,
  (t) => {
    const w = deliveryWorld(t);
    writeFileSync(w.path("home/limited"), "");
    w.submit(
      w.submission("anything", { model: "claude-test", check: "test -f good" }),
    );
    const limited = w.ok(["wait", "A1"]);
    assert.equal(limited.next.reason, "usage_limit");
    assert.equal(limited.failedAttempts, 0);
    const wait = Date.parse(limited.pause.until) - Date.now();
    assert.ok(wait > 3_500_000 && wait <= 3_600_000);

    rmSync(w.path("home/limited"));
    w.tick();
    assert.equal(w.ok(["show", "A1"]).state, "accepted");
    w.expire("A1");
    w.tick();
    const done = w.ok(["wait", "A1"]);
    assert.equal(done.state, "completed", done.next?.instruction);
    // It wrote inside, but reaches no other file, network or host service.
    assert.equal(done.result, "true false false false");
    assert.equal(w.git("show", "branch-1:good"), "yes");
    const [first, second] = w.launches();
    assert.ok(!first.args.includes("--resume"));
    assert.equal(second.args[second.args.indexOf("--resume") + 1], "claude-1");
  },
);

test("a stated reset is understood, and an unknown one retried soon", () => {
  const now = new Date(2026, 11, 25, 8, 0).getTime();
  const at = (text: string | number) => Date.parse(limitReset(text, now));
  assert.equal(
    at("Dec 27th, 2026 12:40 AM"),
    new Date(2026, 11, 27, 0, 40).getTime(),
  );
  assert.equal(at("3:45 PM"), new Date(2026, 11, 25, 15, 45).getTime());
  assert.equal(at("7:00 AM"), new Date(2026, 11, 26, 7, 0).getTime());
  assert.equal(at(now / 1000 + 60), now + 60_000);
  for (const unknown of ["later", ""])
    assert.equal(at(unknown), now + 30 * 60_000);
});

test("waiting pushes leave the slots to other work", () => {
  const entry = (id: number, more: object) =>
    ({
      id,
      state: "accepted",
      operation: "implement",
      root: null,
      dependsOn: [],
      group: null,
      hold: null,
      priority: "normal",
      urgentSince: null,
      createdAt: `2026-01-0${id}`,
      runs: [],
      ...more,
    }) as unknown as Assignment;
  const assignments = [
    entry(1, { pushPending: true, runs: [{}] }),
    entry(2, {}),
  ];
  assert.deepEqual(
    eligible({ assignments, holds: [] }).map(({ id }) => id),
    [2, 1],
  );
});
