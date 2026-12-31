import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import manifest from "../package.json" with { type: "json" };
import {
  configurationSchemaUrl,
  schemaFiles,
  tag,
} from "../scripts/release-schema.ts";
import { checkReleaseArtifact } from "../scripts/check-release-artifact.ts";

test("schema and every configuration example match package.json", async () => {
  for (const [file, expected] of schemaFiles(manifest.version)) {
    assert.equal(
      await readFile(file, "utf8"),
      expected,
      "Run pnpm release:sync",
    );
  }
});

test("sync prepares a plain tag and its schema and examples resolve together", async () => {
  const files = schemaFiles("7.2.1");
  const url =
    "https://raw.githubusercontent.com/lutzseverino/scriptorium/v7.2.1/schemas/factory-configuration.schema.json";
  const schema = JSON.parse(
    files.get("schemas/factory-configuration.schema.json")!,
  );
  assert.match(schema.description, /^Scriptorium v7\.2\.1 /);
  const examples = files.get("docs/usage/factory-configuration.md")!;
  const pins = [...examples.matchAll(/"\$schema": "([^"]+)"/g)];
  assert.ok(pins.length > 0);
  for (const pin of pins) assert.equal(pin[1], url);
  await checkReleaseArtifact(url, async (link) => {
    const path = link.split("/v7.2.1/")[1];
    return files.get(path) ?? readFile(path, "utf8");
  });
});

test("repositories can keep their older prefixed schema URLs", async () => {
  const legacy = "scriptorium-v4.0.0";
  await checkReleaseArtifact(
    configurationSchemaUrl.replace(tag, legacy),
    async (url) => {
      const text = await candidate(url.replace(legacy, tag));
      return text.replaceAll(tag, legacy);
    },
  );
});

// Resolve the candidate URLs against the checkout before the release exists.
const candidate = (url: string) => {
  const prefix = `https://raw.githubusercontent.com/lutzseverino/scriptorium/${tag}/`;
  assert.ok(url.startsWith(prefix), `unexpected artifact URL: ${url}`);
  return readFile(
    new URL(`../${url.slice(prefix.length)}`, import.meta.url),
    "utf8",
  );
};

test("the candidate release resolves its schema, supported fixtures and same-tag docs", async () => {
  await checkReleaseArtifact(configurationSchemaUrl, candidate);
});

test("the release artifact check refuses unresolved schema and documentation URLs", async () => {
  for (const missing of [
    "schemas/factory-configuration.schema.json",
    "docs/usage/factory-configuration.md",
    "docs/usage/sandbox-image.md",
  ])
    await assert.rejects(
      checkReleaseArtifact(configurationSchemaUrl, async (url) => {
        if (url.endsWith(missing)) throw new Error("HTTP 404");
        return candidate(url);
      }),
      /HTTP 404/,
    );
});

test("the release artifact check refuses moving schema or documentation references", async () => {
  await assert.rejects(
    checkReleaseArtifact(
      configurationSchemaUrl.replace(tag, "main"),
      candidate,
    ),
    /release tag/,
  );
  for (const field of ["$id", "description"])
    await assert.rejects(
      checkReleaseArtifact(configurationSchemaUrl, async (url) => {
        const text = await candidate(url);
        if (url !== configurationSchemaUrl) return text;
        const schema = JSON.parse(text);
        schema[field] = schema[field].replaceAll(tag, "main");
        return JSON.stringify(schema);
      }),
      /public URL|description must link/,
    );
});
