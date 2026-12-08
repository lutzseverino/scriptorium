import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { ConnectionWithLinkAdditions } from "@lutzseverino/postern";
import { ContractPublicationHold } from "../src/contract-protocol.ts";
import {
  brief,
  contractConfiguration,
  contractFixture,
} from "./contract-fixture.ts";
import {
  briefComment,
  resultComment,
  resultState,
  seamsState,
} from "./contract-result-fixture.ts";
import v5 from "./fixtures/issue-contract-v5.json" with { type: "json" };

const canon = new URL(
  "../vendor/repo-canon/validate-issue-contract.mjs",
  import.meta.url,
).href;
const candidateCheck = new URL("../src/contract-result.ts", import.meta.url)
  .href;
// Replay Canon's preflight decision independently of the posted notice. Keep
// Canon's real notice readers and release-boundary lookup in the publication path.
const validator = `data:text/javascript,${encodeURIComponent(`
  export * from ${JSON.stringify(canon)};
  let notice;
  export function setCandidateNotice(body) { notice = body; }
  export function decideIssueContract() {
    return { exitCode: 0, message: "Valid triaged Agent Brief.", feedback: { body: notice } };
  }
`)}`;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (context.parentURL === candidateCheck && result.url === canon)
      return { url: validator, shortCircuit: true };
    return result;
  },
});
// Load the publication graph while the hook is active.
const { repositoryPlatform } = await import("../src/platform.ts");
hook.deregister();
const { resultPost } = await import("../src/run-result.ts");
const { setCandidateNotice } = await import(validator);

const requested = resultPost(
  {
    outcome: "done",
    state: "state:ready",
    labels: ["type:enhancement"],
    body: `✅ **Brief ready**\n\n${brief}\n\n**Seams:** No trigger`,
  },
  {
    id: "triage-7",
    kind: "triage",
    provider: "codex",
    model: "gpt-6.1-sol",
    effort: "high",
    attempt: 1,
  },
  contractConfiguration,
);
const previous = {
  ...briefComment,
  body: `✅ **Earlier brief**\n\n${brief}\n\n**Seams:** No trigger`,
};

function setup(state: unknown) {
  setCandidateNotice(resultComment(state).body);
  const fixture = contractFixture();
  fixture.controls.mode = "prepared";
  fixture.controls.missingResult = true;
  fixture.comments.push(previous);
  const connection = fixture.wrap({
    repository: {
      platform: "github",
      host: "github.com",
      path: "acme/widgets",
    },
    issueTracker: {},
    access: { request: () => assert.fail("unexpected platform request") },
  } as unknown as ConnectionWithLinkAdditions);
  const platform = repositoryPlatform(connection, contractConfiguration);
  return {
    fixture,
    publish: () =>
      platform.postResult(4, requested, {
        now: () => new Date("2026-10-09T00:00:00Z"),
        save() {},
      }),
  };
}

function legacyDecision(id: string) {
  return resultState({
    status: "awaiting-review",
    source: { type: "comment", id, editedAt: previous.updatedAt },
    label: null,
    reviewer: null,
    reviewEventId: null,
  });
}

const preparedNotice = v5.examples.find(
  ({ name }) => name === "issue 920 exempt Seams grant",
)!;
const verdict = JSON.parse(
  preparedNotice.line.slice("<!-- repo-canon:issue-contract-state ".length, -4),
);

for (const [format, decision] of [
  ["v1", legacyDecision],
  ["v3 base-v1", (id: string) => seamsState(legacyDecision(id))],
  [
    "v5",
    (id: string) => {
      const source = { ...verdict.contract.source, id };
      return {
        ...verdict,
        contract: { ...verdict.contract, source },
        seamsExemption: { ...verdict.seamsExemption, source },
      };
    },
  ],
] as const) {
  test(`prepared publication holds when Canon's ${format} decision selects the earlier comment`, async () => {
    const { fixture, publish } = setup(decision(String(previous.id)));
    const labels = [...fixture.issue.labels];
    await assert.rejects(
      publish(),
      (error) =>
        error instanceof ContractPublicationHold &&
        /Prepared Agent Brief did not pass Canon's candidate check/.test(
          error.message,
        ),
    );
    assert.deepEqual(fixture.writes, []);
    assert.deepEqual(fixture.comments, [previous]);
    assert.deepEqual(fixture.issue.labels, labels);
  });

  test(`prepared publication publishes when Canon's ${format} decision selects the candidate`, async () => {
    const { fixture, publish } = setup(decision("11"));
    assert.equal(await publish(), null);
    assert.deepEqual(
      fixture.comments.map(({ body }) => body),
      [previous.body, requested.comment],
    );
    assert.ok(fixture.issue.labels.includes("type:enhancement"));
    assert.ok(!fixture.issue.labels.includes("state:ready"));
  });
}
