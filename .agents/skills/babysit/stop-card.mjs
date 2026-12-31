import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, posix } from "node:path";

const fullHead = /^[0-9a-f]{40}$/;
const excluded =
  /(?:^|\/)(?:__fixtures__|fixtures?|vendor(?:ed)?|third[_-]party|node_modules|generated|__generated__)(?:\/|$)/i;
const skillRuntime = /^\.agents\/skills\/[^/]+\/runtime\//;
const generated = /(?:\.generated\.|\.gen\.|\.min\.|\.pb\.go$|_pb2\.py$)/i;
const codeExtension =
  /^\.(?:[cm]?[jt]sx?|vue|svelte|astro|css|scss|sass|less|html?|sh|bash|zsh|fish|ps1|bat|cmd|py|pyw|rb|rake|php|pl|pm|lua|r|jl|go|rs|c|h|cc|hh|cpp|hpp|cxx|hxx|m|mm|swift|java|groovy|gradle|kts?|scala|cs|fsx?|fsproj|vb|exs?|erl|hrl|elm|hs|lhs|clj[cs]?|edn|ml|mli|pas|zig|dart|sql|proto|tf|hcl|nix|v|sv|vhd|asm|s)$/i;
const codeName =
  /^(?:Dockerfile|Containerfile|Makefile|GNUmakefile|Jenkinsfile|Rakefile|Justfile)(?:\.|$)/i;

/** @param {string[]} args @param {Pick<import("node:child_process").ExecFileSyncOptions, "env" | "input">} [options] */
const git = (args, options) =>
  execFileSync("git", args, {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    ...options,
  });

function addedLines(mergeBase, head) {
  const fields = git([
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--find-renames",
    "--numstat",
    "-z",
    mergeBase,
    head,
    "--",
  ]).split("\0");
  const additions = new Map();
  for (let index = 0; index < fields.length - 1; index++) {
    const [, added, name] =
      /^(\d+|-)\t(?:\d+|-)\t([\s\S]*)$/.exec(fields[index]) ?? [];
    if (name === undefined) throw new Error("Unreadable Git diff.");
    // Rename records leave the name blank and give the old and new paths next.
    const path = name || fields[(index += 2)];
    if (
      Number(added) > 0 &&
      !excluded.test(path) &&
      !skillRuntime.test(path) &&
      !generated.test(path)
    )
      additions.set(path, Number(added));
  }
  return additions;
}

function codePaths(head, paths) {
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    ),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_OBJECT_DIRECTORY: git([
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "objects",
    ]).trim(),
  };
  const isolated = mkdtempSync(join(tmpdir(), "review-growth-attributes-"));
  try {
    // Read the measured head's attributes without local or global overrides.
    git(["init", "--bare", "--quiet", "--template=", isolated], { env });
    const inTree = (args, input = "") =>
      git(["--git-dir", isolated, ...args], { env, input });
    inTree(["read-tree", head]);
    const attribs = inTree(
      [
        "check-attr",
        "--cached",
        "-z",
        "--stdin",
        "linguist-vendored",
        "linguist-generated",
        "linguist-documentation",
        "linguist-language",
      ],
      `${paths.join("\0")}\0`,
    ).split("\0");
    const ignored = new Set();
    const taggedCode = new Set();
    for (let i = 0; i + 2 < attribs.length; i += 3) {
      const [path, name, value] = attribs.slice(i, i + 3);
      if (name === "linguist-language") {
        if (!["unspecified", "unset"].includes(value)) taggedCode.add(path);
      } else if (["set", "true"].includes(value)) ignored.add(path);
    }
    const authored = paths.filter((path) => !ignored.has(path));
    const namedCode = authored.filter(
      (path) =>
        taggedCode.has(path) ||
        codeExtension.test(posix.extname(path)) ||
        codeName.test(posix.basename(path)),
    );
    const named = new Set(namedCode);
    const candidates = new Set(
      authored.filter((path) => !named.has(path) && !posix.extname(path)),
    );
    if (!candidates.size) return namedCode;

    // Use the committed executable mode and shebang, even for historical heads.
    const scripts = inTree(["ls-files", "--stage", "-z"])
      .split("\0")
      .flatMap((record) => {
        const [, blob, path] =
          /^100755 ([0-9a-f]+) 0\t([\s\S]+)$/.exec(record) ?? [];
        return candidates.has(path) &&
          inTree(["cat-file", "blob", blob]).startsWith("#!")
          ? [path]
          : [];
      });
    return [...namedCode, ...scripts];
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
}

function measure(base, head) {
  if (!fullHead.test(base ?? "") || !fullHead.test(head ?? ""))
    return undefined;
  try {
    const mergeBase = git(["merge-base", base, head]).trim();
    const added = addedLines(mergeBase, head);
    const paths = added.size ? codePaths(head, [...added.keys()]) : [];
    const byPath = new Map(paths.map((path) => [path, added.get(path)]));
    return {
      mergeBase,
      byPath,
      lines: [...byPath.values()].reduce((sum, n) => sum + n, 0),
    };
  } catch {
    // Missing historical objects or unreadable Git data cannot establish zero.
    return undefined;
  }
}

const signed = (lines) => (lines > 0 ? `+${lines}` : String(lines));

function growth(first, stopped) {
  if (!first || !stopped)
    return ["- Difference: unavailable.", "- Contributing paths: unavailable."];
  const paths = new Set([...first.byPath.keys(), ...stopped.byPath.keys()]);
  const changes = [...paths].sort().flatMap((path) => {
    const before = first.byPath.get(path) ?? 0;
    const after = stopped.byPath.get(path) ?? 0;
    return before === after
      ? []
      : [
          `  - ${JSON.stringify(path)} · ${before} → ${after} (${signed(after - before)})`,
        ];
  });
  return [
    `- Difference: ${signed(stopped.lines - first.lines)} authored-code additions.`,
    ...(changes.length
      ? ["- Contributing paths", ...changes]
      : ["- Contributing paths: none."]),
  ];
}

const describe = (label, head, measurement) =>
  `- ${label}: ${head ?? "unavailable"} · ${
    measurement
      ? `${measurement.lines} additions in authored code from ${measurement.mergeBase}`
      : "authored-code additions unavailable"
  }`;

export function stopCard(number, pull, attempts, limit, reason) {
  const heads = attempts?.attemptHeads;
  const base = pull?.base?.sha;
  const first = measure(base, attempts?.firstReviewed);
  const stopped = measure(base, pull?.head?.sha);
  return [
    `⏸️ **PR #${number} stopped**`,
    "",
    reason,
    "",
    `- Implementation attempts: ${heads ? `${heads.length}/${limit} · ${heads.join(", ") || "none"}` : "unavailable"}`,
    describe("First reviewed head", attempts?.firstReviewed, first),
    describe("Stopped head", pull?.head?.sha, stopped),
    ...growth(first, stopped),
    "- Default disposition: **simplify pass**, for the owner to decide. An exhausted PR cannot resume implementation.",
    "",
  ].join("\n");
}
