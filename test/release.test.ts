import assert from "node:assert/strict";
import { test } from "node:test";
import { publish, releaseNotes } from "../scripts/release.ts";

test("release notes are just the matching section, including its subheadings", () => {
  const notes = "- Added support.\n\n### Migration\n\nKeep this.";
  const log = `# Changelog\n\n## 0.3.0\n\n${notes}\n\n## 0.2.0\n\nEarlier.\n`;
  assert.equal(releaseNotes("v0.3.0", "0.3.0", log), notes);
  assert.equal(releaseNotes("v0.2.0", "0.2.0", log), "Earlier.");
  assert.equal(
    releaseNotes(
      "v1.0.0",
      "1.0.0",
      "## 1.0.0\r\n\r\n    code\r\n    block\r\n",
    ),
    "    code\n    block",
  );
});

test("fenced headings neither end a release nor create another release section", () => {
  const notes = [
    "Use this issue template:",
    "",
    "```markdown",
    "## Summary",
    "Describe the change.",
    "```",
    "",
    "### Migration",
    "",
    "Update the template before upgrading.",
  ].join("\n");
  const log = `## 1.2.3\n\n${notes}\n\n## 1.2.2\nEarlier.\n`;
  assert.equal(releaseNotes("v1.2.3", "1.2.3", log), notes);
  assert.throws(
    () => releaseNotes("v1.2.3", "1.2.3", "~~~md\n## 1.2.3\nExample\n~~~"),
    /CHANGELOG/,
  );
});

test("only plain version tags matching the manifest can publish", () => {
  for (const [tag, version] of [
    ["scriptorium-v1.2.3", "1.2.3"],
    ["v1.2.4", "1.2.3"],
    ["v01.2.3", "01.2.3"],
    ["v1.2.3-rc.1", "1.2.3-rc.1"],
    ["v1.2.3+build", "1.2.3+build"],
  ]) {
    assert.throws(() => releaseNotes(tag, version, `## ${version}\nNotes`));
  }
});

test("missing, empty, dated or duplicate changelog sections stop publication", () => {
  for (const log of [
    "## 1.2.30\nOther",
    "## 1.2.3\n \n## 1.2.2\nOther",
    "## 1.2.3 - 2026-01-01\nNotes",
    "## 1.2.3\nA\n## 1.2.3\nB",
  ]) {
    assert.throws(() => releaseNotes("v1.2.3", "1.2.3", log), /CHANGELOG/);
  }
});

test("publication verifies the tag and a retry leaves a matching release alone", async () => {
  const calls: string[][] = [];
  const gh = (args: string[], input?: string) => {
    calls.push(args);
    assert.equal(input, "Notes");
  };
  const existing = {
    tag_name: "v0.3.0",
    name: "Scriptorium 0.3.0",
    body: "Notes",
    draft: false,
    prerelease: false,
  };
  await publish("v0.3.0", "Notes", new Response(null, { status: 404 }), gh);
  await publish("v0.3.0", "Notes", Response.json(existing), gh);
  assert.deepEqual(calls, [
    [
      "release",
      "create",
      "v0.3.0",
      "--verify-tag",
      "--title",
      "Scriptorium 0.3.0",
      "--notes-file",
      "-",
    ],
  ]);
  for (const response of [
    new Response(null, { status: 503 }),
    Response.json({ ...existing, body: "Different" }),
    Response.json({ ...existing, prerelease: true }),
    Response.json({ ...existing, draft: true }),
  ]) {
    await assert.rejects(publish("v0.3.0", "Notes", response, gh));
  }
  assert.equal(calls.length, 1);
});
