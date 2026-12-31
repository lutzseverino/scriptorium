import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import moduleDigests from "./runtime/module-digests.json" with { type: "json" };

const canonicalRoot = resolve(import.meta.dirname, "..", "..", "..");

function canonicalModulesMatch() {
  try {
    return Object.entries(moduleDigests).every(([path, digest]) => {
      // Latin-1 preserves every byte while normalizing Git's CRLF conversion.
      const contents = readFileSync(join(canonicalRoot, path), "latin1");
      return (
        createHash("sha256")
          .update(contents.replaceAll("\r\n", "\n"), "latin1")
          .digest("hex") === digest
      );
    });
  } catch {
    return false;
  }
}

// Select one complete set so adopted consumers share canonical class identity.
const adopted = canonicalModulesMatch();

export function runtimeModule(path) {
  if (adopted) return pathToFileURL(join(canonicalRoot, path)).href;
  throw new Error("Install the complete, matching Repo Canon runtime.");
}
