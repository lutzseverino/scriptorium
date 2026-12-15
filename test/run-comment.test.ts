import assert from "node:assert/strict";
import { test } from "node:test";
import type { Account, Comment, IssueTracker } from "@lutzseverino/postern";
import {
  isFactoryComment,
  issueComments,
  CommentPublicationHold,
  modelAdmissionHold,
  stopAction,
  passContinuation,
  summaryLine,
  type RunUpdate,
} from "../src/run-comment.ts";
import { parseRunResult } from "../src/run-result.ts";

// The run comment writer over a fake issue tracker that keeps one issue's
// comments, written by the factory's bot account, and its author, and fails
// the writes the test asks it to.
function tracker(existing: Comment[] = []) {
  const comments = [...existing];
  const writes: string[] = [];
  const failing = new Set<string>();
  const issue: { author: Account | null | Error } = {
    author: { login: "reporter", bot: false },
  };
  let next = 100;
  const fake = {
    async issue() {
      if (issue.author instanceof Error) throw issue.author;
      return { author: issue.author };
    },
    async comments() {
      return comments.map((comment) => ({ ...comment }));
    },
    async createComment(_issue: number, body: string) {
      writes.push("create");
      if (failing.has("create")) throw new Error("create failed");
      const comment: Comment = {
        id: next,
        nodeId: `IC_${next}`,
        url: `https://platform.test/c/${next++}`,
        author: { login: "factory[bot]", bot: true },
        body,
        createdAt: "2026-11-08T00:00:00Z",
        updatedAt: "2026-11-08T00:00:00Z",
      };
      comments.push(comment);
      return { ...comment };
    },
    async updateComment(id: number, body: string) {
      writes.push("update");
      if (failing.has("update")) throw new Error("update failed");
      const comment = comments.find((comment) => comment.id === id)!;
      comment.body = body;
      return { ...comment };
    },
  } as unknown as IssueTracker;
  return { tracker: fake, comments, writes, failing, issue };
}

const configuration = {
  labels: {
    ready: "ready",
    running: "running",
    paused: "paused",
    failed: "failed",
  },
  contractResult: { marker: "contract", author: "validator[bot]" },
  runKinds: { review: { skill: "review", arguments: "" } },
};
const run = (comment: Comment) =>
  comment.body.split("\n").at(-1)!.startsWith("<!-- scriptorium:run ");
const action = (comment: Comment) =>
  comment.body.split("\n").at(-1)!.startsWith("<!-- scriptorium:action ");
const facts = {
  provider: "codex",
  model: "gpt-5.5",
  effort: "high",
  attempt: 1,
};
// The default run comment's parts: its lead line, pipeline line, outcome
// lines and footer.
const lead = (body: string) => body.split("\n")[0];
const pipeline = (body: string) =>
  body.split("\n").find((line) => line.includes(" → Merge")) ??
  body.split("\n").find((line) => line.endsWith(" Merge"));
const outcomes = (body: string) =>
  body.split("\n").filter((line) => /^\*\*\w+:\*\* /.test(line));
const footer = (body: string) =>
  body.split("\n").find((line) => line.startsWith("<sub>"));

test("unmatched summary markers stay visible without opening markup in the frame", () => {
  for (const [line, expected] of [
    [
      "Press the ` key to open the console",
      "Press the \\` key to open the console",
    ],
    ["Lint files matching *.ts only", "Lint files matching \\*.ts only"],
    ["snake_case", "snake\\_case"],
    ["~5 min", "\\~5 min"],
    ["a ** b ** c", "a \\*\\* b \\*\\* c"],
    ["``", "\\`\\`"],
    ["path C:\\", "path C:\\\\"],
  ])
    assert.equal(summaryLine(line), expected, line);
});

test("summaries remove emphasis outside code and preserve existing escapes", () => {
  for (const marked of [
    "*a*",
    "_a_",
    "**a**",
    "__a__",
    "***a***",
    "~a~",
    "~~a~~",
  ])
    assert.equal(summaryLine(marked), "a");
  assert.equal(summaryLine("**a _nested_ ~~sentence~~**"), "a nested sentence");
  const literal = "`*a* _a_ **a** __a__ ***a*** ~~a~~` \\*a\\* snake_case";
  assert.equal(
    summaryLine(literal),
    literal.replace("snake_case", "snake\\_case"),
  );
  assert.equal(summaryLine(`**${"x".repeat(100)}**`), "x".repeat(100));
  assert.equal(summaryLine(`**${"😀".repeat(101)}**`), `${"😀".repeat(99)}…`);
});

test("summaries remove paired emphasis without deleting literal delimiters or URL paths", () => {
  for (const [literal, expected] of [
    ["Lint files matching *.ts only", "Lint files matching \\*.ts only"],
    ["Fixes *nix builds", "Fixes \\*nix builds"],
    ["src/*", "src/\\*"],
    ["5*3", "5\\*3"],
    ["a*b", "a\\*b"],
    ["a ** b ** c", "a \\*\\* b \\*\\* c"],
    ["foo_bar_", "foo\\_bar\\_"],
    ["https://example.com/_foo_/bar", "https://example.com/_foo_/bar"],
    ["www.example.com/**foo**/bar", "www.example.com/**foo**/bar"],
    ["This will ~~~not~~~ strike", "This will \\~\\~\\~not\\~\\~\\~ strike"],
    ["~mismatched~~", "\\~mismatched\\~\\~"],
    ["~~strikes~", "\\~\\~strikes\\~"],
  ])
    assert.equal(summaryLine(literal), expected);
  for (const [marked, expected] of [
    ["~a~", "a"],
    ["***foo** bar*", "foo bar"],
    ["**foo* bar**", "foo bar\\*"],
    ["foo***bar***baz", "foobarbaz"],
    ["foo**bar*baz", "foo\\*\\*bar\\*baz"],
    ["*foo _bar* baz_", "foo \\_bar baz\\_"],
    ["**foo **bar baz**", "\\*\\*foo bar baz"],
    ["**https://example.com/_foo_/bar**", "https://example.com/_foo_/bar"],
    [
      "[*a* and ~b~](https://example.com/_foo_/bar)",
      "[a and b](https://example.com/_foo_/bar)",
    ],
  ])
    assert.equal(summaryLine(marked), expected, marked);
});

test("a summary drops a whole code span, link or image when its cut would split it", () => {
  for (const span of [
    "`code *and* _delimiters_`",
    "``code with ` inside``",
    "[label](https://example.test/a_(b))",
    "[label](<https://example.test/a)b>)",
    '[label](https://example.test/a "title (with parentheses)")',
    "[label][reference]",
    "[label with `]` code](https://example.test/a)",
    "<https://example.test/a_b>",
    "https://example.test/_a_/*b*/end",
    "![image](https://example.test/picture.png)",
    "![image][reference]",
  ]) {
    // Exercise cuts in the label, destination, title and closing delimiters.
    for (let inside = 1; inside < [...span].length; inside++) {
      const before = `${"x".repeat(98 - inside)} `;
      assert.equal(
        summaryLine(`${before}${span} trailing text`),
        `${before}…`,
        span,
      );
    }
    assert.equal(summaryLine(`Before ${span}`), `Before ${span}`, span);
  }
  assert.equal(
    summaryLine(`${"x".repeat(95)} \`a\`more`),
    `${"x".repeat(95)} \`a\`…`,
  );
  assert.equal(
    summaryLine("[**bold** and `*code*`](https://example.test/a_b)"),
    "[bold and `*code*`](https://example.test/a_b)",
  );
});

test("summary length includes escapes and its cut never divides an escape", () => {
  assert.equal(summaryLine(`${"x".repeat(98)}*`), `${"x".repeat(98)}\\*`);
  for (const [literal, escaped] of [
    ["*", "\\*"],
    ["_", "\\_"],
    ["~", "\\~"],
    ["`", "\\`"],
    ["\\\\", "\\\\"],
    ["\\*", "\\*"],
  ]) {
    assert.equal(
      summaryLine(`${"x".repeat(98)}${literal} more`),
      `${"x".repeat(98)}…`,
    );
    assert.equal(
      summaryLine(`${"x".repeat(97)}${literal} more`),
      `${"x".repeat(97)}${escaped}…`,
    );
  }
  // A terminal backslash is doubled, even when that makes the cut necessary.
  assert.equal(summaryLine(`${"x".repeat(99)}\\`), `${"x".repeat(99)}…`);
});

test("code, URL destinations and titles keep markers and existing escapes as written", () => {
  for (const line of [
    "`a*b` and \\* and \\_ and \\` and \\~",
    '[label](https://example.test/_foo_/*bar* "a *title* with _markers_ and `ticks`")',
    "<https://example.test/_foo_/*bar*/end>",
    "https://example.test/_foo_/*bar*/end",
  ])
    assert.equal(summaryLine(line), line);
  assert.equal(
    summaryLine("[snake_case](https://example.test/_foo_/bar)"),
    "[snake\\_case](https://example.test/_foo_/bar)",
  );
});

test("short lead lines escape unmatched code markers and keep literal link syntax", async () => {
  for (const [literal, expected] of [
    [
      "Press the ` key to open the console",
      "Press the \\` key to open the console",
    ],
    ["See [a](https://x.test and more", "See [a](https://x.test and more"],
    ["Use [`a](https://x.test) here", "Use [\\`a](https://x.test) here"],
    ["before `unclosed", "before \\`unclosed"],
    ["before `unclosed…", "before \\`unclosed…"],
    ["See [a](https://x.test…", "See [a](https://x.test…"],
  ]) {
    assert.equal(summaryLine(literal), expected);
    const fake = tracker();
    const { write } = issueComments(fake.tracker, configuration);
    await write(4, {
      phase: "triage",
      facts: { state: "done" },
      result: { body: literal },
    });
    assert.deepEqual(outcomes(fake.comments.find(run)!.body), [
      `**Triage:** ${expected}`,
    ]);
    await write(4, { phase: "review", facts: { state: "running" } });
    assert.deepEqual(outcomes(fake.comments.find(run)!.body), [
      `**Triage:** ${expected}`,
    ]);
  }
});

// Repo Canon #1251's result lead line, as posted on 2026-11-25.
const rejectedRevision =
  "`sha256:f30c61050bdd1f48530b6298a8f7e20e147646a7d70a56982d91ffb0b9616c20`";
const rejectedLead = `**Not accepted: revision ${rejectedRevision} leaves three owner-intent questions open, so it waits on a grill.**`;

test("quoted lead lines stay well formed in default run and action comments", async () => {
  for (const [line, summary] of [
    [rejectedLead, `Not accepted: revision ${rejectedRevision} le…`],
    [
      "Press the ` key to open the console",
      "Press the \\` key to open the console",
    ],
    ["Lint files matching *.ts only", "Lint files matching \\*.ts only"],
  ]) {
    assert.equal(summaryLine(line), summary);
    assert.ok([...summary].length <= 100);
    assert.doesNotMatch(
      summary.replace(/\\./gu, "").replace(/`[^`]*`/gu, ""),
      /[`*_~]/u,
    );
    const fake = tracker();
    await issueComments(fake.tracker, {
      ...configuration,
      comments: { mention: ["owner"] },
    }).write(
      4,
      {
        phase: "triage",
        facts: { state: "stopped", reason: "waits in `owner`" },
        result: { body: line },
        mention: "maintainers",
      },
      { key: "stop:a", stopped: "owner" },
    );
    const runBody = fake.comments.find(run)!.body;
    assert.deepEqual(outcomes(runBody), [
      `**Triage:** ${summary} · waits in \`owner\``,
    ]);
    assert.ok(runBody.includes(`> [!IMPORTANT]\n> @owner: ${summary}\n`));
    const actionBody = fake.comments.find(action)!.body;
    assert.equal(actionBody.match(/\*\*/g)?.length, 2);
    assert.ok(actionBody.startsWith(`👤 **@owner, ${summary}** `));
  }
});

test("the next write normalizes every saved summary, including older partial code spans", async () => {
  for (const summaryVersion of [undefined, 1]) {
    for (const [stored, expected] of [
      ["Press the ` key", "Press the \\` key"],
      ["See [a](https://x.test and more", "See [a](https://x.test and more"],
      ["Lint *.ts and *nix", "Lint \\*.ts and \\*nix"],
      ["*foo _bar* baz_", "foo \\_bar baz\\_"],
      ["Before [label…", "Before …"],
      ["Before ![image…", "Before …"],
      ["Before [label](https://example.test/a…", "Before …"],
      ["Before <https://example.test/a…", "Before …"],
      ["Before https://example.test/part…", "Before …"],
      [
        `**Not accepted: revision ${rejectedRevision} …`,
        `Not accepted: revision ${rejectedRevision} …`,
      ],
      [
        "**Not accepted: revision `sha256:f30c61050bdd1f48530b6298a8f7e20e147646a7d70a56982d91ffb0b9616c…",
        "Not accepted: revision …",
      ],
    ]) {
      const fake = tracker([
        {
          id: 1,
          nodeId: "IC_1",
          url: "https://platform.test/c/1",
          author: { login: "factory[bot]", bot: true },
          body: `Old run\n<!-- scriptorium:run ${JSON.stringify({
            summaryVersion,
            phases: {
              triage: { state: "stopped", summary: stored },
              review: { state: "done", summary: "**Earlier review**" },
            },
          })} -->`,
          createdAt: "2026-11-08T00:00:00Z",
          updatedAt: "2026-11-08T00:00:00Z",
        },
      ]);
      const { write } = issueComments(fake.tracker, {
        ...configuration,
        comments: { mention: ["owner"] },
      });
      await write(
        4,
        {
          phase: "triage",
          facts: { state: "stopped" },
          mention: "maintainers",
        },
        { key: "stop:migrated", stopped: "owner" },
      );
      const body = fake.comments.find(run)!.body;
      assert.deepEqual(outcomes(body), [
        `**Triage:** ${expected}`,
        "**Review:** Earlier review",
      ]);
      assert.ok(body.includes(`> @owner: ${expected}\n`));
      assert.ok(
        fake.comments
          .find(action)!
          .body.startsWith(`👤 **@owner, ${expected}** `),
      );
      const state = JSON.parse(
        body.split("\n").at(-1)!.slice("<!-- scriptorium:run ".length, -4),
      );
      assert.equal(state.phases.triage.summary, expected);
      assert.equal(state.phases.review.summary, "Earlier review");
      for (let repeat = 0; repeat < 3; repeat++) {
        await write(4, {
          phase: "triage",
          facts: { state: "stopped" },
          mention: "maintainers",
        });
        assert.equal(fake.comments.find(run)!.body, body);
      }
    }
  }
});

test("the review line records the fallback and why diversity was unavailable", async () => {
  const fake = tracker();
  const { write } = issueComments(fake.tracker, configuration);
  await write(4, {
    phase: "review",
    facts: {
      state: "running",
      modelDecision: {
        stage: "review",
        primary: {
          provider: "codex",
          model: "gpt-primary",
          effort: "high",
          source: "policy",
        },
        actual: {
          provider: "claude-code",
          model: "claude-alternative",
          effort: "medium",
        },
        reason: "provider-denied",
        authorization: "host-alternatives",
        primaryDenial: {
          kind: "provider-capacity",
          reason: "codex already runs its cap of 1 agent",
        },
        declined: [],
        diversity: { implementedBy: "claude-code", outcome: "unavailable" },
      },
    },
  });
  assert.match(
    fake.comments[0].body,
    /\*\*Review model:\*\*.*codex\/gpt-primary@high \(repository policy\).*claude-code\/claude-alternative@medium.*host alternatives.*codex already runs its cap of 1 agent.*diversity unavailable/,
  );
});

test("a stand-in launch names the chosen model, actual model and reason in the run comment", async () => {
  const fake = tracker();
  const { write } = issueComments(fake.tracker, configuration);
  await write(4, {
    phase: "implement",
    facts: {
      ...facts,
      state: "running",
      provider: "claude-code",
      model: "claude-broad",
      standIn: {
        chosen: "codex/gpt-narrow",
        reason: { kind: "spare usage", used: 31, elapsed: 45 },
      },
    },
  });
  // The footer names the chosen model and the reason after the model that ran.
  assert.match(
    footer(fake.comments[0].body)!,
    /· `claude-code\/claude-broad@high`, stand-in for `codex\/gpt-narrow`: spare usage \(31% used, 45% elapsed\), attempt 1 ·/,
  );
  await write(4, {
    phase: "implement",
    facts: {
      standIn: {
        chosen: "codex/gpt-narrow",
        reason: {
          kind: "chosen provider cannot launch",
          reason: "codex already runs its cap of 1 agent",
        },
      },
    },
  });
  assert.match(
    footer(fake.comments[0].body)!,
    /stand-in for `codex\/gpt-narrow`: chosen provider cannot launch \(codex already runs its cap of 1 agent\)/,
  );
  // A later fresh attempt that didn't stand in clears the earlier explanation.
  await write(4, {
    phase: "implement",
    facts: { ...facts, state: "running", standIn: undefined },
  });
  assert.doesNotMatch(fake.comments[0].body, /stand-in|chosen|elapsed/);
  // A custom template still places the stand-in note and round itself.
  const custom = tracker();
  await issueComments(custom.tracker, {
    ...configuration,
    comments: { run: "{#review}{standIn}; round {round}{/review}" },
  }).write(4, {
    phase: "review",
    facts: {
      ...facts,
      state: "running",
      round: 2,
      standIn: {
        chosen: "codex/gpt-narrow",
        reason: { kind: "spare usage", used: 31, elapsed: 45 },
      },
    },
  });
  assert.match(
    custom.comments[0].body,
    /^stand-in for `codex\/gpt-narrow`: spare usage \(31% used, 45% elapsed\); round 2\n/,
  );
});

test("a pass through every phase leaves one run comment, edited in place, and acts only when a person must", async () => {
  const fake = tracker();
  const { write } = issueComments(fake.tracker, configuration);
  await write(4, { phase: "triage", facts: { ...facts, state: "running" } });
  await write(
    4,
    {
      phase: "triage",
      facts: { state: "stopped", reason: "waits in `reporter`" },
    },
    { key: "stop:a", stopped: "reporter" },
  );
  // Each pass that finds the stop again tells nobody again.
  await write(
    4,
    {
      phase: "triage",
      facts: { state: "stopped", reason: "waits in `reporter`" },
    },
    { key: "stop:a", stopped: "reporter" },
  );
  await write(4, {
    phase: "triage",
    facts: { state: "done", link: "https://platform.test/r/1" },
    result: { body: "The brief." },
  });
  await write(4, { phase: "implement", facts: { ...facts, state: "running" } });
  await write(4, {
    phase: "implement",
    facts: { state: "paused", reason: "usage limit", reset: null },
  });
  await write(4, {
    phase: "implement",
    facts: { ...facts, state: "running", reason: undefined, reset: undefined },
  });
  await write(4, { phase: "implement", facts: { state: "done" } });
  await write(4, {
    phase: "review",
    facts: { ...facts, provider: "claude-code", state: "running", round: 1 },
  });
  await write(4, { phase: "merge", facts: { state: "merged" }, final: true });
  assert.equal(fake.comments.filter(run).length, 1);
  assert.equal(fake.comments.filter(action).length, 1);
  assert.match(
    fake.comments.find(action)!.body,
    /^👤 The factory waits in `reporter` for an answer\. See \[the run comment\]\(https:\/\/platform\.test\/c\/100\)\.\n/,
  );
  const body = fake.comments.find(run)!.body;
  assert.equal(lead(body), "### ✅ Merged");
  // The merge finishes the review it ended.
  assert.equal(
    pipeline(body),
    "✅ Triage → ✅ Implement → ✅ Review → ✅ Merge",
  );
  assert.deepEqual(outcomes(body), [
    "**Triage:** The brief. · [result](https://platform.test/r/1)",
  ]);
  assert.doesNotMatch(body, /paused|usage limit|- \[[ x]\]|<details>/);
  assert.match(
    body,
    /\n<sub>Factory run, edited in place · updated \d\d:\d\dZ<\/sub>\n<!-- scriptorium:run /,
  );
});

test("a person who must act is mentioned in the run comment's lead line and alert and in the action", async () => {
  // A stop that asks the owner, after its run left a result.
  const stop = async (
    write: ReturnType<typeof issueComments>["write"],
    mention: RunUpdate["mention"],
    key: string,
  ) => {
    await write(4, {
      phase: "triage",
      facts: { ...facts, state: "running" },
    });
    await write(4, {
      phase: "triage",
      facts: { link: "https://platform.test/r/1" },
      result: { body: "## Should the client call v2?\n\nDetails." },
    });
    await write(
      4,
      {
        phase: "triage",
        facts: { state: "stopped", reason: "waits in `owner`", waits: "owner" },
        mention,
      },
      { key, stopped: "owner" },
    );
  };
  const configured = {
    ...configuration,
    labels: { ...configuration.labels, owner: "owner" },
  };
  // A user owner by default.
  const owned = tracker();
  const { write } = issueComments(
    owned.tracker,
    configured,
    undefined,
    undefined,
    async () => "octo",
  );
  await stop(write, "maintainers", "stop:a");
  const body = owned.comments.find(run)!.body;
  assert.equal(lead(body), "### 👤 Waiting for an answer · @octo must act");
  assert.equal(
    body.split("\n").slice(1, 5).join("\n"),
    "\n> [!IMPORTANT]\n> @octo: Should the client call v2?\n",
  );
  // The action leads with its marker, mention and summary, keeps its answer
  // sentence and ends with the run comment's link.
  assert.equal(
    owned.comments.find(action)!.body.split("\n")[0],
    "👤 **@octo, Should the client call v2?** The factory waits in `owner` for an answer. See [the run comment](https://platform.test/c/100).",
  );
  // Once work resumes, nobody must act.
  await write(4, {
    phase: "implement",
    facts: { ...facts, state: "running" },
  });
  const resumed = owned.comments.find(run)!.body;
  assert.equal(lead(resumed), "### 🔄 Implementing");
  assert.doesNotMatch(resumed, /@octo|\[!IMPORTANT\]/);

  // Configured logins replace the owner, on one line.
  const listed = tracker();
  await stop(
    issueComments(
      listed.tracker,
      { ...configured, comments: { mention: ["alice", "@bob"] } },
      undefined,
      undefined,
      async () => "octo",
    ).write,
    "maintainers",
    "stop:a",
  );
  assert.match(
    listed.comments.find(action)!.body,
    /^👤 \*\*@alice, @bob, Should the client call v2\?\*\* /,
  );
  assert.equal(
    lead(listed.comments.find(run)!.body),
    "### 👤 Waiting for an answer · @alice, @bob must act",
  );

  // A reporter stop mentions the issue's author, never a bot.
  const reported = tracker();
  await stop(
    issueComments(
      reported.tracker,
      configured,
      undefined,
      undefined,
      async () => "octo",
    ).write,
    "author",
    "stop:a",
  );
  assert.match(reported.comments.find(action)!.body, /^👤 \*\*@reporter, /);
  const filed = tracker();
  filed.issue.author = { login: "factory[bot]", bot: true };
  await stop(
    issueComments(
      filed.tracker,
      configured,
      undefined,
      undefined,
      async () => "octo",
    ).write,
    "author",
    "stop:a",
  );
  assert.match(filed.comments.find(action)!.body, /^👤 The factory waits in /);

  // An organization owner, an empty list, a failed read or nobody asked:
  // no mention and no alert.
  for (const [owner, comments, mention, read] of [
    [async () => undefined, undefined, "maintainers", undefined],
    [async () => "octo", { mention: [] }, "maintainers", undefined],
    [
      async () => {
        throw new Error("owner read failed");
      },
      undefined,
      "maintainers",
      undefined,
    ],
    [async () => "octo", undefined, "author", new Error("issue read failed")],
    [async () => "octo", undefined, undefined, undefined],
  ] as const) {
    const nobody = tracker();
    if (read) nobody.issue.author = read;
    await stop(
      issueComments(
        nobody.tracker,
        {
          ...configured,
          ...(comments && { comments: { mention: [...comments.mention] } }),
        },
        undefined,
        undefined,
        owner,
      ).write,
      mention,
      "stop:a",
    );
    const unmentioned = nobody.comments.find(run)!.body;
    assert.equal(lead(unmentioned), "### 👤 Waiting for an answer");
    assert.doesNotMatch(unmentioned, /@(?!high)|\[!IMPORTANT\]/);
    assert.match(
      nobody.comments.find(action)!.body,
      /^👤 The factory waits in `owner` for an answer\. See /,
    );
  }
});

for (const [shape, result, question] of [
  [
    "a marker and leading address",
    "👤 **@owner, can you supply the native parent link?**",
    "can you supply the native parent link?",
  ],
  [
    "a middle-dot answer instruction",
    "👤 **Owner: release Repo Canon?** · @owner, answer here",
    "Owner: release Repo Canon?",
  ],
  ["a plain question", "Should we approve?", "Should we approve?"],
  ["a marker alone", "👤 Should we approve?", "Should we approve?"],
  ["an address alone", "@OWNER, Should we approve?", "Should we approve?"],
  [
    "a question with a mention, code and link",
    "👤 @owner, can @reviewer check `v2` in [the spec](https://example.test/x)?",
    "can @reviewer check `v2` in [the spec](https://example.test/x)?",
  ],
  [
    "an address followed by another person in the question",
    "👤 @owner, @reviewer, can you approve?",
    "@reviewer, can you approve?",
  ],
  [
    "a specific answer instruction",
    "👤 **Can you confirm?** · @owner, answer by checking `server.toml`",
    "Can you confirm? · answer by checking `server.toml`",
  ],
  ...[33, 36, 37, 38].map((length) => {
    const question = `Can you confirm the [spec](https://example.test/${"x".repeat(length)})?`;
    return [
      `a trailing address shortened after a ${length}-character link path`,
      `👤 **${question}** · @owner, answer here`,
      question,
    ] as const;
  }),
  [
    "a middle dot inside a code span",
    "👤 Keep the text `x · @owner, answer here`?",
    "Keep the text `x · @owner, answer here`?",
  ],
  [
    "a trailing address to someone else",
    "👤 Should we ask @reviewer? · @reviewer, answer here",
    "Should we ask @reviewer? · @reviewer, answer here",
  ],
  [
    "a span-safe shortened question",
    `👤 @owner, ${"x".repeat(86)} \`code span\`?`,
    `${"x".repeat(86)} …`,
  ],
] as const) {
  test(`an owner-stop action addresses the question from ${shape} after restart`, async () => {
    const fixture = tracker();
    const writer = () =>
      issueComments(
        fixture.tracker,
        configuration,
        undefined,
        undefined,
        async () => "owner",
      );
    await writer().write(4, {
      phase: "implement",
      facts: { state: "stopped" },
      result: { body: result },
    });
    const stopped = {
      phase: "implement",
      facts: { state: "stopped" },
      mention: "maintainers",
    } as const;
    const occasion = { key: "stop:1", stopped: "owner" };
    await writer().write(4, stopped, occasion);
    await writer().write(4, stopped, occasion);
    const actions = fixture.comments.filter(action);
    assert.equal(actions.length, 1);
    assert.equal(
      lead(actions[0]!.body),
      `👤 **@owner, ${question}** The factory waits in \`owner\` for an answer. See [the run comment](https://platform.test/c/100).`,
    );
  });
}

test("an owner-stop action addresses all configured recipients once", async () => {
  const fixture = tracker();
  const writer = issueComments(fixture.tracker, {
    ...configuration,
    comments: { mention: ["alice", "@bob"] },
  });
  await writer.write(
    4,
    {
      phase: "implement",
      facts: { state: "stopped" },
      mention: "maintainers",
      result: { body: "👤 **@bob, @alice, can you approve?**" },
    },
    { key: "stop:1", stopped: "owner" },
  );
  assert.equal(
    lead(fixture.comments.find(action)!.body),
    "👤 **@alice, @bob, can you approve?** The factory waits in `owner` for an answer. See [the run comment](https://platform.test/c/100).",
  );
});

test("outside a phase a custom template reads the written phase's facts, which no other phase shows as its own", async () => {
  const fake = tracker();
  await issueComments(fake.tracker, {
    ...configuration,
    comments: {
      run: "{state} {provider}|{#implement}{state}{#provider} provider={provider}{/provider}{#reason} {reason}{/reason}{/implement}|{#merge}{state}: {reason}{/merge}",
    },
  }).write(4, {
    phase: "merge",
    facts: { ...facts, state: "failed", reason: "its pull request closed" },
  });
  assert.equal(
    fake.comments[0].body.split("\n")[0],
    "failed codex||failed: its pull request closed",
  );
});

test("a custom template reads the pass's and each phase's markers, the failure and the pause", async () => {
  const template =
    "{icon} {status}{#failure} failure={failure}{/failure}{#pause} pause={pause}{/pause}|{#implement}{icon}{#summary} {summary}{/summary}{/implement}|{#review}{icon}{/review}";
  const cases: [RunUpdate, string][] = [
    [
      { phase: "implement", facts: { ...facts, state: "running" } },
      "🔄 Implementing|🔄|⬜",
    ],
    [
      {
        phase: "implement",
        facts: { state: "failed", reason: "no pull request" },
        result: { body: "## Tests fail" },
      },
      "❌ Failed failure=no pull request|❌ Tests fail|⬜",
    ],
    [
      {
        phase: "implement",
        facts: { state: "paused", reason: "usage limit", reset: "18:00Z" },
      },
      "⏸️ Paused pause=usage limit, resumes at 18:00Z|⏸️|⬜",
    ],
    [
      {
        phase: "implement",
        facts: { state: "paused", reason: "pause threshold", reset: null },
      },
      "⏸️ Paused pause=pause threshold|⏸️|⬜",
    ],
    // A failed or paused review leaves implement's facts its own.
    [
      {
        phase: "review",
        facts: { state: "paused", reason: "usage limit", reset: "18:00Z" },
      },
      "⏸️ Paused pause=usage limit, resumes at 18:00Z|⬜|⏸️",
    ],
  ];
  for (const [update, rendered] of cases) {
    const fake = tracker();
    await issueComments(fake.tracker, {
      ...configuration,
      comments: { run: template },
    }).write(4, update);
    assert.equal(fake.comments[0].body.split("\n")[0], rendered);
  }
});

test("a custom template reads each phase's outcome: its summary, its reason, or both", async () => {
  const fake = tracker();
  const { write } = issueComments(fake.tracker, {
    ...configuration,
    comments: {
      run: "{#triage}T={outcome}{/triage}|{#implement}I={outcome}{/implement}|{#review}R={outcome}{/review}",
    },
  });
  await write(4, {
    phase: "triage",
    facts: { state: "done", link: "https://platform.test/r/1" },
    result: { body: "Ready." },
  });
  await write(4, {
    phase: "implement",
    facts: {
      state: "stopped",
      reason: "waits in `owner`",
      link: "https://platform.test/r/2",
    },
    result: { body: "Which version?" },
  });
  await write(4, {
    phase: "review",
    facts: { state: "paused", reason: "usage limit" },
  });
  assert.equal(
    fake.comments[0].body.split("\n")[0],
    "T=Ready.|I=Which version? · waits in `owner`|R=usage limit",
  );
});

test("a phase linked to its result before summaries were kept reads its summary from that result's comment", async () => {
  // The marker an earlier version wrote: no summaries, and the latest
  // result's body between the run-body markers.
  const earlier = {
    phases: {
      triage: { state: "done", link: "https://platform.test/c/1" },
      implement: { state: "done", link: "https://platform.test/c/2" },
      review: { state: "done", link: "https://platform.test/c/9" },
    },
  };
  const comment = (id: number, body: string): Comment => ({
    id,
    nodeId: `IC_${id}`,
    url: `https://platform.test/c/${id}`,
    author: { login: "factory[bot]", bot: true },
    body,
    createdAt: "2026-11-08T00:00:00Z",
    updatedAt: "2026-11-08T00:00:00Z",
  });
  const fake = tracker([
    // A result in the frame with a leading disclaimer and a `Run:` line.
    comment(
      1,
      '> *This was generated by AI during triage.*\n\n## Accepted ##\n\nThe brief.\n\nRun: triage, `codex/gpt-5.5@high`, attempt 1, done.\n<!-- scriptorium:run {"run":"r1","outcome":"done"} -->',
    ),
    // A result in the footer frame.
    comment(
      2,
      '✅ **Draft PR #7** · checks green\n\n<sub>Generated by AI · implement, `codex/gpt-5.5@high`, attempt 1, done</sub>\n<!-- scriptorium:run-result {"run":"r2","outcome":"done"} -->',
    ),
    comment(
      3,
      `**Factory run: in progress**\n<!-- scriptorium:run-body -->\nDraft PR\n<!-- /scriptorium:run-body -->\n<!-- scriptorium:run ${JSON.stringify(earlier)} -->`,
    ),
  ]);
  await issueComments(fake.tracker, configuration).write(4, {
    phase: "merge",
    facts: { state: "awaiting merge" },
  });
  const body = fake.comments[2].body;
  // A link to no result comment on the issue gives no summary to show.
  assert.deepEqual(outcomes(body), [
    "**Triage:** Accepted · [result](https://platform.test/c/1)",
    "**Implement:** ✅ Draft PR #7 · checks green · [result](https://platform.test/c/2)",
  ]);
  assert.match(body, /"summary":"Accepted"/);
});

test("an earlier phase's result comment keeps its frame with a review attestation or a disclaimer of several lines", async () => {
  const earlier = {
    phases: {
      triage: { state: "done", link: "https://platform.test/c/1" },
      implement: { state: "done", link: "https://platform.test/c/2" },
      review: { state: "done", link: "https://platform.test/c/3" },
    },
  };
  const attestation =
    '<!-- repo-canon:review-attestation {"format":"repo-canon/review-attestation/v1"} -->';
  const comment = (id: number, body: string): Comment => ({
    id,
    nodeId: `IC_${id}`,
    url: `https://platform.test/c/${id}`,
    author: { login: "factory[bot]", bot: true },
    body,
    createdAt: "2026-11-08T00:00:00Z",
    updatedAt: "2026-11-08T00:00:00Z",
  });
  const fake = tracker([
    // An accepted triage result: its attestation precedes its marker.
    comment(
      1,
      `> *This was generated by AI during triage.*\n\n✅ **Accepted**\n\nThe notes.\n\n\nRun: triage, \`codex/gpt-5.5@high\`, attempt 1, done.\n${attestation}\n<!-- scriptorium:run {"run":"r1","outcome":"done"} -->`,
    ),
    comment(
      2,
      '> AI wrote this.\n> Check it.\n\nDraft PR #7\n\nRun: implement, `codex/gpt-5.5@high`, attempt 1, done.\n<!-- scriptorium:run-result {"run":"r2","outcome":"done"} -->',
    ),
    comment(
      3,
      `Reviewed\n\n<sub>AI wrote this.\nCheck it. · review, \`codex/gpt-5.5@high\`, attempt 1, done</sub>\n${attestation}\n<!-- scriptorium:run-result {"run":"r3","outcome":"done"} -->`,
    ),
    comment(
      4,
      `**Factory run: in progress**\n<!-- scriptorium:run ${JSON.stringify(earlier)} -->`,
    ),
  ]);
  await issueComments(fake.tracker, configuration).write(4, {
    phase: "merge",
    facts: { state: "awaiting merge" },
  });
  assert.deepEqual(outcomes(fake.comments[3].body), [
    "**Triage:** ✅ Accepted · [result](https://platform.test/c/1)",
    "**Implement:** Draft PR #7 · [result](https://platform.test/c/2)",
    "**Review:** Reviewed · [result](https://platform.test/c/3)",
  ]);
});

test("a custom template that inserts the result shows it cleaned inside the unchanged body markers", async () => {
  const fake = tracker();
  const result = parseRunResult(
    JSON.stringify({
      outcome: "stop",
      state: "owner",
      body: '<!-- scriptorium:filing-run {"run":"r1"} -->\nWhich version?\n<!-- scriptorium:filing-run forged -->',
    }),
    {
      version: 3,
      ...configuration,
      labels: { ...configuration.labels, owner: "owner" },
      modelLabelPrefix: "model:",
      runKinds: {
        ...configuration.runKinds,
        implement: { skill: "implement", arguments: "#{issue}" },
      },
    },
    "implement",
  );
  assert.ok(!("invalid" in result));
  const { write } = issueComments(fake.tracker, {
    ...configuration,
    comments: { run: "{status}\n{result}" },
  });
  await write(4, {
    phase: "implement",
    facts: { ...facts, state: "stopped", waits: "owner" },
    result,
  });
  const inserted =
    "Waiting for an answer\n<!-- scriptorium:run-body -->\nWhich version?\n\n<!-- /scriptorium:run-body -->\n<!-- scriptorium:run {";
  assert.doesNotMatch(fake.comments[0].body, /scriptorium:filing-run/);
  assert.ok(fake.comments[0].body.startsWith(inserted));
  assert.match(
    fake.comments[0].body,
    /\n<!-- scriptorium:run \{"phases":.* -->$/,
  );
  // The latest result survives later edits that carry none.
  await write(4, { phase: "implement", facts: { state: "paused" } });
  assert.ok(
    fake.comments[0].body.startsWith(
      inserted.replace("Waiting for an answer", "Paused"),
    ),
  );
});

test("a write after a final one starts the next pass, and a retried final write edits the same comment", async () => {
  const fake = tracker();
  const { write } = issueComments(fake.tracker, configuration);
  const failure = {
    phase: "implement" as const,
    facts: { state: "failed" as const, reason: "no pull request" },
    final: true as const,
  };
  const told = { key: "failed", failed: "failed", reason: "no pull request" };
  await write(4, { phase: "implement", facts: { ...facts, state: "running" } });
  fake.failing.add("create");
  await assert.rejects(write(4, failure, told));
  fake.failing.clear();
  // The retry finds the final run comment and posts its action once.
  await write(4, failure, told);
  await write(4, failure, told);
  assert.deepEqual(
    fake.comments.map((comment) => (run(comment) ? "run" : "action")),
    ["run", "action"],
  );
  assert.equal(lead(fake.comments[0].body), "### ❌ Failed");
  assert.match(
    fake.comments[1].body,
    /^❌ The factory run failed: no pull request\. Remove `failed` to run it again\. See \[the run comment\]\(https:\/\/platform\.test\/c\/100\)\.\n/,
  );
  // Removing the failed label to retry starts a new pass, and a new action.
  await write(4, { phase: "implement", facts: { ...facts, state: "running" } });
  await write(4, failure, told);
  assert.deepEqual(
    fake.comments.map((comment) => (run(comment) ? "run" : "action")),
    ["run", "action", "run", "action"],
  );
  assert.equal(lead(fake.comments[2].body), "### ❌ Failed");
  assert.match(
    fake.comments[2].body,
    /\n\n> \[!CAUTION\]\n> no pull request\n\n❌ Implement → ⬜ Review → ⬜ Merge\n/,
  );
  assert.doesNotMatch(fake.comments[2].body, /Triage|Review: running/);
  assert.match(fake.comments[3].body, /\(https:\/\/platform\.test\/c\/102\)/);
});

test("an unchanged write edits nothing, and the marker holds its facts without closing its HTML comment", async () => {
  const fake = tracker();
  const { write } = issueComments(fake.tracker, {
    ...configuration,
    comments: { run: "{#merge}{state}: {reason}{/merge}" },
  });
  const update = {
    phase: "merge" as const,
    facts: { state: "awaiting merge" as const, reason: "a --> b <!-- c" },
  };
  await write(4, update);
  await write(4, update);
  assert.deepEqual(fake.writes, ["create"]);
  const [text, marker] = fake.comments[0].body.split("\n");
  assert.equal(text, "awaiting merge: a --> b <!-- c");
  assert.match(marker, /^<!-- scriptorium:run \{[^<>]*\} -->$/);
  assert.equal(
    JSON.parse(marker.slice("<!-- scriptorium:run ".length, -4)).phases.merge
      .reason,
    "a --> b <!-- c",
  );
});

test("only the factory's own marked comments count as its run and action comments", async () => {
  const marked = (body: string, bot = true): Comment => ({
    id: 7,
    nodeId: "IC_7",
    url: "https://platform.test/c/7",
    author: { login: bot ? "factory[bot]" : "owner", bot },
    body,
    createdAt: "2026-11-08T00:00:00Z",
    updatedAt: "2026-11-08T00:00:00Z",
  });
  const runBody = 'Text\n<!-- scriptorium:run {"phases":{}} -->';
  const actionBody =
    'Act\n<!-- scriptorium:action {"run":1,"occasion":"failed"} -->';
  assert.ok(isFactoryComment(marked(runBody)));
  assert.ok(isFactoryComment(marked(actionBody)));
  assert.ok(
    isFactoryComment(
      marked(
        "<!-- scriptorium:hold:readiness -->\nThe factory is holding this issue: a reason.",
        false,
      ),
    ),
  );
  for (const comment of [
    marked(runBody, false),
    marked(actionBody, false),
    marked(`${runBody}\nMore`),
    marked('<!-- scriptorium:run {"phases":{}} -->\nText'),
    marked('Text\n<!-- scriptorium:run {"phases":1} -->'),
    marked("Text\n<!-- scriptorium:run {broken} -->"),
  ])
    assert.equal(isFactoryComment(comment), false, comment.body);
  // A person's comment carrying a run marker is not the pass's comment.
  const fake = tracker([marked(runBody, false)]);
  await issueComments(fake.tracker, configuration).write(4, {
    phase: "implement",
    facts: { state: "running" },
  });
  assert.deepEqual(fake.writes, ["create"]);
});

for (const [format, previous] of [
  ["legacy held", "The factory is holding this issue: release #80 is open."],
  [
    "legacy detailed",
    "The factory is holding this issue.\n\nRelease #80 is open.\n\n<details>\n<summary>Declined model candidates</summary>\n\n- Candidate awaits capacity\n\n</details>",
  ],
  ["legacy resolved", "Resolved: this reason no longer holds the issue."],
  ["new", undefined],
] as const)
  test(`a ${format} release hold keeps one comment through updates and restarts`, async () => {
    const fake = tracker();
    const marker = "<!-- scriptorium:hold:release-hold -->";
    const original = previous
      ? await fake.tracker.createComment(1, `${marker}\n${previous}`)
      : undefined;
    const writer = () => issueComments(fake.tracker, configuration);
    const hold = {
      key: "release-hold",
      reason: "release #81 is open",
    } as const;

    await writer().reconcileHolds(1, [hold]);
    assert.deepEqual(
      fake.comments.map(({ body }) => body),
      [`${marker}\n⏸️ **Held:** release #81 is open.`],
    );
    const id = original?.id ?? fake.comments[0].id;
    const restarted = writer();
    await restarted.reconcileHolds(1, [
      { ...hold, reason: "release #82 is open" },
    ]);
    assert.deepEqual(
      fake.comments.map(({ id, body }) => ({ id, body })),
      [{ id, body: `${marker}\n⏸️ **Held:** release #82 is open.` }],
    );
    await restarted.reconcileHolds(1, []);
    assert.equal(
      fake.comments[0].body,
      `${marker}\n✅ **Resolved:** this reason no longer holds the issue.`,
    );
    await writer().reconcileHolds(1, [hold]);
    assert.deepEqual(
      fake.comments.map(({ id, body }) => ({ id, body })),
      [{ id, body: `${marker}\n⏸️ **Held:** release #81 is open.` }],
    );
  });

test("a released stop's continuation lasts until work resumes, and a later phase finishes the stopped one", async () => {
  const fake = tracker();
  const { write } = issueComments(fake.tracker, configuration);
  const resume = {
    since: "2026-11-08T00:00:00Z",
    pullRequests: [
      {
        number: 42,
        headBranch: "factory/issue-4",
        state: "open" as const,
        createdAt: "2026-11-08T00:00:00Z",
      },
    ],
  };
  await write(4, { phase: "triage", facts: { ...facts, state: "running" } });
  assert.equal(passContinuation(fake.comments), undefined);
  await write(4, {
    phase: "triage",
    facts: { state: "stopped", reason: "waits in `owner`" },
    resume,
  });
  assert.deepEqual(passContinuation(fake.comments), resume);
  await write(4, { phase: "implement", facts: { ...facts, state: "running" } });
  assert.equal(passContinuation(fake.comments), undefined);
  assert.equal(
    pipeline(fake.comments[0].body),
    "✅ Triage → 🔄 Implement → ⬜ Review → ⬜ Merge",
  );
  // A finished pass continues nothing.
  await write(4, {
    phase: "implement",
    facts: { state: "stopped" },
    resume,
  });
  await write(4, { phase: "merge", facts: { state: "merged" }, final: true });
  assert.equal(passContinuation(fake.comments), undefined);
});

test("an answer between the run comment and its action clears the active request and keeps the continuation", async () => {
  const fake = tracker();
  const requests: string[] = [];
  const { write } = issueComments(
    fake.tracker,
    { ...configuration, labels: { ...configuration.labels, owner: "owner" } },
    undefined,
    undefined,
    undefined,
    {
      ...consumedJournal,
      appendActionRequest: ({ key }) => requests.push(key),
    },
  );
  const resume = { pullRequests: [], since: "2026-11-08T00:00:00Z" };
  await write(4, { phase: "implement", facts: { state: "running" } });
  await write(4, { phase: "implement", facts: {}, resume }, undefined, {
    async projectStop() {
      if (lead(fake.comments.find(run)!.body).includes("Waiting for an answer"))
        return { facts: { state: "paused", reason: "blocked by #70" } };
      return {
        facts: { state: "stopped", reason: "waits in `owner`", waits: "owner" },
        action: { key: "stop:4", stopped: "owner", owner: "owner" },
      };
    },
  });
  assert.equal(fake.comments.length, 1);
  const body = fake.comments[0]!.body;
  assert.equal(lead(body), "### ⏸️ Paused: blocked by #70");
  assert.doesNotMatch(body, /waits in `owner`|\[!IMPORTANT\]/);
  assert.deepEqual(requests, []);
  assert.deepEqual(passContinuation(fake.comments), resume);
});

test("each pass state leads with its marker and status word, and each phase shows its marker", async () => {
  const labels = {
    ...configuration.labels,
    triage: "state:triage",
    owner: "state:owner",
    carried: "state:carried",
  };
  const cases: [RunUpdate[], string, string][] = [
    [
      [{ phase: "triage", facts: { ...facts, state: "running" } }],
      "### 🔄 Triaging",
      "🔄 Triage → ⬜ Implement → ⬜ Review → ⬜ Merge",
    ],
    [
      [{ phase: "triage", facts: { state: "done" } }],
      "### ✅ Triaged",
      "✅ Triage → ⬜ Implement → ⬜ Review → ⬜ Merge",
    ],
    [
      [{ phase: "implement", facts: { ...facts, state: "running" } }],
      "### 🔄 Implementing",
      "🔄 Implement → ⬜ Review → ⬜ Merge",
    ],
    [
      [{ phase: "implement", facts: { state: "done" } }],
      "### ✅ Implemented",
      "✅ Implement → ⬜ Review → ⬜ Merge",
    ],
    [
      [
        { phase: "implement", facts: { state: "done" } },
        { phase: "review", facts: { ...facts, state: "running", round: 1 } },
      ],
      "### 🔄 Reviewing",
      "✅ Implement → 🔄 Review → ⬜ Merge",
    ],
    [
      [{ phase: "review", facts: { state: "done" } }],
      "### ✅ Reviewed",
      "⬜ Implement → ✅ Review → ⬜ Merge",
    ],
    // A merge relaunch merges, and once done leaves its PR awaiting merge.
    [
      [{ phase: "merge", facts: { ...facts, state: "running" } }],
      "### 🔄 Merging",
      "⬜ Implement → ⬜ Review → 🔄 Merge",
    ],
    [
      [{ phase: "merge", facts: { state: "done" } }],
      "### 👤 Awaiting merge",
      "⬜ Implement → ⬜ Review → 👤 Merge",
    ],
    [
      [
        {
          phase: "implement",
          facts: { state: "paused", reason: "usage limit", reset: "18:00Z" },
        },
      ],
      "### ⏸️ Paused: usage limit, resumes at 18:00Z",
      "⏸️ Implement → ⬜ Review → ⬜ Merge",
    ],
    [
      [
        {
          phase: "implement",
          facts: { state: "paused", reason: "pause threshold", reset: null },
        },
      ],
      "### ⏸️ Paused: pause threshold",
      "⏸️ Implement → ⬜ Review → ⬜ Merge",
    ],
    [
      [
        {
          phase: "implement",
          facts: {
            state: "stopped",
            reason: "waits in `state:owner`",
            waits: "state:owner",
          },
        },
      ],
      "### 👤 Waiting for an answer",
      "👤 Implement → ⬜ Review → ⬜ Merge",
    ],
    // A triage stop asks nobody.
    [
      [
        {
          phase: "triage",
          facts: {
            state: "stopped",
            reason: "waits in `state:triage`",
            waits: "state:triage",
          },
        },
      ],
      "### ⬜ Waiting for triage",
      "⬜ Triage → ⬜ Implement → ⬜ Review → ⬜ Merge",
    ],
    [
      [
        {
          phase: "triage",
          facts: { state: "stopped", waits: "state:carried" },
        },
      ],
      "### ↗️ Carried",
      "↗️ Triage → ⬜ Implement → ⬜ Review → ⬜ Merge",
    ],
    [
      [{ phase: "triage", facts: { state: "carried" } }],
      "### ↗️ Carried",
      "↗️ Triage → ⬜ Implement → ⬜ Review → ⬜ Merge",
    ],
    [
      [
        {
          phase: "merge",
          facts: { state: "awaiting merge", reason: "the PR is open" },
        },
      ],
      "### 👤 Awaiting merge",
      "⬜ Implement → ⬜ Review → 👤 Merge",
    ],
    [
      [{ phase: "merge", facts: { state: "merged" }, final: true }],
      "### ✅ Merged",
      "⬜ Implement → ⬜ Review → ✅ Merge",
    ],
    [
      [
        {
          phase: "implement",
          facts: { state: "failed", reason: "no pull request" },
          final: true,
        },
      ],
      "### ❌ Failed",
      "❌ Implement → ⬜ Review → ⬜ Merge",
    ],
  ];
  for (const [updates, leading, phases] of cases) {
    const fake = tracker();
    const { write } = issueComments(fake.tracker, {
      ...configuration,
      labels,
    });
    for (const update of updates) await write(4, update);
    const body = fake.comments[0].body;
    assert.equal(lead(body), leading);
    assert.equal(pipeline(body), phases, leading);
    assert.doesNotMatch(body, /- \[[ x]\]/);
    // Only a failure raises an alert.
    assert.equal(
      body.includes("> [!CAUTION]\n> no pull request\n"),
      leading === "### ❌ Failed",
    );
    assert.match(body, /\n<!-- scriptorium:run \{.*\} -->$/);
  }
});

test("an outcome line shows the lead line of its phase's latest result, kept until the phase runs again", async () => {
  const fake = tracker();
  const { write } = issueComments(fake.tracker, configuration);
  const long = "x".repeat(120);
  await write(4, {
    phase: "triage",
    facts: { state: "done", link: "https://platform.test/r/1" },
    result: { body: "\n  \n## Ready for implementation ##\n\nThe brief." },
  });
  await write(4, { phase: "implement", facts: { ...facts, state: "running" } });
  await write(4, {
    phase: "implement",
    facts: {
      state: "stopped",
      reason: "waits in `owner`",
      link: "https://platform.test/r/2",
    },
    result: { body: `${long}\nMore.` },
  });
  const body = fake.comments[0].body;
  const [triage, implement] = outcomes(body);
  assert.equal(
    triage,
    "**Triage:** Ready for implementation · [result](https://platform.test/r/1)",
  );
  // Cut to 100 characters with its ellipsis, then the phase's reason.
  assert.equal(
    implement,
    `**Implement:** ${"x".repeat(99)}… · waits in \`owner\` · [result](https://platform.test/r/2)`,
  );
  assert.doesNotMatch(body, /The brief|More\./);
  // A paused write keeps the summary; a later launch of the phase clears it.
  await write(4, {
    phase: "implement",
    facts: { state: "paused", reason: "usage limit" },
  });
  assert.match(
    outcomes(fake.comments[0].body)[1],
    /x… · usage limit · \[result\]/,
  );
  await write(4, {
    phase: "implement",
    facts: { ...facts, state: "running", link: undefined, summary: undefined },
  });
  assert.deepEqual(outcomes(fake.comments[0].body), [triage]);
});

test("only a heading's line loses its closing markers in a summary", async () => {
  const fake = tracker();
  await issueComments(fake.tracker, configuration).write(4, {
    phase: "review",
    facts: { state: "done", link: "https://platform.test/r/3" },
    result: { body: "Handed back for C #\nMore." },
  });
  assert.deepEqual(outcomes(fake.comments[0].body), [
    "**Review:** Handed back for C # · [result](https://platform.test/r/3)",
  ]);
});

test("a review whose round handed the work back shows as handed back while implement continues", async () => {
  const fake = tracker();
  const { write } = issueComments(fake.tracker, configuration);
  await write(4, { phase: "implement", facts: { ...facts, state: "done" } });
  await write(4, {
    phase: "review",
    facts: { ...facts, state: "running", round: 1 },
  });
  await write(4, {
    phase: "review",
    facts: { state: "done", link: "https://platform.test/r/3" },
    result: { body: "Handed back: two findings." },
  });
  await write(4, {
    phase: "implement",
    facts: { ...facts, state: "running", round: 2 },
  });
  let body = fake.comments[0].body;
  assert.equal(lead(body), "### 🔄 Implementing");
  assert.equal(pipeline(body), "🔄 Implement → 🔁 Review → ⬜ Merge");
  assert.match(footer(body)!, /attempt 1, round 2 ·/);
  await write(4, {
    phase: "review",
    facts: { ...facts, state: "running", round: 2 },
  });
  body = fake.comments[0].body;
  assert.equal(pipeline(body), "✅ Implement → 🔄 Review → ⬜ Merge");
});

test("the footer gives the time of the latest change, which a write that changes nothing keeps", async () => {
  const fake = tracker();
  let now = new Date("2026-11-21T13:19:42Z");
  const { write } = issueComments(
    fake.tracker,
    configuration,
    undefined,
    () => now,
  );
  const waiting = {
    phase: "implement" as const,
    facts: { ...facts, state: "running" as const, reason: "publishing" },
  };
  await write(4, waiting);
  assert.match(footer(fake.comments[0].body)!, / · updated 13:19Z<\/sub>$/);
  now = new Date("2026-11-21T14:05:00Z");
  await write(4, waiting);
  assert.deepEqual(fake.writes, ["create"]);
  await write(4, { phase: "implement", facts: { state: "done" } });
  assert.deepEqual(fake.writes, ["create", "update"]);
  assert.match(footer(fake.comments[0].body)!, / · updated 14:05Z<\/sub>$/);
});

test("a custom template reads the update time, which a write that changes nothing keeps", async () => {
  const fake = tracker();
  let now = new Date("2026-11-21T09:05:59Z");
  const { write } = issueComments(
    fake.tracker,
    { ...configuration, comments: { run: "{status} at {updated}" } },
    undefined,
    () => now,
  );
  const running = {
    phase: "implement" as const,
    facts: { ...facts, state: "running" as const },
  };
  await write(4, running);
  now = new Date("2026-11-21T23:40:00Z");
  await write(4, running);
  assert.equal(fake.comments[0].body.split("\n")[0], "Implementing at 09:05Z");
  await write(4, { phase: "implement", facts: { state: "done" } });
  assert.equal(fake.comments[0].body.split("\n")[0], "Implemented at 23:40Z");
});

test("a consolidated pass retains the first inline result and links an overflowing result", async () => {
  const fixture = tracker();
  const writer = issueComments(
    fixture.tracker,
    configuration,
    undefined,
    undefined,
    undefined,
    {
      tracker: "github:owner/repository",
      journalConsumed: true,
      appendActionRequest() {},
    },
  );
  const first = "a".repeat(40_000);
  const second = "b".repeat(40_000);
  const linked = "https://platform.test/c/overflow";
  async function publish(run: string, phase: RunUpdate["phase"], body: string) {
    await writer.write(1, {
      phase,
      facts: { state: "done" },
      result: { body, terminal: { run, outcome: "done" } },
      placement: {
        save() {},
        async legacy() {
          return linked;
        },
      },
    });
  }
  await publish("first", "implement", first);
  const id = fixture.comments[0]!.id;
  await publish("second", "review", second);
  assert.equal(fixture.comments.length, 1);
  assert.equal(fixture.comments[0]!.id, id);
  assert.ok(fixture.comments[0]!.body.includes(first));
  assert.ok(fixture.comments[0]!.body.includes(linked));
  assert.ok(!fixture.comments[0]!.body.includes(second));
});

const consumedJournal = {
  tracker: "github.test/owner/repository",
  journalConsumed: true,
  appendActionRequest() {},
};

test("the consolidated answer block uses the default stop address", async () => {
  const fixture = tracker();
  const writer = issueComments(
    fixture.tracker,
    { ...configuration, comments: { mention: ["owner"] } },
    undefined,
    undefined,
    undefined,
    consumedJournal,
  );
  await writer.write(
    1,
    {
      phase: "implement",
      facts: { state: "stopped" },
      mention: "maintainers",
      result: { body: "👤 **Can you approve?** · @owner, answer here" },
    },
    { key: "stop:1", stopped: "owner", owner: "owner" },
  );
  assert.match(
    fixture.comments.find(run)!.body,
    /<!-- scriptorium:answer -->\n👤 \*\*@owner, Can you approve\?\*\* The factory waits in `owner` for an answer\./,
  );
});

function consolidatedWriter(fixture: ReturnType<typeof tracker>) {
  return issueComments(
    fixture.tracker,
    configuration,
    undefined,
    undefined,
    undefined,
    consumedJournal,
  );
}

async function nearlyFullPass(space: number) {
  async function publish(padding: number) {
    const fixture = tracker();
    const writer = consolidatedWriter(fixture);
    const bodies = [
      `Triage evidence\n\n${"a".repeat(30_000)}`,
      `Implement evidence\n\n${"b".repeat(30_000 + padding)}`,
    ] as const;
    for (const [phase, body] of [
      ["triage", bodies[0]],
      ["implement", bodies[1]],
    ] as const) {
      await writer.write(1, {
        phase,
        facts: { state: "done" },
        result: { body, terminal: { run: phase, outcome: "done" } },
        placement: {
          save() {},
          legacy: async () => assert.fail("fits inline"),
        },
      });
    }
    return { fixture, bodies, size: [...fixture.comments[0]!.body].length };
  }
  const { size } = await publish(0);
  return publish(65_536 - size - space);
}

for (const space of [350, 1_000])
  test(`a model wait stays in a pass with ${space} characters left beside earlier inline evidence`, async () => {
    const { fixture, bodies } = await nearlyFullPass(space);
    const writer = consolidatedWriter(fixture);
    const report = fixture.comments[0]!;
    const brief = "codex already runs its cap of 1 agent";
    const reason = `Primary codex/gpt-5.5@high (host default) · waits · ${brief} · 1 declined candidate`;
    const holds = [
      {
        key: "model-admission" as const,
        reason,
        brief,
        details: [
          `Declined codex/gpt-alternate@high (host alternatives: ${brief})`,
        ],
      },
    ];
    const visible = () => fixture.comments[0]!.body.split("<details>")[0]!;
    await writer.reconcileHolds(1, holds);
    assert.equal(fixture.comments.length, 1, "no separate in-pass notice");
    assert.equal(fixture.comments[0]!.id, report.id);
    assert.ok([...fixture.comments[0]!.body].length <= 65_536);
    assert.ok(bodies.every((body) => fixture.comments[0]!.body.includes(body)));
    assert.ok(visible().includes(space === 350 ? `- ${brief}` : `- ${reason}`));
    const restarted = consolidatedWriter(fixture);
    await restarted.reconcileHolds(1, holds);
    assert.equal(fixture.comments.length, 1);
    await restarted.reconcileHolds(1, []);
    assert.equal(fixture.comments.length, 1);
    assert.ok(!visible().includes(brief));
    assert.ok(bodies.every((body) => fixture.comments[0]!.body.includes(body)));
  });

test("a crowded review wait links to every candidate denial and reuses the notice", async () => {
  const { fixture, bodies } = await nearlyFullPass(650);
  const writer = consolidatedWriter(fixture);
  const reason =
    "requires a provider other than the implementing provider codex";
  const sameProvider = {
    kind: "review-diversity",
    reason: "uses the implementing provider codex",
  } as const;
  const denied = {
    kind: "provider-capacity",
    reason: "claude-code already runs its cap of 1 agent",
  } as const;
  const hold = modelAdmissionHold(
    {
      stage: "review",
      primary: {
        provider: "codex",
        model: "gpt-primary",
        effort: "high",
        source: "host-default",
      },
      actual: null,
      authorization: "primary",
      reason: "review-diversity",
      primaryDenial: sameProvider,
      diversity: { implementedBy: "codex", outcome: "waiting" },
      declined: [1, 2, 3, 4].map((number) => ({
        model: {
          provider: "claude-code",
          model: `claude-alternative-${number}`,
          effort: "high",
        },
        authorization: "host-alternatives",
        denial: denied,
      })),
    },
    reason,
  );
  await writer.reconcileHolds(1, [hold]);
  const report = fixture.comments.find(run)!;
  assert.ok(report.body.includes(reason));
  assert.ok([...report.body].length <= 65_536);
  assert.ok(bodies.every((body) => report.body.includes(body)));
  const notice = fixture.comments.find((comment) => comment.id !== report.id);
  assert.ok(notice);
  assert.ok(report.body.includes(`[Declined model candidates](${notice.url})`));
  assert.ok(
    notice.body.includes(
      `Declined codex/gpt-primary@high (primary: ${sameProvider.reason})`,
    ),
  );
  for (const number of [1, 2, 3, 4])
    assert.ok(
      notice.body.includes(
        `Declined claude-code/claude-alternative-${number}@high (host alternatives: ${denied.reason})`,
      ),
    );

  const restarted = consolidatedWriter(fixture);
  const writes = fixture.writes.length;
  await restarted.reconcileHolds(1, [hold]);
  assert.equal(fixture.writes.length, writes);
  await restarted.reconcileHolds(1, []);
  assert.ok(!report.body.includes(notice.url));
  assert.match(
    notice.body,
    /✅ \*\*Resolved:\*\* this reason no longer holds the issue/,
  );
});

for (const space of [350, 650, 1_000])
  test(`a fallback launch and terminal result keep their placement with ${space} characters left beside earlier inline evidence`, async () => {
    const modelDecision: NonNullable<RunUpdate["facts"]["modelDecision"]> = {
      stage: "review",
      primary: {
        provider: "codex",
        model: "gpt-5.5",
        effort: "high",
        source: "host-default",
      },
      actual: {
        provider: "claude-code",
        model: "claude-opus-5-5",
        effort: "medium",
      },
      reason: "provider-denied",
      authorization: "host-alternatives",
      primaryDenial: {
        kind: "provider-capacity",
        reason: "codex already runs its cap of 1 agent",
      },
      declined: [1, 2, 3].map((index) => ({
        model: {
          provider: "codex",
          model: `gpt-candidate-${index}`,
          effort: "high",
        },
        authorization: "host-alternatives",
        denial: {
          kind: "provider-capacity",
          reason: "codex already runs its cap of 1 agent",
        },
      })),
    };
    // The same launch and result without a model decision is the control.
    async function deliver(decision?: typeof modelDecision) {
      const { fixture, bodies } = await nearlyFullPass(space);
      const review = {
        ...modelDecision.actual,
        attempt: 1,
        round: 1,
        ...(decision && { modelDecision: decision }),
      };
      await consolidatedWriter(fixture).write(1, {
        phase: "review",
        facts: { ...review, state: "running" },
      });
      const launch = fixture.comments[0]!.body;
      const placements: string[] = [];
      const published = await consolidatedWriter(fixture)
        .write(1, {
          phase: "review",
          facts: { ...review, state: "done" },
          result: {
            body: `Reviewed\n\n${"c".repeat(300)}`,
            terminal: { run: "review", outcome: "done" },
          },
          placement: {
            save: (placement) => placements.push(placement),
            legacy: async () => "https://platform.test/c/review",
          },
        })
        .then(
          () => true,
          (error) => {
            assert.ok(error instanceof CommentPublicationHold);
            return false;
          },
        );
      const report = fixture.comments[0]!.body;
      return { bodies, launch, report, placements, published };
    }
    const control = await deliver();
    const reported = await deliver(modelDecision);
    assert.equal(reported.published, control.published);
    assert.deepEqual(reported.placements, control.placements);
    for (const body of [reported.launch, reported.report]) {
      assert.ok([...body].length <= 65_536);
      assert.ok(reported.bodies.every((evidence) => body.includes(evidence)));
    }
    const brief =
      /\*\*Review model:\*\* Primary codex\/gpt-5\.5@high · runs claude-code\/claude-opus-5-5@medium · host alternatives\n/;
    const summary =
      /\*\*Review model:\*\* Primary codex\/gpt-5\.5@high \(host default\) · runs claude-code\/claude-opus-5-5@medium · host alternatives · .* · 3 declined candidates\n/;
    // With no room even for the brief summary, the launch publishes as its
    // control does; its footer still names the model that runs.
    if (space === 350)
      assert.match(reported.launch, /`claude-code\/claude-opus-5-5@medium`/);
    else assert.match(reported.launch, summary);
    if (!reported.published) return;
    assert.ok(
      reported.report.includes(
        reported.placements[0] === "inline"
          ? "c".repeat(300)
          : "https://platform.test/c/review",
      ),
    );
    if (space === 1_000) assert.match(reported.report, brief);
  });

for (const excess of [0, 1]) {
  test(`result at the complete comment capacity plus ${excess} character(s) uses the expected placement`, async () => {
    async function publish(padding: number) {
      const fixture = tracker();
      const writer = consolidatedWriter(fixture);
      const published: string[] = [];
      for (const [phase, run, body] of [
        ["implement", "first", `First\n\n${"a".repeat(30_000)}`],
        ["review", "second", `Second\n\n${"b".repeat(30_000 + padding)}`],
      ] as const) {
        await writer.write(1, {
          phase,
          facts: { state: "done" },
          result: { body, terminal: { run, outcome: "done" } },
          placement: {
            save: (placement) => published.push(placement),
            legacy: async () => "https://platform.test/c/legacy",
          },
        });
      }
      return { size: [...fixture.comments[0]!.body].length, published };
    }
    const { size } = await publish(0);
    const final = await publish(65_536 - size + excess);
    assert.deepEqual(final.published, ["inline", excess ? "linked" : "inline"]);
    if (!excess) assert.equal(final.size, 65_536);
  });
}

test("a linked-form hold retains the selected placement and previous inline result across restart", async () => {
  const fixture = tracker();
  const body = "a".repeat(60_000);
  await consolidatedWriter(fixture).write(1, {
    phase: "implement",
    facts: { state: "done" },
    result: { body, terminal: { run: "first", outcome: "done" } },
    placement: { save() {}, legacy: async () => assert.fail("the body fits") },
  });
  const savedBody = fixture.comments[0]!.body;
  let selected: "inline" | "linked" | undefined;
  async function publish(legacy: string, text: string) {
    await consolidatedWriter(fixture).write(1, {
      phase: "review",
      facts: { state: "done", reason: text },
      result: {
        body: "b".repeat(45_000),
        terminal: { run: "second", outcome: "done" },
      },
      placement: {
        selected,
        save: (placement) => {
          selected = placement;
        },
        legacy: async () => legacy,
      },
    });
  }
  const link = `https://platform.test/c/${"x".repeat(1050)}`;
  await assert.rejects(
    publish(link, "R".repeat(1_000)),
    CommentPublicationHold,
  );
  assert.equal(selected, "linked");
  assert.equal(fixture.comments[0]!.body, savedBody);
  await publish(link, "");
  assert.ok(fixture.comments[0]!.body.includes(body));
  assert.ok(fixture.comments[0]!.body.includes(link));
});

test("pre-claim notices are reused and in-pass holds keep the report and its active action", async () => {
  const fixture = tracker();
  const writer = consolidatedWriter(fixture);
  await writer.reconcileHolds(1, [
    { key: "model-label", reason: "Choose an available model" },
  ]);
  const notice = fixture.comments[0]!.id;
  await writer.reconcileHolds(1, [
    { key: "readiness", reason: "Refresh the ready label" },
    { key: "parent-readiness", reason: "Approve the parent" },
  ]);
  assert.equal(fixture.comments.length, 1);
  assert.equal(fixture.comments[0]!.id, notice);
  assert.match(
    fixture.comments[0]!.body,
    /Refresh the ready label.*Approve the parent/,
  );
  await writer.write(
    1,
    { phase: "implement", facts: { state: "stopped" }, mention: "maintainers" },
    { key: "gate", gate: "gate:owner-review" },
  );
  const report = fixture.comments[1]!.id;
  const restarted = consolidatedWriter(fixture);
  await restarted.reconcileHolds(1, [
    { key: "readiness", reason: "Refresh the ready label" },
  ]);
  assert.equal(fixture.comments.length, 2);
  assert.equal(fixture.comments[1]!.id, report);
  assert.match(fixture.comments[0]!.body, /Resolved/);
  assert.match(fixture.comments[1]!.body, /Remove it|remove it/);
  assert.match(fixture.comments[1]!.body, /Refresh the ready label/);
  await restarted.reconcileHolds(1, []);
  const settled = fixture.comments[1]!.body;
  assert.doesNotMatch(
    settled.split("<details>")[0]!,
    /Refresh the ready label/,
  );
  assert.match(settled, /Hold observed: Refresh the ready label/);
});

test("model waits use the consolidated pass while active and a reusable notice between passes", async () => {
  const fixture = tracker();
  const writer = consolidatedWriter(fixture);
  const hold = {
    key: "model-admission",
    reason: "Primary codex/gpt-5.5@high (host default) · waits",
    details: ["Declined claude-code/claude-sonnet-5-5@medium (provider held)"],
  } as const;
  const holds = [{ ...hold, details: [...hold.details] }];
  const phase = "implement";
  await writer.write(1, { phase, facts: { state: "running" } });
  await writer.reconcileHolds(1, holds);
  assert.equal(fixture.comments.length, 1);
  assert.match(fixture.comments[0]!.body, /Primary codex.*waits/);
  assert.match(
    fixture.comments[0]!.body,
    /<details>[\s\S]*Declined claude-code/,
  );

  await writer.reconcileHolds(1, []);
  const resolved = fixture.comments[0]!.body;
  assert.doesNotMatch(resolved.split("<details>")[0]!, /Primary codex/);
  assert.match(resolved, /Hold observed: Primary codex/);
  await writer.write(1, { phase, facts: { state: "failed" }, final: true });
  const finalized = fixture.comments[0]!.body;
  const restarted = consolidatedWriter(fixture);
  await restarted.reconcileHolds(1, holds);
  const notice = fixture.comments[1]!;
  assert.match(notice.body, /Primary codex.*waits/);
  assert.match(notice.body, /<details>[\s\S]*Declined claude-code/);
  assert.ok(isFactoryComment(notice));
  await restarted.reconcileHolds(1, []);
  assert.equal(fixture.comments.length, 2);
  assert.equal(fixture.comments[1]!.id, notice.id);
  assert.match(fixture.comments[1]!.body, /Resolved/);
  assert.equal(fixture.comments[0]!.body, finalized);
});

test("a reporter pointer is addressed only to the verified issue author and deduplicated across writer restarts", async () => {
  const fixture = tracker();
  const labels = { ...configuration.labels, reporter: "state:reporter" };
  const action = stopAction("ask-1", labels.reporter, labels, { triage: true });
  const update = {
    phase: "triage",
    facts: { state: "stopped" },
    mention: "author",
  } as const;
  await consolidatedWriter(fixture).write(1, update, action);
  const first = fixture.comments[0]!;
  await consolidatedWriter(fixture).write(1, update, action);
  assert.equal(fixture.comments.length, 2);
  assert.match(fixture.comments[1]!.body.split("\n")[0]!, /^@reporter,.*reply/);
  assert.ok(fixture.comments[1]!.body.includes(first.url));
  await consolidatedWriter(fixture).write(1, update, {
    ...action,
    key: "ask-2",
  });
  fixture.issue.author = { login: "automation[bot]", bot: true };
  await consolidatedWriter(fixture).write(1, update, {
    ...action,
    key: "ask-3",
  });
  assert.equal(fixture.comments.length, 3);
  assert.ok(
    !fixture.comments.some((comment) => comment.body.includes("@automation")),
  );
});

test("a host declaring a consumed journal keeps configured run and action template inputs", async () => {
  const fixture = tracker();
  const records = new Map<string, string>();
  const writer = () =>
    issueComments(
      fixture.tracker,
      {
        ...configuration,
        comments: {
          run: "{#implement}[Phase]({link}){/implement}\n{result}",
          action: "Act on {link}: {summary}",
          mention: ["owner"],
        },
      },
      undefined,
      undefined,
      undefined,
      {
        ...consumedJournal,
        appendActionRequest(record) {
          assert.ok(
            fixture.comments.some((comment) =>
              comment.body.startsWith("Act on"),
            ),
          );
          records.set(record.key, JSON.stringify(record));
        },
      },
    );
  const result = "👤 **@owner, Why is this failing?**";
  const url = "https://platform.test/results/4";
  const update = {
    phase: "implement",
    facts: { state: "stopped", link: url },
    mention: "maintainers",
    result: { body: result },
  } as const;
  const action = {
    key: "request",
    owner: "state:owner",
    stopped: "state:owner",
  };
  await writer().write(1, update, action);
  const [report, pointer] = fixture.comments;
  assert.equal(writer().consolidates, false);
  assert.ok(report!.body.includes(`[Phase](${url})`));
  assert.ok(
    report!.body.includes(
      `<!-- scriptorium:run-body -->\n${result}\n<!-- /scriptorium:run-body -->`,
    ),
  );
  assert.equal(
    lead(pointer!.body),
    `Act on ${report!.url}: 👤 @owner, Why is this failing?`,
  );
  await writer().write(1, update, action);
  await writer().write(1, update, { ...action, key: "second request" });
  assert.equal(fixture.comments.length, 3);
  assert.equal(records.size, 2);
  assert.ok([...records.values()].every((record) => !record.includes(result)));
});

test("a journal append interrupted after its question is published is retried with the same key", async () => {
  const fixture = tracker();
  const records: string[] = [];
  let failing = true;
  const writer = () =>
    issueComments(
      fixture.tracker,
      configuration,
      undefined,
      undefined,
      undefined,
      {
        ...consumedJournal,
        appendActionRequest(record) {
          assert.ok(fixture.comments[0]!.body.includes(question));
          if (failing) throw new Error("journal append interrupted");
          records.push(record.key);
        },
      },
    );
  const question = "Which database should the test use?";
  const update = {
    phase: "implement",
    facts: { state: "stopped", waits: "state:owner" },
    result: { body: question, terminal: { run: "ask", outcome: "stop" } },
    placement: {
      selected: "inline",
      save() {},
      legacy: async () => assert.fail("the question fits"),
    },
  } as const;
  const action = {
    key: "request",
    owner: "state:owner",
    stopped: "state:owner",
  };
  await assert.rejects(writer().write(1, update, action), /interrupted/);
  assert.deepEqual(records, []);
  failing = false;
  await writer().write(1, update, action);
  await writer().write(1, update, action);
  assert.equal(fixture.comments.length, 1);
  assert.equal(records.length, 2);
  assert.equal(new Set(records).size, 1);
});
