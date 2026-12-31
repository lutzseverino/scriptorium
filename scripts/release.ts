import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import manifest from "../package.json" with { type: "json" };
// @ts-expect-error Canon's installed Markdown reader has no TypeScript declarations.
import { interpretMarkdown } from "../operations/lib/rendered-markdown.mjs";
import { releaseTag } from "./release-schema.ts";

export function releaseNotes(
  tag: string,
  version: string,
  changelog: string,
): string {
  assert.equal(tag, releaseTag(version), "Tag must match package.json");
  assert.ok(tag.startsWith("v"), "Only plain vX.Y.Z tags can publish");
  const source = changelog.replace(/\r\n?/g, "\n");
  const headings: { index: number; length: number; level: number }[] =
    interpretMarkdown(source).markdownHeadings;
  const sections = headings.filter(
    ({ level, index, length }) =>
      level === 2 &&
      source.slice(index, index + length).trimEnd() === `## ${version}`,
  );
  assert.equal(
    sections.length,
    1,
    `Expected one ## ${version} in CHANGELOG.md`,
  );
  const [section] = sections;
  const next = headings.find(
    ({ index, level }) => index > section.index && level <= section.level,
  );
  const notes = source
    .slice(section.index + section.length, next?.index)
    .replace(/^(?:[ \t]*\n)+/, "")
    .trimEnd();
  assert.ok(notes, `Empty ## ${version} in CHANGELOG.md`);
  return notes;
}

export async function publish(
  tag: string,
  notes: string,
  existing: Response,
  gh: (args: string[], input: string) => void,
): Promise<void> {
  const title = `Scriptorium ${tag.slice(1)}`;
  if (existing.status === 404) {
    gh(
      [
        "release",
        "create",
        tag,
        "--verify-tag",
        "--title",
        title,
        "--notes-file",
        "-",
      ],
      notes,
    );
    return;
  }
  assert.ok(existing.ok, `Release lookup failed: HTTP ${existing.status}`);
  const release = await existing.json();
  assert.equal(release.tag_name, tag);
  assert.equal(release.name, title);
  assert.equal(release.body.replaceAll("\r\n", "\n"), notes);
  assert.equal(release.draft, false);
  assert.equal(release.prerelease, false);
}

if (import.meta.main) {
  const tag = process.env.TAG;
  assert.ok(tag, "Missing TAG");
  const notes = releaseNotes(
    tag,
    manifest.version,
    readFileSync("CHANGELOG.md", "utf8"),
  );
  if (process.argv[2] === "--publish") {
    const existing = await fetch(
      `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/releases/tags/${tag}`,
      { headers: { Authorization: `Bearer ${process.env.GH_TOKEN}` } },
    );
    await publish(tag, notes, existing, (args, input) => {
      execFileSync("gh", args, {
        input,
        stdio: ["pipe", "inherit", "inherit"],
      });
    });
  }
}
