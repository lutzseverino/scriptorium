import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import manifest from "../package.json" with { type: "json" };

export function releaseTag(version: string): string {
  assert.match(
    version,
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/,
    "Expected X.Y.Z",
  );
  // The last release before the switch keeps its published schema identity.
  return version === "6.0.0" ? `scriptorium-v${version}` : `v${version}`;
}

export const tag = releaseTag(manifest.version);
const schemaPath = "schemas/factory-configuration.schema.json";
const examplesPath = "docs/usage/factory-configuration.md";

function schemaUrl(tag: string) {
  return `https://raw.githubusercontent.com/lutzseverino/scriptorium/${tag}/${schemaPath}`;
}

export const configurationSchemaUrl = schemaUrl(tag);

export function schemaFiles(version: string) {
  const target = releaseTag(version);
  const schema = readFileSync(schemaPath, "utf8")
    .replace(/"\$id": "[^"]+"/, `"$id": "${schemaUrl(target)}"`)
    .replace(/Scriptorium v[\d.]+ /, `Scriptorium v${version} `)
    .replaceAll(/scriptorium\/blob\/[^/]+\//g, `scriptorium/blob/${target}/`);
  const examples = readFileSync(examplesPath, "utf8").replaceAll(
    /"\$schema": "[^"]+"/g,
    `"$schema": "${schemaUrl(target)}"`,
  );
  return new Map([
    [schemaPath, schema],
    [examplesPath, examples],
  ]);
}

if (import.meta.main) {
  for (const [file, contents] of schemaFiles(manifest.version))
    writeFileSync(file, contents);
}
