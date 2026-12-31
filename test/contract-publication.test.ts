import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PlatformError,
  type ConnectionWithLinkAdditions,
} from "@lutzseverino/postern";
import { repositoryPlatform } from "../src/platform.ts";
import {
  parseRunResult,
  resultPost,
  type RunResult,
} from "../src/run-result.ts";
import { reviewAttestation } from "../src/review-attestation.ts";
import {
  contractResultHold,
  currentGrantNotice,
  triageBacked,
} from "../src/contract-result.ts";
import { grantResultFormat } from "../src/contract-result-v5.ts";
import {
  readContractMode,
  ContractPublicationHold,
  ContractPublicationStop,
  digest,
} from "../src/contract-protocol.ts";
import type {
  Publication,
  PublicationProgress,
} from "../src/contract-publication.ts";
import {
  canonical,
  contractFixture,
  contractConfiguration,
  brief,
  directTicket,
} from "./contract-fixture.ts";

import v5 from "./fixtures/issue-contract-v5.json" with { type: "json" };

const run = {
  id: "triage-7",
  kind: "triage" as const,
  provider: "codex",
  model: "gpt-6.1-sol",
  effort: "high",
  attempt: 1,
};
const canonLine =
  '<!-- repo-canon:run {"format":"repo-canon/run/v1","run":"triage-7"} -->';
const post = (
  configuration = contractConfiguration,
  labels = ["type:enhancement", "model:gpt-6.1-sol"],
) =>
  resultPost(
    {
      outcome: "done",
      state: "state:ready",
      labels,
      body: `✅ **Brief ready**\n\n${brief}\n\n**Seams:** No trigger`,
    },
    run,
    configuration,
  );
function setup(configuration = contractConfiguration) {
  const fixture = contractFixture();
  const unused = () => {
    throw new Error("unexpected port");
  };
  const connection = fixture.wrap({
    repository: {
      platform: "github",
      host: "github.com",
      path: "acme/widgets",
    },
    issueTracker: { capabilities: { bodyEditTime: true } },
    access: {
      request: unused,
      async role() {
        return "admin";
      },
    },
  } as unknown as ConnectionWithLinkAdditions);
  fixture.evaluate();
  const platform = () => repositoryPlatform(connection, configuration);
  const clock = { now: new Date("2026-10-09T00:00:00Z") };
  let checkpoint: Publication | undefined;
  const resume = (): PublicationProgress => ({
    state: structuredClone(checkpoint),
    now: () => clock.now,
    save(state) {
      checkpoint = structuredClone(state);
    },
  });
  return {
    fixture,
    connection,
    clock,
    platform,
    resume,
    get checkpoint() {
      return checkpoint;
    },
  };
}
const dispatches = ({ fixture }: ReturnType<typeof setup>) =>
  fixture.writes.filter((write) => write === "dispatch").length;

test("notice-free prepared intake publishes evidence before waiting for evaluation", async () => {
  const { decideIssueContract } = await import(
    new URL("../vendor/repo-canon/validate-issue-contract.mjs", import.meta.url)
      .href
  );
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.issue.labels = ["type:bug", "state:triage"];
  s.fixture.issue.body =
    "### Steps to reproduce\n\nRun the factory.\n\n### Expected behavior\n\nPublish the brief.\n\n### Actual behavior\n\nPublication holds.\n";
  const decision = decideIssueContract({
    issue: {
      ...s.fixture.issue,
      labels: s.fixture.issue.labels.map((name) => ({ name })),
    },
    comments: [],
    issueEvents: [],
    permissions: {},
    event: { kind: "opened", actor: "owner" },
  });
  assert.equal(decision.message, "Valid bug report.");
  assert.equal(decision.feedback, null);
  s.fixture.controls.missingResult = decision.feedback === null;
  assert.equal(await s.platform().postResult(4, post(), s.resume()), null);
  assert.equal(s.fixture.comments.length, 1);
  assert.match(s.fixture.comments[0].body, /Agent Brief/);
  assert.deepEqual(
    s.fixture.comments[0].body
      .split("\n")
      .filter((line) => line.startsWith("<!-- ")),
    [canonLine, '<!-- scriptorium:run {"run":"triage-7","outcome":"done"} -->'],
  );
  assert.equal(dispatches(s), 1);
  assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  assert.equal(await s.platform().postResult(4, post(), s.resume()), null);
  assert.equal(s.fixture.comments.length, 1);
  assert.equal(dispatches(s), 1);
});

test("an interrupted evaluation response does not repeat either prepared request", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.evaluation = false;
  s.fixture.controls.missingResult = true;
  const request = s.connection.access.request;
  s.connection.access.request = async (input) => {
    const response = await request(input);
    if (input.path.endsWith("/dispatches"))
      throw new Error("lost dispatch response");
    return response;
  };
  const publish = () => s.platform().postResult(4, post(), s.resume());
  await assert.rejects(publish(), /lost dispatch response/);
  assert.equal(await publish(), null);
  s.clock.now = new Date(s.clock.now.getTime() + 60 * 60_000);
  await assert.rejects(publish(), /lost dispatch response/);
  assert.equal(await publish(), null);
  assert.equal(dispatches(s), 2);
  assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
});

for (const disclosure of [undefined, "Triage by the factory"]) {
  test(`body publication carries the full footer before intake and passes Canon with ${disclosure ?? "default disclosure"}`, async () => {
    const { decideIssueContract } = await import(
      new URL(
        "../vendor/repo-canon/validate-issue-contract.mjs",
        import.meta.url,
      ).href
    );
    const configuration = {
      ...contractConfiguration,
      comments: { triageDisclaimer: disclosure },
    };
    const s = setup(configuration);
    const original = s.fixture.issue.body;
    const requested = post(configuration);
    assert.ok(await s.platform().postResult(4, requested, s.resume()));
    const footer = `<sub>${disclosure ?? "Generated by AI during triage"} · triage, \`codex/gpt-6.1-sol@high\`, attempt 1, done</sub>`;
    const [published, intake] = s.fixture.issue.body.split(
      "\n\n## Original request\n\n",
    );
    assert.equal(intake, original);
    assert.ok(published.startsWith("✅ **Brief ready**\n\n## Agent Brief"));
    assert.deepEqual(
      published.split("\n").filter((line) => line.startsWith("<!-- ")),
      [canonLine],
    );
    assert.equal(published.split("\n\n").at(-1), footer);
    assert.equal(published, requested.triage?.brief);
    const evidence = s.fixture.comments.find((c) =>
      c.body.includes("triage-attestation"),
    )!;
    const [evidenceBody, evidenceFooter, ...markers] = evidence.body
      .split("\n")
      .filter(Boolean);
    assert.equal(evidenceBody, "Triage evidence for the exact body revision.");
    assert.equal(evidenceFooter, footer);
    assert.equal(markers.length, 2);
    assert.ok(markers.every((line) => line.startsWith("<!--")));

    // The installed validator, with the published bytes and authenticated
    // intake, must select a structurally valid body contract, regardless of footer wording.
    const snapshot = structuredClone(canonical.cases[2].snapshot);
    snapshot.issue.body = s.fixture.issue.body;
    snapshot.issue.labels = ["type:enhancement"];
    snapshot.comments = [];
    snapshot.issueEvents = [];
    snapshot.contractSources.record = {
      ...snapshot.contractSources.record,
      migrated: true,
      retired: true,
      intake: { original, author: "reporter", writerRun: null },
      publication: undefined,
    };
    snapshot.seamsBoundary = {
      tag: "v0.26.0",
      commit: "a".repeat(40),
      publishedAt: "2026-10-01T00:00:00Z",
    };
    const decision = decideIssueContract(snapshot);
    assert.equal(decision.exitCode, 0, decision.message);
    assert.match(decision.message, /^Valid triaged Agent Brief[.;]/);
  });
}

for (const boundary of [
  "ledger",
  "body",
  "after-body",
  "comment",
  "after-comment",
  "dispatch",
  "labels",
  "edits",
])
  test(`publication recovers after ${boundary} failure without duplicate evidence/body/ready events`, async () => {
    const s = setup();
    s.fixture.controls.fail = boundary;
    await assert.rejects(
      s.platform().postResult(4, post(), s.resume()),
      new RegExp(`interrupted ${boundary}`),
    );
    const link = await s.platform().postResult(4, post(), s.resume());
    assert.match(link!, /github.com/);
    assert.equal(s.checkpoint?.readyRequested, true);
    assert.equal(s.fixture.writes.filter((w) => w === "body").length, 1);
    assert.equal(s.fixture.writes.filter((w) => w === "attestation").length, 1);
    assert.equal(
      s.fixture.changes.filter((c) => c.label === "state:ready").length,
      1,
    );
    assert.equal(s.fixture.issue.body.split("## Original request").length, 2);
    const proof = structuredClone(s.fixture.record!.publication);
    await s.platform().postResult(4, post(), s.resume());
    assert.deepEqual(s.fixture.record!.publication, proof);
    assert.equal(
      s.fixture.changes.filter((c) => c.label === "state:ready").length,
      1,
    );
  });

for (const mode of ["prepared", "body"] as const)
  test(`a retained ${mode} brief completes from its pre-Canon rendering after restart`, async () => {
    const s = setup();
    s.fixture.controls.mode = mode;
    s.fixture.controls.fail = mode === "prepared" ? "after-comment" : "body";
    const current = post();
    const oldRendering = (text: string) => text.replace(`${canonLine}\n\n`, "");
    await assert.rejects(
      s.platform().postResult(
        4,
        {
          ...current,
          comment: oldRendering(current.comment),
          triage: {
            ...current.triage!,
            brief: oldRendering(current.triage!.brief),
          },
        },
        s.resume(),
      ),
      /interrupted/,
    );
    const retained =
      mode === "prepared"
        ? s.checkpoint?.evidenceIntent?.body
        : s.checkpoint?.body;
    assert.ok(retained);
    assert.doesNotMatch(retained, /<!-- repo-canon:run /);
    assert.ok(await s.platform().postResult(4, current, s.resume()));
    if (mode === "prepared") {
      assert.deepEqual(
        s.fixture.comments.map((comment) => comment.body),
        [retained],
      );
    } else {
      assert.equal(s.fixture.issue.body, retained);
      assert.equal(
        s.fixture.writes.filter((write) => write === "body").length,
        1,
      );
    }
    assert.equal(
      s.fixture.changes.filter((change) => change.label === "state:ready")
        .length,
      1,
    );
  });

test("no readiness precedes the body notice or the matching proof notice", async () => {
  const s = setup();
  s.fixture.controls.evaluation = false;
  assert.equal(await s.platform().postResult(4, post(), s.resume()), null);
  assert.equal(s.fixture.writes.includes("body"), true);
  assert.equal(s.fixture.writes.includes("attestation"), false);
  assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  s.fixture.controls.evaluation = true;
  s.fixture.controls.fail = "dispatch";
  await assert.rejects(
    s.platform().postResult(4, post(), s.resume()),
    /interrupted dispatch/,
  );
  assert.equal(s.fixture.writes.includes("attestation"), true);
  assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  assert.ok(await s.platform().postResult(4, post(), s.resume()));
});

test("a concurrent human edit is held instead of overwritten on retry", async () => {
  const s = setup();
  s.fixture.controls.fail = "body";
  await assert.rejects(s.platform().postResult(4, post(), s.resume()));
  s.fixture.issue.body = "Human replacement";
  s.fixture.edits.I_4 = { id: "HUMAN_EDIT", editedAt: "2026-10-08T01:01:00Z" };
  await assert.rejects(
    s.platform().postResult(4, post(), s.resume()),
    /changed before body publication/,
  );
  assert.equal(s.fixture.issue.body, "Human replacement");
  assert.equal(s.fixture.writes.includes("attestation"), false);
});

for (const tamper of ["body", "attestation", "restore", "delete"])
  test(`a ${tamper} change after evidence never replays old acceptance`, async () => {
    const s = setup();
    s.fixture.controls.fail = "dispatch";
    await assert.rejects(s.platform().postResult(4, post(), s.resume()));
    const evidence = s.fixture.comments.find((c) =>
      c.body.includes("triage-attestation"),
    )!;
    if (tamper === "body") s.fixture.edits.I_4.id = "OTHER_BODY_EDIT";
    if (tamper === "attestation") evidence.body += " edited";
    if (tamper === "restore")
      s.fixture.edits[evidence.nodeId!] = {
        id: "OTHER_ATTEST_EDIT",
        editedAt: "2026-10-08T01:03:00Z",
      };
    if (tamper === "delete")
      s.fixture.comments.splice(s.fixture.comments.indexOf(evidence), 1);
    await assert.rejects(
      s.platform().postResult(4, post(), s.resume()),
      ContractPublicationHold,
    );
    assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  });

test("same or unknown factory intake writer holds, while independent authenticated provenance qualifies", async () => {
  for (const writer of [null, "triage-7", "intake-1"]) {
    const s = setup();
    s.fixture.issue.author = { login: "factory[bot]", bot: true };
    const filing =
      '<!-- repo-canon:run {"format":"repo-canon/run/v1","run":"intake-1"} -->';
    if (writer === "intake-1") s.fixture.issue.body += `\n\n${filing}`;
    const original = s.fixture.issue.body;
    const sourceEdit = s.fixture.edits.I_4;
    s.fixture.record = {
      issue: "I_4",
      cutoff: "a".repeat(40),
      migrated: false,
      retired: false,
      intake: {
        original: s.fixture.issue.body,
        author: "factory[bot]",
        sourceEdit,
        writerRun: writer,
        writerProof: writer
          ? {
              repository: "acme/widgets",
              issue: "I_4",
              run: writer,
              sourceEdit,
            }
          : null,
      },
    };
    if (writer !== "intake-1")
      await assert.rejects(
        s.platform().postResult(4, post(), s.resume()),
        /same or unknown writer/,
      );
    else {
      assert.ok(await s.platform().postResult(4, post(), s.resume()));
      const [published, intake] = s.fixture.issue.body.split(
        "\n\n## Original request\n\n",
      );
      assert.ok(published.includes(canonLine));
      assert.equal(intake, original);
      assert.equal(s.fixture.record!.intake!.writerRun, "intake-1");
    }
  }
});

test("prepared publication remains immutable alongside report progress, and a cutoff holds its retry", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.missingResult = true;
  assert.equal(await s.platform().postResult(4, post(), s.resume()), null);
  s.fixture.controls.missingResult = false;
  assert.ok(await s.platform().postResult(4, post(), s.resume()));
  const evidence = structuredClone(s.fixture.comments[0]);
  const platform = s.platform();
  await platform.comments.write(4, {
    phase: "triage",
    facts: { state: "done" },
    result: { body: brief },
  });
  await platform.comments.write(4, {
    phase: "implement",
    facts: { state: "running" },
    result: { body: "Implementation result" },
  });
  await platform.comments.write(4, {
    phase: "review",
    facts: { state: "stopped" },
    resume: { pullRequests: [] },
  });
  await s
    .platform()
    .comments.write(4, { phase: "review", facts: { state: "running" } });
  assert.deepEqual(s.fixture.comments[0], evidence);
  assert.equal(
    s.fixture.comments.filter((c) => c.body.includes('"phases":')).length,
    1,
  );
  s.fixture.controls.mode = "body";
  await assert.rejects(
    s.platform().postResult(4, post(), s.resume()),
    /mode changed/,
  );
  assert.deepEqual(s.fixture.comments[0], evidence);
  assert.equal(s.fixture.writes.includes("body"), false);
});

test("a cached pass mode does not hide a mode change before the body write", async () => {
  const s = setup();
  const platform = s.platform();
  const original = s.fixture.issue.body;
  await platform.readIssues(s.clock.now, new Set([4]));
  const addLabels = s.connection.issueTracker.addLabels;
  s.connection.issueTracker.addLabels = async (...args) => {
    await addLabels(...args);
    s.fixture.controls.mode = "prepared";
  };
  await assert.rejects(
    platform.postResult(4, post(), s.resume()),
    /Contract mode changed before body write/,
  );
  assert.equal(s.fixture.issue.body, original);
  assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  assert.ok(!s.fixture.writes.includes("body"));
});

test("stop and failed results never replace body contracts", async () => {
  const s = setup(),
    body = s.fixture.issue.body;
  await s
    .platform()
    .postResult(
      4,
      resultPost(
        { outcome: "stop", state: "state:owner", body: "Question" },
        run,
        contractConfiguration,
      ),
    );
  await s
    .platform()
    .postResult(
      4,
      resultPost(
        { outcome: "failed", reason: "failed", body: "Failure" },
        { ...run, id: "another" },
        contractConfiguration,
      ),
    );
  assert.equal(s.fixture.issue.body, body);
  assert.equal(s.fixture.writes.includes("body"), false);
});

test("unknown mode and old-host/new-validator formats fail closed", async () => {
  const s = setup();
  s.fixture.controls.mode = "unknown";
  await assert.rejects(
    readContractMode(s.connection),
    /Unknown or conflicting/,
  );
  assert.equal(s.fixture.writes.length, 0);
});

test("an edited result marker cannot be adopted as a successful legacy retry", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  await s.platform().postResult(4, post(), s.resume());
  const evidence = s.fixture.comments[0];
  evidence.body += " changed";
  await assert.rejects(
    s.platform().postResult(4, post(), s.resume()),
    /Legacy evidence was deleted or edited|Evidence publication has conflicting or edited/,
  );
  assert.equal(s.fixture.comments.length, 1);
});

test("a selected evidence identity resembling a report is never a report upsert target", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  await s.platform().postResult(4, post(), s.resume());
  const evidence = s.fixture.comments[0];
  evidence.body =
    'Edited proof\n<!-- scriptorium:run {"phases":{"triage":{"state":"done"}}} -->';
  s.fixture.comments.push({
    id: 9999,
    nodeId: "FEEDBACK",
    author: { login: "github-actions[bot]", bot: true },
    url: "result",
    createdAt: evidence.createdAt,
    updatedAt: evidence.updatedAt,
    body: `<!-- repo-canon:issue-contract-state ${JSON.stringify({ source: { type: "comment", id: String(evidence.id) } })} -->`,
  });
  const bytes = evidence.body;
  await s
    .platform()
    .comments.write(4, { phase: "implement", facts: { state: "running" } });
  assert.equal(evidence.body, bytes);
  assert.equal(s.fixture.comments.length, 3);
  assert.equal(digest(evidence.body), digest(bytes));
});

test("body mode refuses an old or unknown validator before replacing intake", async () => {
  for (const format of [
    "repo-canon/issue-contract-state/v1",
    "repo-canon/issue-contract-state/v6",
  ]) {
    const s = setup();
    s.fixture.controls.format = format;
    s.fixture.evaluate();
    const original = s.fixture.issue.body;
    await assert.rejects(
      s.platform().postResult(4, post(), s.resume()),
      /supported well-formed v2 validator/,
    );
    assert.equal(s.fixture.issue.body, original);
    assert.equal(s.fixture.writes.includes("attestation"), false);
    assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  }
});

test("body evidence survives the report's implement/review, stop/resume and replacement result journey", async () => {
  const s = setup();
  await s.platform().postResult(4, post(), s.resume());
  const original = s.fixture.issue.body;
  const evidence = structuredClone(
    s.fixture.comments.find((c) => c.body.includes("triage-attestation"))!,
  );
  const association = structuredClone(s.fixture.result!.factoryTriage);
  const event = s.fixture.result!.reviewEventId;
  for (const [phase, state] of [
    ["triage", "done"],
    ["implement", "running"],
    ["implement", "done"],
    ["review", "stopped"],
    ["review", "running"],
    ["review", "done"],
  ] as const) {
    await s.platform().comments.write(4, {
      phase,
      facts: { state },
      result: { body: `Latest ${phase} ${state}` },
      ...(state === "stopped" && { resume: { pullRequests: [] } }),
    });
  }
  assert.equal(
    s.fixture.comments.filter((c) => c.body.includes('"phases":')).length,
    1,
  );
  assert.equal(s.fixture.issue.body, original);
  assert.deepEqual(
    s.fixture.comments.find((c) => c.id === evidence.id),
    evidence,
  );
  assert.deepEqual(s.fixture.result!.factoryTriage, association);
  assert.equal(s.fixture.result!.reviewEventId, event);
  assert.equal(s.fixture.result!.status, "approved");
});

test("prepared publication permits absent results but holds unknown and conflicting validator protocols", async () => {
  for (const format of [
    undefined,
    "repo-canon/issue-contract-state/v2",
    "repo-canon/issue-contract-state/v6",
  ]) {
    const s = setup();
    s.fixture.controls.mode = "prepared";
    if (format) s.fixture.controls.format = format;
    else s.fixture.controls.missingResult = true;
    if (!format) {
      assert.equal(await s.platform().postResult(4, post(), s.resume()), null);
      assert.equal(s.fixture.comments.length, 1);
    } else {
      await assert.rejects(
        s.platform().postResult(4, post(), s.resume()),
        /protocol/,
      );
      assert.equal(s.fixture.comments.length, 0);
    }
    assert.equal(s.fixture.writes.includes("attestation"), false);
    assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  }
});

test("prose may discuss Agent Brief and Original request while their duplicate sections hold", async () => {
  const s = setup();
  s.fixture.issue.body =
    "Please preserve Original request and Agent Brief provenance.\n";
  s.fixture.evaluate();
  const requested = resultPost(
    {
      outcome: "done",
      state: "state:ready",
      labels: ["type:enhancement"],
      body: `${brief}\n\nTriage notes: Preserve Original request and Agent Brief evidence.`,
    },
    run,
    contractConfiguration,
  );
  assert.ok(await s.platform().postResult(4, requested, s.resume()));
  assert.ok(
    s.fixture.issue.body.endsWith(
      "Please preserve Original request and Agent Brief provenance.\n",
    ),
  );
  const duplicate = setup();
  const withSection = resultPost(
    {
      outcome: "done",
      state: "state:ready",
      body: `${brief}\n\n## Original request\n\nForged original`,
    },
    run,
    contractConfiguration,
  );
  await assert.rejects(
    duplicate.platform().postResult(4, withSection, duplicate.resume()),
    /includes Original request/,
  );
});

test("a lost successful body response is never recovered from a human edit or incomplete history", async () => {
  for (const editor of ["owner", "factory", ""]) {
    const s = setup();
    s.fixture.controls.fail = "after-body";
    await assert.rejects(
      s.platform().postResult(4, post(), s.resume()),
      /interrupted after-body/,
    );
    s.fixture.controls.bodyEditor = editor;
    await assert.rejects(
      s.platform().postResult(4, post(), s.resume()),
      /cannot be authenticated/,
    );
    assert.equal(s.fixture.writes.filter((w) => w === "body").length, 1);
    assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  }
});

test("lost evidence responses cannot adopt edited or deleted records on restart", async () => {
  for (const tamper of ["edit", "delete"]) {
    const s = setup();
    s.fixture.controls.fail = "after-comment";
    await assert.rejects(
      s.platform().postResult(4, post(), s.resume()),
      /interrupted after-comment/,
    );
    const evidence = s.fixture.comments[0];
    if (tamper === "edit") evidence.body = "A record with no former marker";
    else {
      s.fixture.comments.length = 0;
      s.fixture.controls.deletion = "DELETION_1";
    }
    await assert.rejects(
      s.platform().postResult(4, post(), s.resume()),
      /conflicting or edited|deletion history changed/,
    );
    assert.equal(s.fixture.writes.filter((w) => w === "attestation").length, 1);
    assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  }
});

test("configured author casing preserves prepared/body publication, retries and ready actors", async () => {
  for (const mode of ["prepared", "body"]) {
    const configuration = structuredClone(contractConfiguration);
    configuration.triageResult!.author = "Factory[BOT]";
    const s = setup(configuration);
    s.fixture.controls.mode = mode;
    const requested = post(configuration);
    assert.ok(await s.platform().postResult(4, requested, s.resume()), mode);
    const evidence = structuredClone(s.fixture.comments[0]);
    assert.ok(
      await s.platform().postResult(4, requested, s.resume()),
      `${mode} retry`,
    );
    assert.deepEqual(s.fixture.comments[0], evidence);
    assert.equal(
      s.fixture.changes.filter((c) => c.label === "state:ready").length,
      1,
    );
  }
});

test("a recovered body intent rechecks protocol compatibility before its mutation", async () => {
  const s = setup();
  s.fixture.controls.fail = "body";
  await assert.rejects(
    s.platform().postResult(4, post(), s.resume()),
    /interrupted body/,
  );
  assert.ok(s.checkpoint?.original);
  s.fixture.controls.format = "repo-canon/issue-contract-state/v6";
  s.fixture.evaluate();
  await assert.rejects(
    s.platform().postResult(4, post(), s.resume()),
    /supported well-formed v2 validator/,
  );
  assert.equal(s.fixture.writes.includes("body"), false);
});

for (const source of ["current", "superseded", "legacy", "prepared"] as const)
  test(`invalidated ${source} evidence never becomes a report or continuation after restart`, async () => {
    const s = setup();
    if (source === "legacy" || source === "prepared")
      s.fixture.controls.mode = "prepared";
    await s.platform().postResult(4, post(), s.resume());
    const evidence = s.fixture.comments[0];
    if (source === "superseded") {
      const record = s.fixture.record!;
      s.fixture.record = {
        ...record,
        publication: {
          ...record.publication!,
          attestation: { ...record.publication!.attestation, id: "12345" },
        },
      };
    }
    if (source === "legacy") {
      s.fixture.controls.mode = "body";
      s.fixture.receipt.issues.push({
        issue: "I_4",
        number: 4,
        legacy: {
          revision: digest(evidence.body),
          source: {
            type: "comment",
            id: String(evidence.id),
            editedAt: evidence.updatedAt,
          },
          edit: s.fixture.edits[evidence.nodeId!],
        },
      });
      s.fixture.record = {
        issue: "I_4",
        cutoff: s.fixture.mode.cutoff,
        migrated: true,
        retired: true,
      };
    }
    evidence.body =
      'Edited proof\n<!-- scriptorium:run {"phases":{"triage":{"state":"done"}},"resume":{"pullRequests":[]}} -->';
    s.fixture.edits[evidence.nodeId!] = {
      id: "HUMAN_EDIT",
      editedAt: "2026-10-09T00:00:00Z",
    };
    s.fixture.evaluate();
    assert.equal(s.fixture.result!.factoryTriage, null);
    const bytes = evidence.body;
    const restarted = s.platform();
    assert.equal((await restarted.readIssues())[0].continuation, undefined);
    await restarted.comments.write(4, {
      phase: "implement",
      facts: { state: "running" },
    });
    assert.equal(evidence.body, bytes);
    assert.equal(s.fixture.comments.length, 2);
  });

test("unreadable evidence history neither edits proof nor supplies a continuation", async () => {
  const s = setup();
  await s.platform().postResult(4, post(), s.resume());
  const evidence = s.fixture.comments[0];
  evidence.body =
    'Edited proof\n<!-- scriptorium:run {"phases":{"triage":{"state":"done"}},"resume":{"pullRequests":[]}} -->';
  s.fixture.edits[evidence.nodeId!] = {
    id: "HUMAN_EDIT",
    editedAt: "2026-10-09T00:00:00Z",
  };
  const bytes = evidence.body;
  s.fixture.controls.fail = "evidence-history";
  assert.equal((await s.platform().readIssues())[0].continuation, undefined);
  s.fixture.controls.fail = "evidence-history";
  await assert.rejects(
    s
      .platform()
      .comments.write(4, { phase: "implement", facts: { state: "running" } }),
    /ledger history is unreadable/,
  );
  assert.equal(evidence.body, bytes);
  assert.equal(s.fixture.comments.length, 1);
});

test("prepared evidence with unavailable creation history is held instead of adopted", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  await s.platform().postResult(4, post(), s.resume());
  const evidence = s.fixture.comments[0];
  evidence.body =
    'Edited proof\n<!-- scriptorium:run {"phases":{"triage":{"state":"done"}},"resume":{"pullRequests":[]}} -->';
  s.fixture.edits[evidence.nodeId!] = {
    id: "HUMAN_EDIT",
    editedAt: "2026-10-09T00:00:00Z",
  };
  s.fixture.controls.originalHistory = false;
  const bytes = evidence.body;
  assert.equal((await s.platform().readIssues())[0].continuation, undefined);
  await assert.rejects(
    s
      .platform()
      .comments.write(4, { phase: "implement", facts: { state: "running" } }),
    /Original report role cannot be verified/,
  );
  assert.equal(evidence.body, bytes);
  assert.equal(s.fixture.comments.length, 1);
});

for (const mismatch of ["revision", "status"] as const)
  test(`prepared publication grants no readiness when a notice selecting the brief has another ${mismatch}`, async () => {
    const s = setup();
    s.fixture.controls.mode = "prepared";
    s.fixture.controls.missingResult = true;
    assert.equal(await s.platform().postResult(4, post(), s.resume()), null);
    s.fixture.controls.missingResult = false;
    s.fixture.controls.result =
      mismatch === "revision"
        ? { revision: `sha256:${"0".repeat(64)}` }
        : { status: "needs-attention" };
    if (mismatch === "status")
      // A completed evaluation of this brief is not a wait for one.
      await assert.rejects(
        s.platform().postResult(4, post(), s.resume()),
        (error) =>
          error instanceof ContractPublicationHold &&
          /published brief is needs-attention/.test(error.message),
      );
    else
      assert.equal(await s.platform().postResult(4, post(), s.resume()), null);
    assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
    assert.equal(s.fixture.comments.length, 1);
    s.fixture.controls.result = {};
    assert.ok(await s.platform().postResult(4, post(), s.resume()));
    assert.equal(
      s.fixture.changes.filter((c) => c.label === "state:ready").length,
      1,
    );
  });

// A published brief, then the validator's notice with `result` evaluated
// after it unless the result names its own evaluation time.
async function noticed(
  result: (brief: { id: number; createdAt: string }) => Record<string, unknown>,
  seams = false,
) {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.missingResult = true;
  assert.equal(await s.platform().postResult(4, post(), s.resume()), null);
  s.fixture.controls.missingResult = false;
  s.fixture.controls.seams = seams;
  s.fixture.controls.result = result(s.fixture.comments[0]);
  return s;
}
const issueBody = {
  revision: `sha256:${"1".repeat(64)}`,
  source: { type: "issue-body", editedAt: "2026-10-08T00:30:00Z" },
};
const noSource = { revision: null, source: null };
const unrequested = (s: Awaited<ReturnType<typeof noticed>>) => {
  assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  assert.equal(
    s.fixture.changes.filter((c) => c.label === "state:ready").length,
    0,
  );
  assert.equal(s.fixture.comments.length, 1);
};

for (const status of [
  "awaiting-review",
  "approved",
  "needs-attention",
  "needs-attention (v3)",
  "no-contract",
])
  test(`a notice after the brief selecting another source stops publication whatever its ${status} status`, async () => {
    const s = await noticed(
      () => ({ ...issueBody, status: status.split(" ")[0] }),
      status.endsWith("(v3)"),
    );
    await assert.rejects(
      s.platform().postResult(4, post(), s.resume()),
      (error) =>
        error instanceof ContractPublicationStop &&
        error.message.includes(
          `[the configured validator's notice](https://github.com/feedback), evaluated after the published brief, is ${status.split(" ")[0]} and selects another contract source`,
        ),
    );
    if (status.endsWith("(v3)"))
      assert.equal(
        s.fixture.result!.format,
        "repo-canon/issue-contract-state/v3",
      );
    unrequested(s);
    assert.ok(s.fixture.issue.labels.includes("state:triage"));
    assert.ok(s.fixture.issue.labels.includes("type:enhancement"));
  });

test("a stop after the brief restores the triage state a person removed", async () => {
  const s = await noticed(() => ({ ...issueBody, status: "awaiting-review" }));
  s.fixture.issue.labels = s.fixture.issue.labels.filter(
    (label) => label !== "state:triage",
  );
  await assert.rejects(
    s.platform().postResult(4, post(), s.resume()),
    ContractPublicationStop,
  );
  assert.ok(s.fixture.issue.labels.includes("state:triage"));
});

for (const hold of [
  {
    case: "no source, no-contract",
    result: { ...noSource, status: "no-contract" },
  },
  {
    case: "no source, needs-attention",
    result: { ...noSource, status: "needs-attention" },
  },
  { case: "the brief, needs-attention", result: { status: "needs-attention" } },
])
  test(`a notice after the brief selecting ${hold.case} holds visibly until a notice selecting the brief publishes`, async () => {
    const s = await noticed(() => hold.result);
    const status = hold.result.status;
    for (let pass = 0; pass < 2; pass++)
      await assert.rejects(
        s.platform().postResult(4, post(), s.resume()),
        (error) =>
          error instanceof ContractPublicationHold &&
          error.message.includes(
            "[the configured validator's notice](https://github.com/feedback)",
          ) &&
          error.message.includes(` is ${status} `) &&
          error.message.includes("make the repair the linked notice lists") ===
            (status === "needs-attention") &&
          !/fresh triage|restore automatic/.test(error.message),
      );
    unrequested(s);
    assert.ok(s.fixture.issue.labels.includes("state:triage"));
    s.fixture.controls.result = {};
    assert.ok(await s.platform().postResult(4, post(), s.resume()));
    assert.equal(
      s.fixture.changes.filter((c) => c.label === "state:ready").length,
      1,
    );
    assert.equal(s.fixture.issue.labels.includes("state:triage"), false);
    assert.equal(s.fixture.comments.length, 1);
  });

for (const timing of ["unevaluated", "before the brief", "the brief's second"])
  for (const [selected, fields] of [
    ["another source", issueBody],
    ["no source", noSource],
    ["the brief", {}],
  ] as const)
    for (const status of [
      "awaiting-review",
      "approved",
      "needs-attention",
      "no-contract",
    ])
      test(`a ${status} notice selecting ${selected}, evaluated ${timing}, keeps the wait`, async () => {
        const s = await noticed((brief) => ({
          ...fields,
          status,
          evaluatedAt:
            timing === "unevaluated"
              ? null
              : timing === "before the brief"
                ? new Date(Date.parse(brief.createdAt) - 1000)
                    .toISOString()
                    .replace(".000Z", "Z")
                : brief.createdAt,
        }));
        assert.equal(
          await s.platform().postResult(4, post(), s.resume()),
          null,
        );
        unrequested(s);
        assert.ok(s.fixture.issue.labels.includes("state:triage"));
      });

test("a present unreadable prepared result holds before any publication write", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.comments.push({
    id: 100000,
    nodeId: "BAD_RESULT",
    author: { login: "github-actions[bot]", bot: true },
    body: "<!-- repo-canon:issue-contract-state {unreadable} -->",
    url: "bad",
    createdAt: "2026-10-08T01:00:00Z",
    updatedAt: "2026-10-08T01:00:00Z",
  });
  await assert.rejects(
    s.platform().postResult(4, post(), s.resume()),
    /unreadable/,
  );
  assert.deepEqual(s.fixture.writes, []);
});

for (const boundary of ["after-comment", "labels", "ready-checkpoint"])
  test(`prepared publication resumes ${boundary} partial success without duplicate evidence or readiness`, async () => {
    const s = setup();
    s.fixture.controls.mode = "prepared";
    if (boundary !== "ready-checkpoint") s.fixture.controls.fail = boundary;
    const progress = s.resume();
    const save = progress.save;
    progress.save = (state) => {
      if (boundary === "ready-checkpoint" && state.readyRequested)
        throw new Error("lost readiness checkpoint");
      save(state);
    };
    await assert.rejects(s.platform().postResult(4, post(), progress));
    assert.ok(await s.platform().postResult(4, post(), s.resume()));
    assert.equal(s.fixture.comments.length, 1);
    assert.equal(
      s.fixture.changes.filter((c) => c.label === "state:ready").length,
      1,
    );
    assert.equal(s.checkpoint?.readyRequested, true);
  });

test("prepared readiness recovery needs no configured triage author", async () => {
  const { triageResult: _, ...configuration } = contractConfiguration;
  const s = setup(configuration);
  s.fixture.controls.mode = "prepared";
  const progress = s.resume();
  const save = progress.save;
  progress.save = (state) => {
    if (state.readyRequested) throw new Error("lost readiness checkpoint");
    save(state);
  };
  await assert.rejects(
    s.platform().postResult(4, post(configuration), progress),
  );
  assert.ok(await s.platform().postResult(4, post(configuration), s.resume()));
  assert.equal(s.fixture.comments.length, 1);
  assert.equal(
    s.fixture.changes.filter((c) => c.label === "state:ready").length,
    1,
  );
  assert.equal(s.checkpoint?.readyRequested, true);
});

test("prepared publication holds an unauthorized carried readiness event", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.missingResult = true;
  assert.equal(await s.platform().postResult(4, post(), s.resume()), null);
  s.fixture.controls.missingResult = false;
  s.fixture.issue.labels.push("state:ready");
  s.fixture.changes.push({
    id: 99,
    action: "added",
    label: "state:ready",
    actor: { login: "outsider", bot: false },
    time: "2026-10-08T03:00:00Z",
  });
  await assert.rejects(
    s.platform().postResult(4, post(), s.resume()),
    /belongs to another reviewer/,
  );
  assert.equal(s.checkpoint?.readyRequested, undefined);
});

test("a heading-first prepared result passes Canon and waits for its posted notice", async () => {
  const { decideIssueContract } = await import(
    new URL("../vendor/repo-canon/validate-issue-contract.mjs", import.meta.url)
      .href
  );
  const configuration = {
    ...contractConfiguration,
    comments: { triageDisclaimer: "Triage by the factory" },
  };
  const s = setup(configuration);
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.missingResult = true;
  const body = `${brief}\n\n**Seams:** No trigger`;
  const requested = resultPost(
    { outcome: "done", state: "state:ready", body },
    run,
    configuration,
  );
  assert.equal(await s.platform().postResult(4, requested, s.resume()), null);
  const evidence = s.fixture.comments[0];
  assert.equal(
    evidence.body,
    `✅ **Brief ready**\n\n${body}\n\n${canonLine}\n\n<sub>Triage by the factory · triage, \x60codex/gpt-6.1-sol@high\x60, attempt 1, done</sub>\n${requested.marker}`,
  );
  assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  const decision = decideIssueContract({
    issue: {
      ...s.fixture.issue,
      state: "open",
      labels: s.fixture.issue.labels.map((name) => ({ name })),
    },
    comments: [
      { ...evidence, node_id: evidence.nodeId, updated_at: evidence.updatedAt },
    ],
    issueEvents: [],
    permissions: {},
    event: { kind: "commentCreated", actor: { login: "factory[bot]" } },
    evaluatedAt: "2026-10-08T03:00:00Z",
    sourceEdits: s.fixture.edits,
    seamsBoundary: {
      tag: "v0.26.0",
      commit: "a".repeat(40),
      publishedAt: "2026-10-01T00:00:00Z",
    },
  });
  assert.equal(decision.exitCode, 0, decision.message);
  const line = decision.feedback.body
    .split("\n")
    .find((line: string) =>
      line.startsWith("<!-- repo-canon:issue-contract-state "),
    );
  const state = JSON.parse(
    line.slice("<!-- repo-canon:issue-contract-state ".length, -4),
  );
  if (state.format === grantResultFormat) {
    assert.equal(state.contract.status, "valid");
    assert.equal(state.contract.publishedAt, null);
    assert.equal(state.grant.status, "absent");
  } else {
    assert.equal(state.format, "repo-canon/issue-contract-state/v1");
    assert.equal(state.publishedAt, null);
    assert.equal(state.status, "awaiting-review");
  }
  s.fixture.controls.evaluation = false;
  s.fixture.comments.push({
    id: 100000,
    nodeId: "FIRST_NOTICE",
    author: { login: "github-actions[bot]", bot: true },
    body: decision.feedback.body,
    createdAt: "2026-10-08T03:00:00Z",
    updatedAt: "2026-10-08T03:00:00Z",
    url: "notice",
  });
  const sameSecond = s.resume();
  sameSecond.now = () => new Date("2026-10-08T03:00:00Z");
  assert.equal(await s.platform().postResult(4, requested, sameSecond), null);
  assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  const completion = await s.platform().postResult(4, requested, s.resume());
  if (state.format === grantResultFormat) {
    assert.equal(completion, null);
    assert.ok(s.fixture.issue.labels.includes("state:triage"));
  } else assert.ok(completion);
  assert.equal(
    s.fixture.changes.filter((c) => c.label === "state:ready").length,
    1,
  );
});

for (const heading of [
  "##  Agent Brief",
  "# Agent Brief",
  "###### AGENT   BRIEF",
  "### **Agent Brief** ###",
  "Agent Brief\n===========",
  "Agent Brief\n-----------",
])
  test(`prepared publication frames ${JSON.stringify(heading)} and preserves supported preambles`, async () => {
    for (const opening of [
      "",
      "✅ **An existing lead** · review requested",
      "> *This was generated by AI during triage.*",
      "> *This was generated by AI during triage.*\n\n✅ **An existing lead**",
    ]) {
      const s = setup();
      s.fixture.controls.mode = "prepared";
      s.fixture.controls.missingResult = true;
      const requested = resultPost(
        {
          outcome: "done",
          state: "state:ready",
          body: [
            opening,
            brief.replace("## Agent Brief", () => heading),
            "**Seams:** No trigger",
          ]
            .filter(Boolean)
            .join("\n\n"),
        },
        run,
        contractConfiguration,
      );
      assert.equal(
        await s.platform().postResult(4, requested, s.resume()),
        null,
      );
      assert.equal(
        s.fixture.comments[0].body,
        opening
          ? requested.comment
          : `✅ **Brief ready**\n\n${requested.comment}`,
      );
    }
  });

test("prepared publication holds an incompatible opening before any remote write", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.missingResult = true;
  s.fixture.issue.labels.push("model:previous", "factory:running");
  const requested = resultPost(
    {
      outcome: "done",
      state: "state:ready",
      labels: ["type:enhancement", "model:gpt-6.1-sol"],
      body: `Ordinary notes before the brief.\n\n${brief}\n\n**Seams:** No trigger`,
    },
    run,
    contractConfiguration,
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(
      s.platform().postResult(4, requested, s.resume()),
      (error) =>
        error instanceof ContractPublicationHold &&
        error.message.includes("Start the Agent Brief with one lead line"),
    );
    assert.deepEqual(s.fixture.writes, []);
    assert.deepEqual(s.fixture.comments, []);
    assert.deepEqual(s.fixture.issue.labels, [
      "state:triage",
      "model:previous",
      "factory:running",
    ]);
  }
});

test("a fresh trusted replacement notice stops a prepared result held before evidence publication", async () => {
  const { decideIssueContract } = await import(
    new URL("../vendor/repo-canon/validate-issue-contract.mjs", import.meta.url)
      .href
  );
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.missingResult = true;
  const requested = resultPost(
    {
      outcome: "done",
      state: "state:ready",
      labels: ["model:gpt-6.1-sol"],
      body: `Ordinary notes before the brief.\n\n${brief}\n\n**Seams:** No trigger`,
    },
    run,
    contractConfiguration,
  );
  const resume = () => s.platform().postResult(4, requested, s.resume());
  const older = {
    id: 4000,
    nodeId: "OLDER_BRIEF",
    author: { login: "owner", bot: false },
    body: `✅ **Older brief**\n\n${brief}\n\n**Seams:** No trigger`,
    createdAt: "2026-10-08T03:00:00Z",
    updatedAt: "2026-10-08T03:00:00Z",
    url: "older-brief",
  };
  const fresh = {
    ...older,
    id: 4002,
    nodeId: "FRESH_BRIEF",
    body: older.body.replace("Older brief", "Fresh brief"),
    createdAt: "2026-10-09T01:00:00Z",
    updatedAt: "2026-10-09T01:00:00Z",
    url: "fresh-brief",
  };
  for (const comment of [older, fresh])
    s.fixture.edits[comment.nodeId] = {
      id: `created:${comment.nodeId}`,
      editedAt: null,
    };
  const notice = (evidence: typeof older, evaluatedAt: string) => {
    const decision = decideIssueContract({
      issue: s.fixture.issue,
      comments: (evidence === older ? [older] : [older, fresh]).map(
        (comment) => ({
          ...comment,
          node_id: comment.nodeId,
          created_at: comment.createdAt,
          updated_at: comment.updatedAt,
        }),
      ),
      issueEvents: [],
      permissions: {},
      event: { kind: "commentCreated", actor: evidence.author },
      evaluatedAt,
      sourceEdits: s.fixture.edits,
      seamsBoundary: {
        tag: "v0.26.0",
        commit: "a".repeat(40),
        publishedAt: "2026-10-01T00:00:00Z",
      },
    });
    assert.equal(decision.exitCode, 0, decision.message);
    return {
      id: evidence.id + 1,
      nodeId: "RECOVERY_NOTICE",
      author: { login: "github-actions[bot]", bot: true },
      body: decision.feedback.body,
      createdAt: evaluatedAt,
      updatedAt: evaluatedAt,
      url: "replacement-notice",
    };
  };

  s.fixture.comments.push(older, notice(older, "2026-10-08T03:00:01Z"));
  await assert.rejects(resume(), ContractPublicationHold);
  assert.equal(s.checkpoint?.evidence, undefined);

  s.fixture.comments.push(fresh);
  await assert.rejects(resume(), ContractPublicationHold);
  const current = notice(fresh, "2026-10-09T01:00:01Z");
  s.fixture.comments.push({
    ...current,
    author: { login: "outsider", bot: false },
  });
  await assert.rejects(resume(), ContractPublicationHold);
  s.fixture.comments.pop();
  s.fixture.comments.push(notice(fresh, fresh.createdAt));
  await assert.rejects(resume(), ContractPublicationHold);
  s.fixture.comments.pop();
  fresh.body += "\n\nEdited after the evaluation.";
  s.fixture.comments.push(current);
  await assert.rejects(resume(), ContractPublicationHold);
  fresh.body = older.body.replace("Older brief", "Fresh brief");
  await assert.rejects(resume(), ContractPublicationStop);
  assert.deepEqual(s.fixture.writes, []);
  assert.equal(s.checkpoint?.evidence, undefined);
  assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
});

test("prepared publication holds when Canon selects the actual direct ticket body", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.missingResult = true;
  s.fixture.issue.body = directTicket;
  await assert.rejects(
    s.platform().postResult(4, post(), s.resume()),
    (error) =>
      error instanceof ContractPublicationHold &&
      error.message.includes("implementation ticket"),
  );
  assert.deepEqual(s.fixture.writes, []);
  assert.deepEqual(s.fixture.comments, []);
});

for (const reason of [
  "forbidden",
  "unauthenticated",
  "rateLimited",
  "unavailable",
] as const)
  test(`prepared publication preserves a Seams lookup's ${reason} transport failure`, async () => {
    const s = setup();
    s.fixture.controls.mode = "prepared";
    const refusal = new PlatformError(reason, "Seams release lookup failed");
    const request = s.connection.access.request;
    s.connection.access.request = async (input) => {
      if (input.path.startsWith("/repos/lutzseverino/repo-canon/"))
        throw refusal;
      return request(input);
    };
    await assert.rejects(
      s.platform().postResult(4, post(), s.resume()),
      (error) => error === refusal,
    );
    assert.deepEqual(s.fixture.writes, []);
  });

test("prepared publication visibly holds invalid Seams release facts", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  const request = s.connection.access.request;
  s.connection.access.request = async (input) => {
    const response = await request(input);
    if (input.path.startsWith("/repos/lutzseverino/repo-canon/releases/"))
      response.data = { ...(response.data as object), draft: true };
    return response;
  };
  await assert.rejects(
    s.platform().postResult(4, post(), s.resume()),
    (error) =>
      error instanceof ContractPublicationHold &&
      error.message.includes(
        "a matching stable release and annotated tag are required",
      ),
  );
  assert.deepEqual(s.fixture.writes, []);
});

for (const savedEvidence of [false, true])
  test(`restart preserves a pre-upgrade heading-first comment with ${savedEvidence ? "saved" : "unconfirmed"} evidence`, async () => {
    const s = setup();
    s.fixture.controls.mode = "prepared";
    const requested = resultPost(
      {
        outcome: "done",
        state: "state:ready",
        body: `${brief}\n\n**Seams:** No trigger`,
      },
      run,
      contractConfiguration,
    );
    const legacy = await s.connection.issueTracker.createComment(
      4,
      requested.comment,
    );
    const progress = s.resume();
    progress.save({
      mode: "prepared",
      evidenceIntent: { body: legacy.body, after: 0, deletion: null },
      ...(savedEvidence && {
        evidence: {
          id: legacy.id,
          nodeId: legacy.nodeId!,
          body: legacy.body,
          edit: s.fixture.edits[legacy.nodeId!],
          url: legacy.url,
        },
      }),
    });
    s.fixture.controls.result = {
      status: "needs-attention",
      source: null,
      revision: null,
    };
    await assert.rejects(
      s.platform().postResult(4, requested, s.resume()),
      /selects no contract source/,
    );
    assert.deepEqual(s.fixture.comments, [legacy]);
    assert.equal(s.checkpoint?.evidence?.id, legacy.id);
    assert.equal(s.fixture.issue.labels.includes("state:ready"), false);

    const fresh = await s.connection.issueTracker.createComment(
      4,
      resultPost(
        {
          outcome: "done",
          body: `✅ **Fresh brief**\n\n${brief}\n\n**Seams:** No trigger`,
        },
        { ...run, id: "fresh-triage" },
        contractConfiguration,
      ).comment,
    );
    s.fixture.controls.result = {
      status: "awaiting-review",
      source: {
        type: "comment",
        id: String(fresh.id),
        editedAt: fresh.updatedAt,
      },
    };
    await assert.rejects(
      s.platform().postResult(4, requested, s.resume()),
      ContractPublicationStop,
    );
    assert.deepEqual(s.fixture.comments, [legacy, fresh]);
    assert.equal(s.fixture.issue.labels.includes("state:ready"), false);
  });

for (const savedEvidence of [false, true])
  for (const restore of [false, true])
    test(`restart stops edited prepared evidence with ${savedEvidence ? "saved" : "unconfirmed"} evidence and a ${restore ? "restored" : "changed"} body`, async () => {
      const s = setup();
      s.fixture.controls.mode = "prepared";
      const requested = post();
      const legacy = await s.connection.issueTracker.createComment(
        4,
        requested.comment,
      );
      s.resume().save({
        mode: "prepared",
        evidenceIntent: { body: legacy.body, after: 0, deletion: null },
        ...(savedEvidence && {
          evidence: {
            id: legacy.id,
            nodeId: legacy.nodeId!,
            body: legacy.body,
            edit: s.fixture.edits[legacy.nodeId!],
            url: legacy.url,
          },
        }),
      });
      await s.connection.issueTracker.updateComment(
        legacy.id,
        legacy.body + "\nEdited",
      );
      if (restore)
        await s.connection.issueTracker.updateComment(legacy.id, legacy.body);
      await assert.rejects(
        s.platform().postResult(4, requested, s.resume()),
        ContractPublicationHold,
      );

      const fresh = await s.connection.issueTracker.createComment(
        4,
        `✅ **Fresh brief**\n\n${brief}\n\n**Seams:** No trigger`,
      );
      s.fixture.controls.selectedComment = fresh.id;
      const comments = structuredClone(s.fixture.comments);
      const edits = structuredClone(s.fixture.edits);
      const checkpoint = structuredClone(s.checkpoint);
      const writes = s.fixture.writes.length;
      const { controls } = s.fixture;
      for (const [description, override] of [
        ["absent notice", { missingResult: true }],
        ["untrusted author", { noticeAuthor: "other-bot" }],
        ["no selected source", { result: { ...noSource } }],
        ["old source", { selectedComment: legacy.id }],
        ["invalid brief", { result: { status: "needs-attention" } }],
        [
          "wrong revision",
          { result: { revision: `sha256:${"0".repeat(64)}` } },
        ],
        ["wrong contract kind", { result: { kind: "implementation ticket" } }],
        [
          "stale evaluation",
          { result: { evaluatedAt: s.fixture.edits[legacy.nodeId!].editedAt } },
        ],
      ] as const) {
        const previous = { ...controls };
        Object.assign(controls, override);
        await assert.rejects(
          s.platform().postResult(4, requested, s.resume()),
          ContractPublicationHold,
          description,
        );
        Object.assign(controls, previous);
      }
      const intakeBody = s.fixture.issue.body;
      s.fixture.issue.body = directTicket;
      for (const editTime of ["2026-10-08T02:00:00Z", "2026-10-08T03:00:00Z"]) {
        s.fixture.issue.bodyEditTime = editTime;
        await assert.rejects(
          s.platform().postResult(4, requested, s.resume()),
          ContractPublicationHold,
          `a direct body appeared at ${editTime}`,
        );
      }
      s.fixture.issue.body = intakeBody;
      s.fixture.issue.bodyEditTime = null;
      if (!savedEvidence) {
        controls.deletion = "deleted-after-intent";
        await assert.rejects(
          s.platform().postResult(4, requested, s.resume()),
          ContractPublicationHold,
          "the unconfirmed evidence's deletion frontier changed",
        );
        controls.deletion = null;
      }
      const readinessRemoval = {
        id: s.fixture.changes.length + 1,
        label: "state:ready",
        action: "removed" as const,
        actor: { login: "owner", bot: false },
        time: restore ? "2026-10-08T03:00:00Z" : "2026-10-08T02:00:00Z",
      };
      s.fixture.changes.push(readinessRemoval);
      await assert.rejects(
        s.platform().postResult(4, requested, s.resume()),
        ContractPublicationHold,
        "an owner removed readiness at or after the evaluation",
      );
      // Canon removes a superseded grant while publishing the fresh notice.
      readinessRemoval.actor = { login: controls.noticeAuthor, bot: true };
      s.fixture.controls.seams = restore;
      for (let resume = 0; resume < 2; resume++)
        await assert.rejects(
          s.platform().postResult(4, requested, s.resume()),
          ContractPublicationStop,
        );
      assert.deepEqual(s.fixture.comments, comments);
      assert.deepEqual(s.fixture.edits, edits);
      assert.deepEqual(s.checkpoint, checkpoint);
      assert.deepEqual(s.fixture.writes.slice(writes), []);
      assert.ok(s.fixture.issue.labels.includes("state:triage"));
      assert.ok(!s.fixture.issue.labels.includes("state:ready"));
    });

test("edited prepared evidence stays held when another brief appears during notice verification", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  const tracker = s.connection.issueTracker;
  const requested = post();
  const old = await tracker.createComment(4, requested.comment);
  s.resume().save({
    mode: "prepared",
    evidence: {
      id: old.id,
      nodeId: old.nodeId!,
      body: old.body,
      edit: s.fixture.edits[old.nodeId!],
      url: old.url,
    },
  });
  await tracker.updateComment(old.id, old.body + "\nEdited");
  const replacementBrief = `${brief}\n\n**Seams:** No trigger`;
  const fresh = await tracker.createComment(
    4,
    `✅ **Fresh brief**\n\n${replacementBrief}`,
  );
  s.fixture.controls.selectedComment = fresh.id;
  s.fixture.evaluate();
  s.fixture.controls.evaluation = false;
  const readIssue = tracker.issue;
  tracker.issue = async (number) => {
    tracker.issue = readIssue;
    await tracker.createComment(4, `✅ **Newer brief**\n\n${replacementBrief}`);
    return readIssue(number);
  };

  await assert.rejects(
    s.platform().postResult(4, requested, s.resume()),
    ContractPublicationHold,
  );
  assert.equal(s.fixture.comments.length, 3);
  assert.ok(!s.fixture.issue.labels.includes("state:ready"));
});

test("prepared publication completes the handshake under v3 base-v1 results", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.seams = true;
  await s.platform().postResult(4, post(), s.resume());
  assert.equal(s.fixture.result!.format, "repo-canon/issue-contract-state/v3");
  assert.equal(s.fixture.result!.status, "approved");
  assert.equal(s.fixture.issue.labels.includes("state:ready"), true);
});

test("prepared publication withdraws a refused factory application and retains the brief", async () => {
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.direct = true;
  s.fixture.controls.reviewAttestations = false;
  s.fixture.evaluate();
  const publish = () => s.platform().postResult(4, post(), s.resume());

  for (let pass = 0; pass < 2; pass++) {
    await assert.rejects(publish(), {
      name: "Error",
      message: /refused.*maintainer.*remov.*re-appl.*sha256:/i,
    });
    assert.ok(!s.fixture.issue.labels.includes("state:ready"));
    assert.ok(s.fixture.issue.labels.includes("state:triage"));
  }
  assert.equal(s.fixture.result!.grant.status, "refused");
  assert.deepEqual(
    s.fixture.changes
      .filter(({ label }) => label === "state:ready")
      .map(({ action }) => action),
    ["added", "removed"],
  );
  assert.equal(s.fixture.comments.length, 1);
});

test("body publication completes the handshake and migrated proof under v3 base-v2 results", async () => {
  const s = setup();
  s.fixture.controls.seams = true;
  await s.platform().postResult(4, post(), s.resume());
  assert.equal(s.fixture.result!.format, "repo-canon/issue-contract-state/v3");
  assert.equal(s.fixture.result!.status, "approved");
  assert.equal(s.fixture.result!.factoryTriage.run, "triage-7");
  assert.equal(s.fixture.issue.labels.includes("state:ready"), true);
});

for (const refused of [false, true]) {
  test(`body publication ${refused ? "withdraws a refused application" : "completes on a matching grant"} under v5`, async () => {
    const s = setup();
    s.fixture.controls.direct = true;
    s.fixture.evaluate();
    const tracker = s.connection.issueTracker;
    const addLabels = tracker.addLabels;
    tracker.addLabels = async (number, labels) => {
      if (refused && labels.includes("state:ready"))
        s.fixture.controls.reviewAttestations = false;
      await addLabels(number, labels);
    };
    const publish = () => s.platform().postResult(4, post(), s.resume());
    if (refused) {
      for (let pass = 0; pass < 2; pass++)
        await assert.rejects(publish(), /refused.*maintainer.*re-appl/i);
      assert.equal(s.fixture.result!.grant.status, "refused");
      assert.ok(s.fixture.issue.labels.includes("state:triage"));
      assert.ok(!s.fixture.issue.labels.includes("state:ready"));
    } else {
      const link = await publish();
      assert.ok(link);
      assert.equal(await publish(), link);
      assert.equal(s.fixture.result!.grant.status, "current");
      assert.ok(!s.fixture.issue.labels.includes("state:triage"));
    }
    assert.equal(
      s.fixture.writes.filter((write) => write === "attestation").length,
      1,
    );
    assert.equal(
      s.fixture.writes.filter((write) => write === "label state:ready").length,
      1,
    );
  });
}

// A direct ticket under Repo Canon's installed validator, with its first
// notice, and a triage result accepting `revision`, by default the one that
// notice names.
function direct(configuration = contractConfiguration) {
  const s = setup(configuration);
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.direct = true;
  s.fixture.issue.body = directTicket;
  s.fixture.evaluate();
  const first = s.fixture.result!;
  const reviewed: string = (first.contract ?? first).revision;
  const accept = (revision = reviewed, labels = ["model:claude-opus-5-5"]) =>
    resultPost(
      {
        outcome: "done",
        state: "state:ready",
        labels,
        body: "**Verdict:** holds.",
        revision,
      },
      run,
      configuration,
    );
  return Object.assign(s, { reviewed, accept });
}
const readyEvents = (s: ReturnType<typeof direct>) =>
  s.fixture.changes.filter((c) => c.label === "state:ready");
const attestations = (s: ReturnType<typeof direct>) =>
  s.fixture.comments.filter((c) =>
    c.body.includes("<!-- repo-canon:review-attestation "),
  );

for (const route of ["prepared", "body", "accepted revision"] as const)
  test(`${route} v5 publication settles stops only after the readiness grant`, async () => {
    const configuration = {
      ...contractConfiguration,
      labels: {
        ...contractConfiguration.labels,
        reporter: "state:reporter",
        wontfix: "wontfix",
      },
    };
    const acceptance =
      route === "accepted revision" ? direct(configuration) : undefined;
    const s = acceptance ?? setup(configuration);
    s.fixture.controls.mode = route === "body" ? "body" : "prepared";
    s.fixture.controls.direct = true;
    s.fixture.issue.labels.push("state:reporter", "wontfix");
    s.fixture.evaluate();
    const tracker = s.connection.issueTracker;
    const addLabels = tracker.addLabels;
    tracker.addLabels = async (number, labels) => {
      if (labels.includes("state:ready")) s.fixture.controls.evaluation = false;
      await addLabels(number, labels);
    };
    const result = acceptance?.accept() ?? post(configuration);
    const publish = () => s.platform().postResult(4, result, s.resume());

    assert.equal(await publish(), null);
    const application = s.fixture.changes.find(
      ({ label }) => label === "state:ready",
    );
    assert.ok(application);
    assert.ok(s.fixture.issue.labels.includes("state:triage"));
    assert.ok(s.fixture.issue.labels.includes("state:reporter"));
    assert.ok(!s.fixture.writes.some((write) => write.startsWith("remove ")));

    s.fixture.controls.evaluation = true;
    s.fixture.evaluate({
      kind: "labeled",
      actor: application.actor,
      label: application.label,
    });
    assert.equal(s.fixture.result!.format, grantResultFormat);
    assert.equal(s.fixture.result!.grant.status, "current");
    const link = await publish();
    assert.ok(link);
    assert.equal(await publish(), link);
    assert.ok(s.fixture.issue.labels.includes("wontfix"));
    assert.ok(s.fixture.issue.labels.includes("state:ready"));
    assert.deepEqual(
      s.fixture.writes.filter((write) => write.startsWith("remove ")),
      ["remove state:triage", "remove state:reporter"],
    );
  });

test("resuming a refused direct acceptance preserves a maintainer's later application", async () => {
  const s = direct();
  const tracker = s.connection.issueTracker;
  const addLabels = tracker.addLabels;
  tracker.addLabels = async (number, labels) => {
    if (labels.includes("state:ready"))
      s.fixture.controls.reviewAttestations = false;
    await addLabels(number, labels);
  };
  const removeLabel = tracker.removeLabel;
  tracker.removeLabel = async (number, label) => {
    if (label === "state:ready") throw new Error("interrupted cleanup");
    await removeLabel(number, label);
  };
  const publish = () => s.platform().postResult(4, s.accept(), s.resume());

  await assert.rejects(publish(), /interrupted cleanup/);
  assert.equal(s.fixture.result!.grant.status, "refused");
  assert.equal(s.fixture.result!.contract.revision, s.reviewed);
  const [evidence] = attestations(s);
  const actor = { login: "owner", bot: false };
  // The host can see the maintainer's new application before the validator.
  // The cleanup retry must preserve it even while the old verdict is posted.
  for (const action of ["removed", "added"] as const)
    s.fixture.changes.push({
      id: s.fixture.changes.length + 1,
      label: "state:ready",
      actor,
      action,
      time: `2026-10-08T03:00:0${action === "removed" ? 0 : 1}Z`,
    });
  await assert.rejects(publish(), /refused.*maintainer.*re-appl/i);
  assert.ok(s.fixture.issue.labels.includes("state:ready"));
  s.fixture.evaluate({ kind: "labeled", actor, label: "state:ready" });
  assert.equal(s.fixture.result!.grant.grantor, actor.login);
  assert.equal(await publish(), evidence.url);
  assert.deepEqual(attestations(s), [evidence]);
  assert.deepEqual(
    readyEvents(s).map(({ actor }) => actor?.login),
    ["factory[bot]", "owner", "owner"],
  );
});

async function assertAttestationBacksReadiness(s: ReturnType<typeof direct>) {
  const [attestation] = attestations(s);
  const comments = await s.connection.issueTracker.comments(4);
  const copied = comments.map((c) =>
    c.id === attestation.id ? { ...c, body: `${c.body}\n` } : c,
  );
  if (s.fixture.result!.format === grantResultFormat) {
    const read = (discussion: typeof comments) =>
      currentGrantNotice(s.connection, contractConfiguration, 4, discussion);
    assert.equal((await read(comments))?.application?.actor, "factory[bot]");
    assert.equal((await read(copied))?.current, false);
    return;
  }
  const facts = {
    comments,
    labelChanges: s.fixture.changes,
    ready: readyEvents(s).at(-1)!,
    bodyEditTime: s.fixture.issue.bodyEditTime,
    latestDeletion: null,
  };
  assert.equal(contractResultHold(facts, contractConfiguration), null);
  assert.equal(triageBacked(facts, contractConfiguration), true);
  assert.equal(
    triageBacked({ ...facts, comments: copied }, contractConfiguration),
    false,
  );
}

// Run a body edit through the platform and the validator.
function editBody(s: ReturnType<typeof direct>) {
  const { issue, edits } = s.fixture;
  issue.body = `${issue.body}\nAnswer within half a second.\n`;
  issue.bodyEditTime = "2026-10-08T05:00:00Z";
  edits[issue.nodeId!] = { id: "BODY_EDIT", editedAt: issue.bodyEditTime };
  s.fixture.evaluate({ kind: "edited", actor: { login: "owner" } });
}

test("acceptance waits for a valid v5 revision and keeps its ready application", async () => {
  const example = v5.examples.find(
    ({ name }) => name === "kept grant beside state:triage",
  )!;
  const s = direct();
  const { facts, latestReadyApplication } = example.live;
  const verdict = JSON.parse(
    example.line.slice("<!-- repo-canon:issue-contract-state ".length, -4),
  );
  s.fixture.controls.missingResult = true;
  Object.assign(s.fixture.issue, {
    nodeId: facts.issue,
    body: facts.body,
    bodyEditTime: facts.bodyEdit.editedAt,
    labels: [...facts.labels],
  });
  s.fixture.edits[facts.issue] = facts.bodyEdit;
  s.fixture.changes.push({
    id: Number(latestReadyApplication),
    action: "added",
    label: "state:ready",
    actor: { login: verdict.grant.application.actor, bot: false },
    time: verdict.grant.application.at,
  });
  const feedback = {
    id: 99999,
    nodeId: "FEEDBACK",
    author: { login: contractConfiguration.contractResult.author, bot: true },
    body: `<!-- repo-canon:issue-contract-feedback -->\n${example.line}`,
    createdAt: verdict.evaluation.evaluatedAt,
    updatedAt: verdict.evaluation.evaluatedAt,
    url: "https://github.com/acme/widgets/issues/4#issuecomment-99999",
  };
  s.fixture.comments.push(feedback);
  const result = s.accept(verdict.contract.revision, []);
  const invalidVerdict = {
    ...verdict,
    contract: { ...verdict.contract, status: "invalid" },
  };
  feedback.body = `<!-- repo-canon:issue-contract-feedback -->\n<!-- ${contractConfiguration.contractResult.marker} ${JSON.stringify(invalidVerdict)} -->`;
  await assert.rejects(
    s.platform().postResult(4, result, s.resume()),
    (error) =>
      error instanceof ContractPublicationHold &&
      /restore contract validity.*fresh .*verdict/i.test(error.message) &&
      /keep state:ready/i.test(error.message),
  );
  assert.deepEqual(s.fixture.issue.labels, facts.labels);
  assert.deepEqual(attestations(s), []);
  feedback.body = `<!-- repo-canon:issue-contract-feedback -->\n${example.line}`;
  const link = await s.platform().postResult(4, result, s.resume());
  assert.ok(link);
  assert.deepEqual(s.fixture.issue.labels, ["state:ready"]);
  assert.deepEqual(
    readyEvents(s).map(({ id }) => id),
    [Number(latestReadyApplication)],
  );
  assert.deepEqual(attestations(s), []);
});

test("an acceptance attests the reviewed revision, then applies readiness once after the matching notice", async () => {
  const s = direct();
  const initial = s.fixture.result!;
  if (initial.format === grantResultFormat)
    assert.equal(initial.grant.status, "absent");
  else assert.equal(initial.format, "repo-canon/issue-contract-state/v1");
  const link = await s.platform().postResult(4, s.accept(), s.resume());
  assert.ok(link);
  const [attestation] = attestations(s);
  assert.equal(attestations(s).length, 1);
  assert.equal(link, attestation.url);
  assert.doesNotMatch(attestation.body, /<!-- repo-canon:run /);
  assert.match(
    attestation.body,
    /^\*\*Verdict:\*\* holds\.\n\n<sub>Generated by AI during triage · triage,/,
  );
  assert.match(
    attestation.body.split("\n").at(-1)!,
    /^<!-- scriptorium:run \{"run":"triage-7","outcome":"done"\} -->$/,
  );
  const result = s.fixture.result!;
  if (result.format === grantResultFormat) {
    assert.equal(result.contract.status, "valid");
    assert.equal(result.contract.revision, s.reviewed);
    assert.equal(result.grant.status, "current");
    assert.equal(result.grant.grantor, "factory[bot]");
  } else {
    assert.equal(result.format, "repo-canon/issue-contract-state/v4");
    assert.equal(result.status, "approved");
    assert.equal(result.revision, s.reviewed);
    assert.equal(result.reviewer, "factory[bot]");
  }
  assert.equal(result.factoryReview.run, "triage-7");
  assert.equal(result.factoryReview.attestation.id, String(attestation.id));
  assert.equal(readyEvents(s).length, 1);
  assert.deepEqual(s.fixture.issue.labels, [
    "model:claude-opus-5-5",
    "state:ready",
  ]);
  // A retry settles on the same attestation and readiness.
  assert.equal(await s.platform().postResult(4, s.accept(), s.resume()), link);
  assert.equal(attestations(s).length, 1);
  assert.equal(readyEvents(s).length, 1);

  await assertAttestationBacksReadiness(s);
});

for (const [arrival, minutes] of [
  ["before", 59],
  ["at", 60],
] as const)
  test(`direct publication resumes when a notice arrives ${arrival} the wait bound`, async () => {
    const s = direct();
    const publish = () => s.platform().postResult(4, s.accept(), s.resume());
    s.fixture.controls.evaluation = false;
    assert.equal(await publish(), null);
    assert.equal(dispatches(s), 1);
    assert.equal(await publish(), null);
    assert.equal(dispatches(s), 1);
    assert.equal(attestations(s).length, 1);
    assert.equal(readyEvents(s).length, 0);

    s.clock.now = new Date(s.clock.now.getTime() + minutes * 60_000);
    s.fixture.controls.evaluation = true;
    s.fixture.evaluate();
    assert.ok(await publish());
    assert.equal(dispatches(s), 1);
    assert.equal(attestations(s).length, 1);
    assert.equal(readyEvents(s).length, 1);
  });

for (const stage of ["before", "after"] as const)
  test(`a stale v5 verdict ${stage} the attestation requests bounded evaluation`, async () => {
    const s = direct();
    const publish = () => s.platform().postResult(4, s.accept(), s.resume());
    s.fixture.controls.evaluation = false;
    const startedAt = s.clock.now.getTime();
    if (stage === "after") {
      assert.equal(await publish(), null);
      assert.equal(dispatches(s), 1);
      assert.equal(attestations(s).length, 1);
    }

    const stale = v5.examples.find(
      ({ name }) => name === "freshness mismatch before reevaluation",
    )!;
    s.fixture.comments.push({
      id: 100_000,
      nodeId: "STALE_FEEDBACK",
      author: { login: contractConfiguration.contractResult.author, bot: true },
      body: `<!-- repo-canon:issue-contract-feedback -->\n${stale.line}`,
      createdAt: "2026-10-08T02:00:00Z",
      updatedAt: "2026-10-08T02:00:00Z",
      url: "https://github.com/acme/widgets/issues/4#issuecomment-100000",
    });
    assert.equal(await publish(), null);
    assert.equal(dispatches(s), 1);
    assert.equal(attestations(s).length, stage === "after" ? 1 : 0);

    s.clock.now = new Date(startedAt + 59 * 60_000);
    assert.equal(await publish(), null);
    assert.equal(dispatches(s), 1);
    s.clock.now = new Date(startedAt + 60 * 60_000);
    assert.equal(await publish(), null);
    assert.equal(dispatches(s), 2);
    assert.equal(await publish(), null);
    assert.equal(dispatches(s), 2);
    assert.equal(readyEvents(s).length, 0);
  });

test("an upgraded validator can recover a retained acceptance from the bounded runner request", async () => {
  const s = direct();
  s.fixture.controls.reviewAttestations = false;
  const requests: number[] = [];
  const publish = () =>
    s.platform().postResult(4, s.accept(), {
      ...s.resume(),
      evaluate(issue) {
        requests.push(issue);
        s.fixture.evaluate({
          kind: "edited",
          actor: { login: "factory[bot]" },
        });
      },
    });
  const start = s.clock.now.getTime();
  const staleNotice = /names no review attestation/;
  await assert.rejects(publish(), staleNotice);
  assert.deepEqual(requests, [4]);
  s.fixture.controls.reviewAttestations = true;
  s.clock.now = new Date(start + 60 * 60_000 - 1);
  await assert.rejects(publish(), staleNotice);
  assert.deepEqual(requests, [4]);
  assert.equal(readyEvents(s).length, 0);
  s.clock.now = new Date(start + 60 * 60_000);
  await assert.rejects(publish(), staleNotice);
  assert.deepEqual(requests, [4, 4]);
  s.clock.now = new Date(start + 60 * 60_000 + 1);
  assert.ok(await publish());
  assert.ok(await publish());
  assert.deepEqual(requests, [4, 4]);
  assert.equal(readyEvents(s).length, 1);
  assert.equal(attestations(s).length, 1);
  assert.equal(dispatches(s), 0);
});

test("a notice naming another revision after the attestation stops in the triage state without readiness", async () => {
  const s = direct();
  s.fixture.controls.evaluation = false;
  assert.equal(await s.platform().postResult(4, s.accept(), s.resume()), null);
  s.fixture.issue.labels = [];
  s.fixture.controls.evaluation = true;
  editBody(s);
  const result = s.fixture.result!;
  assert.notEqual((result.contract ?? result).revision, s.reviewed);
  await assert.rejects(
    s.platform().postResult(4, s.accept(), s.resume()),
    (error) =>
      error instanceof ContractPublicationStop &&
      /names another revision than the attested/.test(error.message),
  );
  assert.deepEqual(s.fixture.issue.labels, ["state:triage"]);
  assert.equal(readyEvents(s).length, 0);
  assert.equal(attestations(s).length, 1);
});

test("a body changed before the attestation stops without posting one", async () => {
  const s = direct();
  editBody(s);
  await assert.rejects(
    s.platform().postResult(4, s.accept(), s.resume()),
    (error) =>
      error instanceof ContractPublicationStop &&
      /body changed after its review/.test(error.message),
  );
  // With v5, a stale observation waits for the validator to evaluate the edit.
  const t = direct();
  t.fixture.controls.evaluation = false;
  editBody(t);
  const publish = () => t.platform().postResult(4, t.accept(), t.resume());
  if (t.fixture.result!.format === grantResultFormat) {
    assert.equal(await publish(), null);
    assert.equal(dispatches(t), 1);
    t.fixture.controls.evaluation = true;
    t.fixture.evaluate();
  }
  await assert.rejects(publish(), ContractPublicationStop);
  for (const run of [s, t]) {
    assert.equal(attestations(run).length, 0);
    assert.equal(readyEvents(run).length, 0);
    assert.deepEqual(run.fixture.issue.labels, ["state:triage"]);
  }
});

test("an installed module without the review attestation refuses the acceptance result as invalid", async () => {
  const s = direct();
  const text = JSON.stringify({
    outcome: "done",
    state: "state:ready",
    body: "**Verdict:** holds.",
    revision: s.reviewed,
  });
  assert.deepEqual(
    parseRunResult(
      text,
      contractConfiguration,
      "triage",
      reviewAttestation({}),
    ),
    {
      invalid:
        "its run result accepts a revision, but the repository's installed issue-contract module has no review attestation",
    },
  );
  assert.equal(
    (parseRunResult(text, contractConfiguration, "triage") as RunResult)
      .revision,
    s.reviewed,
  );
  assert.deepEqual(s.fixture.writes, []);
});

for (const boundary of [
  "after-comment",
  "comment",
  "labels",
  "ready-checkpoint",
])
  test(`an acceptance interrupted at ${boundary} recovers without a second attestation or readiness`, async () => {
    const s = direct();
    if (boundary !== "ready-checkpoint") s.fixture.controls.fail = boundary;
    const progress = s.resume();
    const save = progress.save;
    progress.save = (state) => {
      if (boundary === "ready-checkpoint" && state.readyRequested)
        throw new Error("lost readiness checkpoint");
      save(state);
    };
    await assert.rejects(s.platform().postResult(4, s.accept(), progress));
    assert.ok(await s.platform().postResult(4, s.accept(), s.resume()));
    assert.equal(attestations(s).length, 1);
    assert.equal(readyEvents(s).length, 1);
    const result = s.fixture.result!;
    if (result.format === grantResultFormat)
      assert.equal(result.grant.status, "current");
    else assert.equal(result.status, "approved");
    assert.equal(s.checkpoint?.readyRequested, true);
  });

test("a runner host's evaluation requests replace the workflow dispatch, on retry too", async () => {
  const s = setup();
  const requested: number[] = [];
  const progress = (): PublicationProgress => ({
    ...s.resume(),
    evaluate(issue) {
      requested.push(issue);
      s.fixture.evaluate();
    },
  });
  let link: string | null = null;
  for (let pass = 0; pass < 5 && !link; pass++)
    link = await s.platform().postResult(4, post(), progress());
  assert.match(link!, /github.com/);
  await s.platform().postResult(4, post(), progress());
  assert.equal(dispatches(s), 0);
  assert.ok(requested.length >= 2);
  assert.ok(requested.every((issue) => issue === 4));
});

for (const route of ["plain", "prepared", "body", "acceptance"] as const) {
  test(`${route} triage replaces stale model labels before readiness`, async () => {
    const acceptance = route === "acceptance" ? direct() : undefined;
    const s = acceptance ?? setup();
    if (route === "prepared") s.fixture.controls.mode = "prepared";
    s.fixture.issue.labels.push("priority:low", "model:old", "MODEL:another");
    if (!acceptance) s.fixture.issue.labels.push("type:bug");
    acceptance?.fixture.evaluate();
    const requested = acceptance
      ? acceptance.accept()
      : post(contractConfiguration, ["type:bug", "model:gpt-6.1-sol"]);
    if (route === "plain") delete requested.triage;
    assert.ok(await s.platform().postResult(4, requested, s.resume()));
    const chosen =
      route === "acceptance" ? "model:claude-opus-5-5" : "model:gpt-6.1-sol";
    assert.deepEqual(
      s.fixture.issue.labels.filter((label) =>
        label.toLowerCase().startsWith("model:"),
      ),
      [chosen],
    );
    assert.ok(s.fixture.issue.labels.includes("priority:low"));
    if (!acceptance) assert.ok(s.fixture.issue.labels.includes("type:bug"));
    const ready = s.fixture.writes.indexOf("label state:ready");
    for (const stale of ["model:old", "MODEL:another"]) {
      const removed = s.fixture.writes.indexOf(`remove ${stale}`);
      assert.ok(removed >= 0 && removed < ready);
    }
  });
}

for (const route of ["plain", "prepared", "body", "acceptance"] as const) {
  for (const matching of ["model:gpt-6.1-sol", "MODEL:GPT-6.1-SOL"]) {
    test(`${route} triage preserves matching ${matching} without label writes for it`, async () => {
      const acceptance = route === "acceptance" ? direct() : undefined;
      const s = acceptance ?? setup();
      if (route === "prepared") s.fixture.controls.mode = "prepared";
      s.fixture.issue.labels.push(matching, "model:old");
      acceptance?.fixture.evaluate();
      const requested = acceptance
        ? acceptance.accept(acceptance.reviewed, ["model:gpt-6.1-sol"])
        : post();
      if (route === "plain") delete requested.triage;
      const additions: string[] = [];
      const add = s.connection.issueTracker.addLabels;
      s.connection.issueTracker.addLabels = async (number, labels) => {
        additions.push(...labels);
        return add(number, labels);
      };
      assert.ok(await s.platform().postResult(4, requested, s.resume()));
      assert.deepEqual(
        s.fixture.issue.labels.filter((label) =>
          label.toLowerCase().startsWith("model:"),
        ),
        [matching],
      );
      assert.equal(additions.includes("model:gpt-6.1-sol"), false);
      assert.equal(s.fixture.writes.includes(`remove ${matching}`), false);
    });
  }

  test(`${route} triage without a requested model keeps existing model labels`, async () => {
    const acceptance = route === "acceptance" ? direct() : undefined;
    const s = acceptance ?? setup();
    if (route === "prepared") s.fixture.controls.mode = "prepared";
    s.fixture.issue.labels.push("model:old");
    acceptance?.fixture.evaluate();
    const requested = acceptance
      ? acceptance.accept(acceptance.reviewed, [])
      : post(contractConfiguration, ["type:enhancement"]);
    if (route === "plain") delete requested.triage;
    assert.ok(await s.platform().postResult(4, requested, s.resume()));
    assert.ok(s.fixture.issue.labels.includes("model:old"));
    assert.equal(s.fixture.writes.includes("remove model:old"), false);
  });

  test(`${route} triage retry removes labels still present after a partial model write`, async () => {
    const acceptance = route === "acceptance" ? direct() : undefined;
    const s = acceptance ?? setup();
    if (route === "prepared") s.fixture.controls.mode = "prepared";
    s.fixture.issue.labels.push("model:old", "model:another");
    acceptance?.fixture.evaluate();
    const requested = acceptance ? acceptance.accept() : post();
    if (route === "plain") delete requested.triage;
    const remove = s.connection.issueTracker.removeLabel;
    let interrupted = false;
    s.connection.issueTracker.removeLabel = async (number, label) => {
      await remove(number, label);
      if (!interrupted && label === "model:old") {
        interrupted = true;
        throw new Error("lost connection after first model removal");
      }
    };
    await assert.rejects(
      s.platform().postResult(4, requested, s.resume()),
      /lost connection/,
    );
    assert.ok(s.fixture.issue.labels.includes("model:another"));
    assert.ok(await s.platform().postResult(4, requested, s.resume()));
    const chosen =
      route === "acceptance" ? "model:claude-opus-5-5" : "model:gpt-6.1-sol";
    assert.deepEqual(
      s.fixture.issue.labels.filter((label) =>
        label.toLowerCase().startsWith("model:"),
      ),
      [chosen],
    );
    assert.ok(
      s.fixture.writes.indexOf("remove model:another") <
        s.fixture.writes.indexOf("label state:ready"),
    );
  });
}

test("a triage stop replaces only the configured model label family", async () => {
  const configuration = {
    ...contractConfiguration,
    modelLabelPrefix: "choice:",
  };
  const s = setup(configuration);
  s.fixture.issue.labels.push(
    "choice:old",
    "CHOICE:another",
    "model:keep",
    "type:bug",
  );
  const requested = resultPost(
    {
      outcome: "stop",
      state: "state:owner",
      labels: ["CHOICE:gpt-6.1-sol"],
      body: "Owner must decide.",
    },
    run,
    configuration,
  );
  assert.ok(await s.platform().postResult(4, requested));
  assert.deepEqual(s.fixture.issue.labels, [
    "model:keep",
    "type:bug",
    "CHOICE:gpt-6.1-sol",
    "state:owner",
  ]);
});

for (const route of ["body", "acceptance"] as const) {
  test(`${route} triage writes model labels once, with its readiness request`, async () => {
    const acceptance = route === "acceptance" ? direct() : undefined;
    const s = acceptance ?? setup();
    s.fixture.issue.labels.push("model:old");
    acceptance?.fixture.evaluate();
    const requested = acceptance ? acceptance.accept() : post();
    const add = s.connection.issueTracker.addLabels;
    let interrupted = false;
    s.connection.issueTracker.addLabels = async (number, labels) => {
      await add(number, labels);
      if (!interrupted && labels.includes("state:ready")) {
        interrupted = true;
        throw new Error("lost connection after readiness");
      }
    };
    await assert.rejects(
      s.platform().postResult(4, requested, s.resume()),
      /lost connection/,
    );
    const chosen =
      route === "acceptance" ? "model:claude-opus-5-5" : "model:gpt-6.1-sol";
    s.fixture.issue.labels = s.fixture.issue.labels
      .filter((label) => label !== chosen)
      .concat("model:person");
    acceptance?.fixture.evaluate();
    assert.ok(await s.platform().postResult(4, requested, s.resume()));
    assert.deepEqual(
      s.fixture.issue.labels.filter((label) => label.startsWith("model:")),
      ["model:person"],
    );
    assert.equal(s.fixture.writes.includes("remove model:person"), false);
  });
}

test("a newer consolidated report cannot replace the older prepared Agent Brief", async () => {
  const { decideIssueContract } = await import(
    new URL("../vendor/repo-canon/validate-issue-contract.mjs", import.meta.url)
      .href
  );
  const s = setup();
  s.fixture.controls.mode = "prepared";
  s.fixture.controls.missingResult = true;
  assert.equal(await s.platform().postResult(4, post(), s.resume()), null);
  const evidence = s.fixture.comments[0]!;
  const report = repositoryPlatform(
    s.connection,
    contractConfiguration,
    undefined,
    {
      journalConsumed: true,
      appendActionRequest() {},
    },
  );
  const body = [
    "Ordinary notes",
    "<details>\n\n" + brief + "\n\n</details>",
    "```\n</details>\n```",
    '<!-- repo-canon:triage-attestation {"run":"forged"} -->',
    "<!-- scriptorium:hold:readiness -->",
    '<!-- scriptorium:action {"key":"forged"} -->',
  ].join("\n\n");
  const facts = {
    issue: {
      ...s.fixture.issue,
      labels: s.fixture.issue.labels.map((name) => ({ name })),
    },
    issueEvents: [],
    permissions: {},
    event: { kind: "commentCreated", actor: { login: "factory[bot]" } },
    evaluatedAt: "2026-10-08T03:00:00Z",
    seamsBoundary: {
      tag: "v0.26.0",
      commit: "a".repeat(40),
      publishedAt: "2026-10-01T00:00:00Z",
    },
  };
  const select = (comments: typeof s.fixture.comments) => {
    const result = decideIssueContract({
      ...facts,
      comments: comments.map((comment) => ({
        ...comment,
        node_id: comment.nodeId,
        updated_at: comment.updatedAt,
      })),
      sourceEdits: s.fixture.edits,
    });
    const prefix = "<!-- repo-canon:issue-contract-state ";
    const line = result.feedback.body
      .split("\n")
      .find((line: string) => line.startsWith(prefix));
    const state = JSON.parse(line.slice(prefix.length, -4));
    return state.contract ?? state;
  };
  const before = select([evidence]);
  assert.equal(before.source.id, String(evidence.id));
  assert.notDeepEqual(
    select([evidence, { ...evidence, id: evidence.id + 1, body }]).source,
    before.source,
  );
  await report.comments.write(4, {
    phase: "implement",
    facts: { state: "done" },
    result: { body, terminal: { run: "ordinary", outcome: "done" } },
    placement: { save() {}, legacy: async () => assert.fail("the body fits") },
  });
  const after = select(s.fixture.comments);
  assert.deepEqual(after.source, before.source);
  assert.equal(after.status, before.status);
  assert.equal(s.fixture.comments[0]!.body, evidence.body);
});

test("condensed acceptance keeps authenticated evidence separate from report notes", async () => {
  const s = direct();
  const platform = repositoryPlatform(
    s.connection,
    contractConfiguration,
    undefined,
    {
      journalConsumed: true,
      appendActionRequest() {},
    },
  );
  const link = await platform.postResult(4, s.accept(), {
    ...s.resume(),
    consolidate: true,
  });
  assert.ok(link);
  assert.match(
    attestations(s)[0]!.body,
    /<summary>Reviewed revision<\/summary>/,
  );
  assert.doesNotMatch(attestations(s)[0]!.body, /Verdict/);
  await platform.comments.write(4, {
    phase: "triage",
    facts: { state: "done", evidence: link, notice: s.checkpoint!.notice },
    result: {
      body: "**Verdict:** holds.",
      terminal: { run: "triage-7", outcome: "done" },
    },
    placement: { save() {}, legacy: async () => assert.fail("the notes fit") },
  });
  const report = s.fixture.comments.find((comment) =>
    comment.body.includes("**Verdict:** holds."),
  );
  assert.ok(report);
  assert.ok(report.body.includes(link));
  assert.ok(report.body.includes(s.checkpoint!.notice!));
  assert.equal(readyEvents(s).length, 1);
  assert.equal(attestations(s).length, 1);
  await assertAttestationBacksReadiness(s);
});
