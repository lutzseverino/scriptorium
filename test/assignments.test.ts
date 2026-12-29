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
import { test, type TestContext } from "node:test";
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
import { readReview, runProcesses } from "../src/assignments/worker.ts";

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
appendFileSync(process.env.HOME + "/launches", JSON.stringify({ resumed, prompt, args, env: Object.keys(process.env) }) + "\\n");
if (!resumed) console.log(JSON.stringify({ type: "thread.started", thread_id: "session-1" }));
const schema = JSON.parse(readFileSync(args[args.indexOf("--output-schema") + 1], "utf8"));
if (schema.properties.verdict) {
  const { execFileSync } = require("node:child_process");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const [, base, head] = /Base: ([a-f0-9]+)\\nHead: ([a-f0-9]+)/.exec(prompt);
  const diff = readFileSync(/diff at (.+?)\\. Inspect/.exec(prompt)[1], "utf8");
  if (resumed || !args.includes("--no-subagents") || !args.includes('sandbox_mode="read-only"') ||
      git("rev-parse", "HEAD") !== head || git("status", "--porcelain") !== "" ||
      diff.trim() !== git("diff", "--binary", base, head, "--")) process.exit(2);
  const path = process.env.HOME + "/review-action";
  const action = existsSync(path) ? readFileSync(path, "utf8") : "approve";
  const log = /Read (.+?checks\\.log) for the full output/.exec(prompt);
  if (log ? readFileSync(log[1], "utf8").trim() !== "review evidence" :
      !prompt.includes("No check command was supplied.")) process.exit(3);
  if (action === "missing") process.exit(0);
  const rejected = action === "reject" || action === "incomplete" || action === "no-fix";
  writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({
    base, head: action === "stale" ? base : head,
    verdict: rejected ? "rejected" : "approved",
    summary: action === "approve-with-remark" ? "One optional cleanup" : "review summary",
    findings: rejected ? [{
      requirement: "return receipts",
      reproduce: action === "no-fix" ? "do: say unchanged" : "do: write good fixed",
      expected: action === "incomplete" ? "" : "a receipt",
    }] : [],
  }));
  if (action === "sleep") setTimeout(() => {}, 60000);
  else process.exit(action === "failed-exit" ? 1 : 0);
  return;
}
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
    assert.equal(reviewed.verdict, "approved");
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

test("review output requires the exact pair and actionable rejection findings", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "scriptorium-review-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const pair = { base: "a".repeat(40), head: "b".repeat(40) };
  const output = join(directory, "output.json");
  assert.equal(readReview(directory, pair), null);
  const review = {
    ...pair,
    verdict: "rejected",
    summary: "A receipt is missing",
    findings: [
      {
        requirement: "return receipts",
        reproduce: "Export an order",
        expected: "A receipt",
      },
    ],
  };
  writeFileSync(output, JSON.stringify(review));
  assert.deepEqual(readReview(directory, pair), review);
  assert.equal(readReview(directory, { ...pair, base: "c".repeat(40) }), null);
  assert.equal(readReview(directory, { ...pair, head: "c".repeat(40) }), null);
  for (const findings of [[], [{ ...review.findings[0], expected: " " }]]) {
    writeFileSync(output, JSON.stringify({ ...review, findings }));
    assert.equal(readReview(directory, pair), null);
  }
  const approval = {
    ...pair,
    verdict: "approved",
    summary: "One optional cleanup",
    findings: [],
  };
  writeFileSync(output, JSON.stringify(approval));
  assert.deepEqual(readReview(directory, pair), approval);
});

test("standalone review carries blockers until a later approval", (t) => {
  const w = world(t);
  writeFileSync(w.path("home/review-action"), "reject");
  w.submit(
    w.submission("unused", {
      operation: "review",
      branch: undefined,
      check: undefined,
      base: "HEAD",
      head: "HEAD",
    }),
  );
  assert.equal(w.ok(["wait", "A1"]).review.verdict, "rejected");
  const first = w.launches()[0].prompt;
  assert.match(first, /material defect in realistic use/);
  assert.match(first, /clearly missed requirement/);
  assert.match(first, /cost of a proposed fix/);
  assert.match(first, /Keep unlikely or harmless cases in the summary/);
  assert.match(first, /Preferences never block approval/);
  assert.match(
    first,
    /approval may include nonblocking remarks.*empty findings/,
  );
  assert.doesNotMatch(first, /Previous blocking findings/);

  writeFileSync(w.path("home/review-action"), "missing");
  w.ok(["resume", "A1", "--text", "Clarify the receipt requirement"]);
  assert.equal(w.ok(["wait", "A1"]).next.reason, "review_pending");

  writeFileSync(w.path("home/review-action"), "approve-with-remark");
  w.ok(["resume", "A1", "--text", "Confirm the current brief"]);
  const approved = w.ok(["wait", "A1"]).review;
  assert.equal(approved.verdict, "approved");
  assert.equal(approved.summary, "One optional cleanup");
  assert.deepEqual(approved.findings, []);
  const followUp = w.launches().at(-1).prompt;
  assert.match(followUp, /Confirm the current brief/);
  assert.match(
    followUp,
    /subordinate to the current brief and requester clarifications/,
  );
  assert.match(followUp, /verifying the fixes.*regressions they introduced/);
  assert.match(followUp, /Only serious new issues can block/);
  assert.match(
    followUp,
    /Previous blocking findings[\s\S]*Failed requirement: return receipts\nReproduce: do: write good fixed\nExpected: a receipt/,
  );

  w.ok(["resume", "A1", "--text", "Review again with this clarification"]);
  assert.equal(w.ok(["wait", "A1"]).review.verdict, "approved");
  assert.doesNotMatch(
    w.launches().at(-1).prompt,
    /Previous blocking findings|return receipts/,
  );
});

test(
  "standalone review pins commits, serves the verdict and preserves the checkout",
  needsSandbox,
  (t) => {
    const w = world(t);
    const base = w.git("rev-parse", "HEAD");
    w.git("branch", "comparison", base);
    writeFileSync(w.path("repository/base.txt"), "committed head\n");
    w.git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-am",
      "change",
    );
    const head = w.git("rev-parse", "HEAD");
    w.git("branch", "candidate", head);
    writeFileSync(w.path("repository/base.txt"), "dirty checkout\n");
    writeFileSync(w.path("home/review-action"), "reject");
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
      verdict: "rejected",
      summary: "review summary",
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
    for (const invalid of ["missing", "stale", "incomplete", "failed-exit"]) {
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
    writeFileSync(w.path("home/review-action"), "approve");
    const retries = w.launches();
    assert.equal(retries.length, 7);
    assert.ok(
      retries
        .slice(2)
        .every(({ args }) => args.includes('sandbox_mode="read-only"')),
    );
    w.ok(["resume", "A1", "--text", "Correction\ndo: write good corrected"]);
    const done = w.ok(["wait", "A1"]);
    assert.equal(done.state, "completed");
    assert.equal(done.review.head, done.head);
    assert.equal(done.review.base, done.base);
    assert.equal(done.review.verdict, "approved");
    assert.equal(w.git("rev-parse", "branch-1"), done.head);
    const launches = w.launches();
    assert.notEqual(done.head, testedHead);
    assert.equal(w.git("rev-parse", "branch-1^"), testedHead);
    assert.equal(w.git("show", "branch-1^:good"), "first");
    assert.equal(w.git("show", "branch-1:good"), "corrected");
    assert.equal(done.failedAttempts, 0);
    assert.equal(launches.length, 9);
    assert.ok(launches.at(-2).args.includes('sandbox_mode="workspace-write"'));
    assert.match(launches.at(-2).prompt, /do: write good corrected/);
    assert.deepEqual(
      launches.map(({ resumed }) => resumed),
      [false, true, false, false, false, false, false, true, false],
    );
    assert.match(
      launches.at(-1).prompt,
      /Initial intent[\s\S]*Clarification[\s\S]*do: write good corrected/,
    );
    assert.match(launches.at(-1).prompt, /Result: passed/);
    w.git("merge", "--ff-only", "branch-1");
    assert.deepEqual(w.ok(["show", "A1"]).review, done.review);
    w.git("branch", "-f", "branch-1", done.base);
    assert.deepEqual(w.ok(["show", "A1"]).review, done.review);
    w.git("branch", "-D", "branch-1");
    assert.deepEqual(w.ok(["show", "A1"]).review, done.review);

    writeFileSync(w.path("home/review-action"), "missing");
    w.ok(["resume", "A1", "--text", "do: write good newer"]);
    const pending = w.ok(["wait", "A1"]);
    assert.notEqual(pending.head, done.head);
    assert.equal(pending.review, null);
    assert.deepEqual(pending.attempts.at(-2).review, done.review);
  },
);

test(
  "a rejection and a failed fix check share the attempt limit",
  needsSandbox,
  (t) => {
    const w = world(t);
    writeFileSync(w.path("home/review-action"), "reject");
    w.submit(
      w.submission("write good initial", {
        operation: "implement_and_review",
        check:
          "test -f good && test $(cat good) != fixed && echo review evidence",
      }),
    );
    const limited = w.ok(["wait", "A1"]);
    assert.equal(limited.question.recipient, "owner");
    assert.equal(limited.failedAttempts, 2);
    assert.equal(limited.review, null);
    assert.equal(limited.attempts[0].review.verdict, "rejected");
    assert.deepEqual(
      limited.attempts.map(({ outcome }: { outcome: string }) => outcome),
      ["review_rejected", "checks_failed"],
    );
    assert.match(
      w.launches()[2].prompt,
      /Failed requirement: return receipts[\s\S]*Expected: a receipt/,
    );
    writeFileSync(w.path("home/review-action"), "approve");
    w.ok(["answer", limited.question.id, "--text", "do: write good final"]);
    const done = w.ok(["wait", "A1"]);
    assert.equal(done.review.verdict, "approved");
    assert.equal(done.review.head, w.git("rev-parse", "branch-1"));
    assert.equal(w.git("show", "branch-1:good"), "final");
    assert.notEqual(done.review.head, limited.attempts[0].revision);
    const launches = w.launches();
    assert.match(launches[1].prompt, /material defect in realistic use/);
    assert.doesNotMatch(launches[1].prompt, /Previous blocking findings/);
    const followUp = launches.at(-1);
    assert.equal(followUp.resumed, false);
    assert.match(
      followUp.prompt,
      /Previous blocking findings[\s\S]*Failed requirement: return receipts\nReproduce: do: write good fixed\nExpected: a receipt/,
    );
    assert.ok(
      followUp.prompt.includes(
        `Base: ${done.review.base}\nHead: ${done.review.head}`,
      ),
    );
    assert.match(
      followUp.prompt,
      /Result: passed.*A failed check blocks approval/,
    );
  },
);

test(
  "an unchanged rejected head costs a fix attempt without launching review",
  needsSandbox,
  (t) => {
    const w = world(t);
    const base = w.git("rev-parse", "HEAD");
    w.git("branch", "comparison", base);
    writeFileSync(w.path("home/review-action"), "no-fix");
    w.submit(
      w.submission("write good initial", {
        operation: "implement_and_review",
        base: "comparison",
        check: "test -f good && echo review evidence",
      }),
    );
    const limited = w.ok(["wait", "A1"]);
    assert.equal(limited.question.recipient, "owner");
    assert.equal(limited.failedAttempts, 2);
    assert.equal(limited.attempts[1].outcome, "review_unchanged");
    assert.equal(limited.attempts[1].revision, limited.attempts[0].revision);
    assert.equal(limited.review, null);
    assert.equal(limited.attempts[0].review.verdict, "rejected");
    assert.equal(w.launches().length, 3);

    writeFileSync(w.path("home/review-action"), "approve");
    w.ok(["answer", limited.question.id, "--text", "do: write good final"]);
    const done = w.ok(["wait", "A1"]);
    assert.equal(done.review.verdict, "approved");
    assert.equal(w.git("rev-parse", "branch-1"), done.head);
    w.git("branch", "-f", "comparison", done.head);
    assert.deepEqual(w.ok(["show", "A1"]).review, done.review);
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
  return w;
}

function installFixtureDependencies(w: ReturnType<typeof world>) {
  mkdirSync(w.path("repository/node_modules/tool"), { recursive: true });
  writeFileSync(w.path("repository/node_modules/tool/index.js"), "package");
  symlinkSync("tool", w.path("repository/node_modules/link"));
  writeFileSync(w.path("repository/.git/info/exclude"), "node_modules/\n");
}

test("closure reclaims a combined copy after an open-request correction", (t) => {
  const w = reclamationWorld(t);
  w.submit(
    w.submission("say root", {
      operation: "outcome",
      branch: undefined,
      check: undefined,
    }),
  );
  installFixtureDependencies(w);
  w.submit(
    w.submission("write good first", {
      root: "A1",
      operation: "implement_and_review",
      check: "test -f node_modules/tool/index.js && echo review evidence",
    }),
  );
  const first = w.ok(["wait", "A2"]);
  const work = w.path("state/work/A2");
  assert.equal(first.state, "completed", first.next?.instruction);
  assert.equal(first.review.verdict, "approved");
  assert.ok(existsSync(join(work, "repository/node_modules/tool/index.js")));

  w.ok(["resume", "A2", "--text", "do: write good corrected"]);
  const corrected = w.ok(["wait", "A2"]);
  assert.equal(corrected.state, "completed");
  assert.equal(w.git("rev-parse", "branch-2^"), first.head);
  assert.equal(w.git("show", "branch-2:good"), "corrected");
  assert.ok(existsSync(work));
  writeFileSync(join(work, "repository/node_modules/cache"), "changed");
  writeFileSync(join(work, "repository/untracked-output"), "keep");
  w.ok(["reply", "A1", "--closing", "--text", "Done"]);
  assert.equal(existsSync(join(work, "repository/node_modules")), false);
  assert.ok(existsSync(join(work, "git")));
  assert.equal(
    readFileSync(join(work, "repository/untracked-output"), "utf8"),
    "keep",
  );
  assert.ok(existsSync(join(corrected.logs, "checks.log")));
  assert.ok(existsSync(join(corrected.logs, "reviews")));
  assert.equal(w.git("rev-parse", "branch-2"), corrected.head);
  assert.match(
    w.refused(["resume", "A2", "--text", "another"]),
    /already closed/,
  );
});

test("a later dispatch reclaims an old closure and a standalone correction reopens it", (t) => {
  const w = reclamationWorld(t);
  installFixtureDependencies(w);
  w.submit(
    w.submission("write good first", {
      check: "test -f node_modules/tool/index.js",
    }),
  );
  const first = w.ok(["wait", "A1"]);
  assert.equal(first.state, "completed", first.next?.instruction);
  const store = openStore(w.path("state"));
  try {
    // Simulate a copy and closing reply recorded before the backfill existed.
    rmSync(w.path("state/dependency-backfill"), { recursive: true });
    rmSync(w.path("state/work/A1/git/provided-dependencies"));
    store.change(({ assignments: [entry] }, write) => {
      entry.closed = true;
      write.save(entry);
    });
    dispatch(store);
    dispatch(store);
  } finally {
    store.close();
  }
  assert.ok(existsSync(w.path("state/work/A1/git")));
  assert.equal(
    existsSync(w.path("state/work/A1/repository/node_modules")),
    false,
  );
  assert.ok(existsSync(join(first.logs, "checks.log")));
  w.ok(["resume", "A1", "--text", "do: write good corrected"]);
  const corrected = w.ok(["wait", "A1"]);
  assert.equal(corrected.state, "completed");
  assert.equal(corrected.closingReply, "due");
  assert.equal(corrected.base, first.base);
  assert.equal(w.git("rev-parse", "branch-1^"), first.head);
  assert.equal(w.git("show", "branch-1:good"), "corrected");
});

test("closure retains a cancelled private commit and a worker dependency symlink", (t) => {
  const w = reclamationWorld(t);
  w.submit(
    w.submission("say root", {
      operation: "outcome",
      branch: undefined,
      check: undefined,
    }),
  );
  installFixtureDependencies(w);
  mkdirSync(w.path("repository/tools/node_modules"), { recursive: true });
  writeFileSync(w.path("repository/tools/fixture"), "tracked parent");
  writeFileSync(w.path("repository/tools/node_modules/keep"), "package");
  w.git("add", "tools/fixture");
  w.git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "tools",
  );
  w.submit(w.submission("write good private", { root: "A1", check: "false" }));
  const failed = w.ok(["wait", "A2"]);
  assert.equal(failed.state, "needs_input");
  assert.equal(w.git("branch", "--list", "branch-2"), "");
  const privateGit = w.path("state/work/A2/git");
  const privateTree = w.path("state/work/A2/repository");
  // Even a commit no longer at HEAD, or on any ref, has to survive.
  w.git(
    `--git-dir=${privateGit}`,
    "update-ref",
    "refs/heads/branch-2",
    failed.base,
  );
  w.git(
    `--git-dir=${privateGit}`,
    `--work-tree=${privateTree}`,
    "add",
    "-f",
    join(privateTree, "tools/node_modules/keep"),
  );
  w.ok(["cancel", "A2", "--reason", "Done trying"]);

  w.submit(w.submission("write good public", { root: "A1" }));
  const done = w.ok(["wait", "A3"]);
  assert.equal(done.state, "completed", done.next?.instruction);
  const outside = w.path("repository/node_modules");
  writeFileSync(join(outside, "keep"), "outside");
  const link = w.path("state/work/A3/repository/node_modules");
  rmSync(link, { recursive: true });
  symlinkSync(outside, link);
  w.ok(["reply", "A1", "--closing", "--text", "Done"]);
  assert.equal(
    w.git(`--git-dir=${privateGit}`, "show", `${failed.head}:good`),
    "private",
  );
  assert.equal(
    existsSync(w.path("state/work/A2/repository/node_modules")),
    false,
  );
  assert.equal(
    readFileSync(w.path("state/work/A2/repository/good"), "utf8"),
    "private",
  );
  assert.equal(
    readFileSync(join(privateTree, "tools/node_modules/keep"), "utf8"),
    "package",
  );
  assert.ok(existsSync(link));
  assert.equal(readFileSync(join(outside, "keep"), "utf8"), "outside");
  assert.ok(existsSync(join(failed.logs, "checks.log")));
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
