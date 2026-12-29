import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

export type ReleaseIdentity = {
  version: string;
  commit: string | null;
  startedAt: string;
};

// Numeric SemVer identifiers cannot have leading zeroes, except in build metadata.
const versionPattern =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function packageVersion(value: unknown): value is string {
  return typeof value === "string" && versionPattern.test(value);
}

export function sourceCommit(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
}

async function packageCommit(
  root: string,
  readCommit: (root: string) => Promise<string>,
): Promise<string | null> {
  try {
    const commit = (await readCommit(root)).trim();
    return sourceCommit(commit) ? commit : null;
  } catch {
    return null;
  }
}

export async function captureRelease(
  readCommit: (root: string) => Promise<string>,
): Promise<ReleaseIdentity | null> {
  const root = fileURLToPath(new URL("..", import.meta.url));
  try {
    const version: unknown = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    )?.version;
    return packageVersion(version)
      ? {
          version,
          commit: await packageCommit(root, readCommit),
          startedAt: new Date(performance.timeOrigin).toISOString(),
        }
      : null;
  } catch {
    return null;
  }
}
