import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import moduleDigests from "./module-digests.json" with { type: "json" };

const canonicalRoot = resolve(import.meta.dirname, "..", "..", "..", "..");

function canonicalModulesMatch() {
  try {
    return Object.entries(moduleDigests).every(([path, digest]) => {
      const contents = readFileSync(join(canonicalRoot, path));
      return createHash("sha256").update(contents).digest("hex") === digest;
    });
  } catch {
    return false;
  }
}

// Select one complete set so adopted consumers share canonical class identity.
const adopted = canonicalModulesMatch();

export function runtimeModule(path) {
  if (adopted) return pathToFileURL(join(canonicalRoot, path)).href;
  return new URL(`./${path.replace(/(?<=\.)js$/, "mjs")}`, import.meta.url).href;
}
