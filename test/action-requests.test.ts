import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createActionRequests } from "../src/action-requests.ts";

const request = {
  version: 1 as const,
  key: "an opaque stable key 🧪",
  recipient: "owner" as const,
  permalink: "https://example.test/issue#comment",
  time: "2026-12-01T12:00:00Z",
};

test("a journal consumer sees one complete record per distinct action after replay and a short append", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "scriptorium-actions-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = join(directory, "action-requests.jsonl");
  const line = `${JSON.stringify(request)}\n`;
  const bytes = Buffer.from(line);
  writeFileSync(log, bytes.subarray(0, bytes.indexOf(Buffer.from("🧪")) + 1));
  writeFileSync(
    join(directory, "action-requests-state.json"),
    JSON.stringify({
      version: 1,
      offset: 0,
      pending: line,
    }),
  );
  const journal = createActionRequests(directory);
  journal.recover();
  journal.append(request);
  const next = { ...request, key: "a distinct occasion" };
  journal.append(next);
  createActionRequests(directory).append(next);
  const visible = readFileSync(log, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(visible, [request, next]);
});
