import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reply, submit } from "../src/assignments/engine.ts";
import { openStore, type Operation } from "../src/assignments/store.ts";

const sha = "a".repeat(40);
const now = Date.parse("2026-10-10T12:00:00Z");
const ci = ".github/workflows/ci.yml";
const repo = "team/project";

function setup(
  t: TestContext,
  operation: Operation = "implement",
  workflow = "on: [pull_request, push]\njobs: {}",
) {
  const home = mkdtempSync(join(tmpdir(), "assignment-"));
  const target = join(home, "repo");
  const store = openStore(home);
  const old = process.env.PATH;
  process.env.PATH = home + ":" + old;
  t.after(() => {
    process.env.PATH = old;
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const clock = t.mock.method(Date, "now", () => now);
  writeFileSync(join(home, "config.json"), '{"workers":0}');
  mkdirSync(join(target, ".github/workflows"), { recursive: true });
  writeFileSync(join(target, ci), workflow);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: target, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.org");
  git("remote", "add", "origin", "git@github.com:team/project.git");
  git("add", ".");
  git("commit", "-qm", "base");
  git("switch", "-qc", "feature");
  writeFileSync(join(target, "file"), "change");
  git("add", ".");
  git("commit", "-qm", "change");
  const head = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  function add(operation: Operation, root?: string, branch = "feature-work") {
    const { assignment } = submit(
      store,
      "one",
      {
        version: 1,
        title: "work",
        brief: "change",
        key: branch,
        operation,
        root,
        ...(operation === "outcome"
          ? {}
          : operation === "review"
            ? { base: "main", head }
            : { branch, check: "true" }),
      },
      { local: target },
    );
    if (operation !== "outcome")
      store.change(({ assignments }, write) => {
        const current = assignments[assignment.id - 1];
        current.state = "completed";
        current.head = head;
        write.save(current);
      });
  }
  add(operation);
  const pr = {
    number: 7,
    mergedAt: new Date(now).toISOString(),
    headRepository: { nameWithOwner: repo },
    headRefName: "feature-work",
    headRefOid: head,
    baseRefName: "main",
    mergeCommit: { oid: sha, tree: { oid: tree } },
  };
  const push = {
    event: "push",
    head_sha: sha,
    head_branch: "main",
    status: "queued",
    conclusion: null,
    name: "CI",
    workflow_id: 5,
    path: ci,
  };
  const prSuccess = {
    ...push,
    head_sha: head,
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    pull_requests: [{ number: pr.number }],
  };
  const answers: Record<string, unknown> = {
    prs: [pr],
    [sha]: [push],
    [head]: [],
  };
  writeFileSync(
    join(home, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(__dirname+"/answers"));
const args = process.argv.slice(2);
fs.appendFileSync(__dirname+"/calls", JSON.stringify(args)+"\\n");
if (data.takeover) {
  const db = new (require("node:sqlite").DatabaseSync)(__dirname+"/assignments.sqlite");
  db.exec("UPDATE assignments SET document=json_set(document,'$.session.address','another') WHERE id=1");
  db.close();
}
if (data.offline) process.exit(1);
if (args[1] === "graphql") {
  if (!args.join(" ").includes("pullRequests")) { console.log(JSON.stringify({data:{repository:{object:{entries:data.files}}}})); process.exit(0); }
  console.log(JSON.stringify({data:{repository:{pullRequests:{nodes:data.prs}}}}));
} else {
  const url = new URL(args[1],"https://example.org/");
  const runs = data[url.searchParams.get("head_sha")];
  console.log(JSON.stringify({total_count:runs.length, workflow_runs:runs}));
}
`,
    { mode: 0o755 },
  );
  const save = () =>
    writeFileSync(join(home, "answers"), JSON.stringify(answers));
  const close = () => {
    save();
    reply(store, "one", 1, "Done", true);
    return store.read().assignments[0].replies.at(-1)!.text;
  };
  return {
    close,
    store,
    answers,
    pr,
    push,
    prSuccess,
    add,
    home,
    git,
    clock,
    head,
  };
}

test("a squash merge with queued Actions holds only the closing reply", (t) => {
  const w = setup(t);
  reply(w.store, "one", 1, "Update", false);
  assert.ok(!existsSync(join(w.home, "calls")));
  assert.throws(w.close, /team\/project#7.*aaaaaaa.*CI.*queued.*12:15:00/s);
  assert.equal(w.store.read().assignments[0].replies.length, 1);
  w.answers[sha] = [{ ...w.push, status: "completed", conclusion: "success" }];
  assert.equal(w.close(), "Done");
});

test("only the same PR workflow on an identical tree can cover a queued push", (t) => {
  const w = setup(t, "review");
  for (const mismatch of [
    { workflow_id: 8 },
    { path: "other.yml" },
    { pull_requests: [{ number: 9 }] },
    { head_sha: sha },
    { event: "push" },
    { conclusion: "failure" },
  ]) {
    w.answers[w.head] = [{ ...w.prSuccess, ...mismatch }];
    assert.throws(w.close, /queued/);
  }
  w.answers[w.head] = [w.prSuccess];
  w.answers[sha] = [{ ...w.push, status: "completed", conclusion: "failure" }];
  assert.throws(w.close, /CI failure/);
  w.answers[sha] = [w.push];
  assert.equal(w.close(), "Done");
});

test("a missing push-only workflow holds a contribution even when CI passes", (t) => {
  const w = setup(t, "outcome");
  w.add("implement_and_review", "A1", "work");
  w.pr.headRefName = "work";
  w.pr.mergeCommit.tree.oid = "c".repeat(40);
  w.answers.files = [
    { name: "ci.yml", object: { text: "on: [pull_request, push]" } },
    {
      name: "publish.yml",
      object: { text: "on:\n  push: # tags: handled separately" },
    },
  ];
  w.answers[w.head] = [w.prSuccess];
  assert.throws(w.close, /CI queued/);
  w.answers[sha] = [{ ...w.push, status: "completed", conclusion: "success" }];
  assert.throws(w.close, /publish.yml.*not yet listed/);
});

test("tag-only releases do not hold a branch merge, but mixed triggers do", (t) => {
  const w = setup(t);
  w.pr.mergeCommit.tree.oid = "c".repeat(40);
  const tags = "on:\n  push:\n    tags:\n      - 'v*'\n";
  const release = {
    name: "release.yml",
    object: { text: tags + "  pull_request:\n    branches: [main]" },
  };
  w.answers.files = [
    release,
    { name: "publish.yml", object: { text: tags + "    branches: [main]" } },
  ];
  w.answers[sha] = [];
  assert.throws(w.close, /publish.yml.*not yet listed/);
  w.answers.files = [release];
  assert.equal(w.close(), "Done");
});

test("an empty PR list on a run needs the exact PR source, even with ref-based concurrency", (t) => {
  const w = setup(
    t,
    "review",
    "on: [pull_request, push]\nconcurrency:\n  group: ci-${{ github.ref }}\njobs: {}",
  );
  w.pr.headRepository.nameWithOwner = "fork/project";
  const success = {
    ...w.prSuccess,
    pull_requests: [],
    head_repository: { full_name: "fork/project" },
    head_branch: w.pr.headRefName,
  };
  for (const mismatch of [
    { head_repository: { full_name: repo } },
    { head_repository: null },
    { head_branch: "another" },
    { pull_requests: [{ number: 9 }] },
    { head_sha: sha },
    { workflow_id: 8 },
    { path: "other.yml" },
  ]) {
    w.answers[w.head] = [{ ...success, ...mismatch }];
    assert.throws(w.close, /CI queued/);
  }
  w.answers.prs = []; // The prior observation retains the PR source.
  w.answers[w.head] = [success];
  assert.equal(w.close(), "Done");
});

test("a push-specific job still needs the push run", (t) => {
  const w = setup(
    t,
    "implement",
    "on: [pull_request, push]\njobs:\n  deploy:\n    if: github.event_name == 'push'",
  );
  w.answers[w.head] = [w.prSuccess];
  assert.throws(w.close, /CI queued/);
});

test("every merge has its own cutoff and failures survive a GitHub outage", (t) => {
  const w = setup(t, "outcome");
  w.add("implement", "A1", "one");
  w.add("review", "A1", "two");
  const second = "b".repeat(40);
  w.answers.prs = [
    {
      ...w.pr,
      headRefName: "one",
      mergedAt: new Date(now - 60_000).toISOString(),
    },
    {
      ...w.pr,
      headRefName: "two",
      number: 8,
      mergeCommit: { ...w.pr.mergeCommit, oid: second },
    },
  ];
  w.answers[sha] = [{ ...w.push, status: "completed", conclusion: "failure" }];
  w.answers[second] = [];
  assert.throws(
    w.close,
    /#7 .*CI failure.*12:14:00.*#8 .*not yet listed.*12:15:00/s,
  );
  w.answers.offline = true;
  w.clock.mock.mockImplementation(() => now + 899_999);
  assert.throws(w.close, /#8 .*unverifiable.*12:15:00/);
  const calls = () => readFileSync(join(w.home, "calls"), "utf8");
  const before = calls();
  w.clock.mock.mockImplementation(() => now + 900_000);
  assert.match(w.close(), /Done.*#7 .*CI failure.*#8 .*unverifiable/s);
  assert.equal(calls(), before);
});

test("no PR for the recorded head and branch leaves the reply alone", (t) => {
  const w = setup(t);
  w.answers.prs = [
    { ...w.pr, mergedAt: null },
    { ...w.pr, headRefOid: sha },
    { ...w.pr, headRepository: { nameWithOwner: "other/project" } },
    { ...w.pr, headRefName: "unrelated" },
  ];
  assert.equal(w.close(), "Done");
});

test("local-only work never invokes gh", (t) => {
  const w = setup(t);
  w.git("remote", "remove", "origin");
  assert.equal(w.close(), "Done");
  assert.ok(!existsSync(join(w.home, "calls")));
});

function fetchedSquash(w: ReturnType<typeof setup>) {
  w.git("switch", "-q", "main");
  w.git("merge", "--squash", "feature");
  w.git("commit", "-qm", "Feature (#12)");
  w.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const stamp = Number(w.git("show", "-s", "--format=%ct")) * 1000;
  w.clock.mock.mockImplementation(() => stamp + 5000);
  return stamp;
}

test("a fetched squash holds closure while GitHub lists no merged PRs", (t) => {
  const w = setup(t);
  const stamp = fetchedSquash(w);
  const commit = w.git("rev-parse", "origin/main");
  w.answers.prs = [];
  w.answers[commit] = [{ ...w.push, head_sha: commit }];
  assert.throws(w.close, /#12 .*CI queued/);
  w.answers.offline = true;
  w.clock.mock.mockImplementation(() => stamp + 900_000);
  assert.match(w.close(), /#12 .*CI queued/);
});

test("first-contact outage recognizes a local squash, and plain CLI returns the recorded warning", (t) => {
  const w = setup(t);
  const stamp = fetchedSquash(w);
  w.answers.offline = true;
  assert.throws(w.close, /#12 .*unverifiable/);
  w.clock.mock.mockImplementation(() => stamp + 900_000);
  const output = execFileSync(
    "bin/scriptorium",
    ["reply", "A1", "--closing", "--text", "Done"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        SCRIPTORIUM_HOME: w.home,
        SCRIPTORIUM_SESSION: "one",
        NODE_OPTIONS:
          "--import=data:text/javascript,Date.now=()=>" + (stamp + 900_000),
      },
    },
  );
  const message = w.store.read().assignments[0].replies[0].text;
  assert.match(message, /Done.*#12 .*unverifiable/s);
  assert.ok(output.includes(message));
});

test("a takeover can commit during discovery and prevents the stale close", (t) => {
  const w = setup(t);
  w.answers.takeover = true;
  w.answers.prs = [];
  assert.throws(w.close, /belongs to another conversation/);
  assert.equal(w.store.read().assignments[0].closed, false);
});

test("discovery outage without any merge evidence cannot impose a new clock", (t) => {
  const w = setup(t);
  w.answers.offline = true;
  assert.match(w.close(), /Done.*team\/project.*unverifiable/s);
});

test("missing tree proof never covers an unlisted push", (t) => {
  const w = setup(t);
  w.answers.prs = [{ ...w.pr, mergeCommit: { oid: sha } }];
  w.answers.files = [
    { name: "ci.yml", object: { text: "on: [pull_request, push]" } },
  ];
  w.answers[sha] = [];
  w.answers[w.head] = [w.prSuccess];
  assert.throws(w.close, /ci.yml not yet listed/);
});

test("an outage preserves a failed workflow name through the exact cutoff", (t) => {
  const w = setup(t);
  w.answers[sha] = [{ ...w.push, status: "completed", conclusion: "failure" }];
  assert.throws(w.close, /CI failure/);
  w.answers.offline = true;
  w.clock.mock.mockImplementation(() => now + 895_000);
  assert.throws(w.close, /CI failure.*unverifiable/);
  w.clock.mock.mockImplementation(() => now + 900_000);
  assert.match(w.close(), /CI failure.*unverifiable/);
});

test("a PR with a known merge time but unavailable merge commit still has a deadline", (t) => {
  const w = setup(t);
  w.answers.prs = [{ ...w.pr, mergeCommit: null }];
  assert.throws(w.close, /#7 .*unverifiable.*12:15:00/);
  w.answers.prs = [w.pr];
  w.answers[sha] = [{ ...w.push, status: "completed", conclusion: "success" }];
  assert.equal(w.close(), "Done");
});

test("an expired local merge needs no first GitHub read", (t) => {
  const w = setup(t);
  w.git("switch", "-q", "main");
  w.git("merge", "--no-ff", "-qm", "Merge pull request #44", "feature");
  const stamp = Number(w.git("show", "-s", "--format=%ct")) * 1000;
  w.clock.mock.mockImplementation(() => stamp + 900_000);
  assert.match(w.close(), /#44 .*unverifiable/);
  assert.ok(!existsSync(join(w.home, "calls")));
});
