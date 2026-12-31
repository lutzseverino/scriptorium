import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LandingStop } from "./land-deadline.mjs";

const branchUpdate = fileURLToPath(
  new URL("./branch-update.mjs", import.meta.url),
);
const sha = /^[a-f0-9]{40}$/;
const permission =
  /\b(?:permission denied|permission to [\w.-]+\/[\w.-]+\.git denied to|access denied|authentication failed|could not read username|write access .* not granted|not permitted|not authorized|repository not found|refusing to allow .* (?:App|token)|(?:403|401)\b)/i;

export function gitDelivery(attempt, root) {
  const git = async (args, cwd = root) => {
    try {
      return await attempt.run("git", args, cwd);
    } catch (error) {
      if (permission.test(error.message))
        throw new LandingStop(
          "owner",
          "Git credential was refused. Ask the owner how to proceed.",
        );
      throw error;
    }
  };
  const gitValue = async (...args) => (await git(args)).trim();

  // The delivery loop counts updates, so this only proves the replacement.
  const assess = async (base, head, next, replacement) =>
    JSON.parse(
      await attempt.run(
        process.execPath,
        [branchUpdate, base, head, next, "1", replacement],
        root,
      ),
    );

  const inspect = async (base, head, cwd = root) => {
    // Include all parents, including changes reverted later in the range.
    const history = await git(
      [
        "log",
        "--no-ext-diff",
        "--no-textconv",
        "--full-index",
        "--binary",
        "--format=%B",
        "--stat",
        "--patch",
        "-m",
        `${base}..${head}`,
      ],
      cwd,
    );
    const diff = await git(
      [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--full-index",
        "--binary",
        "--no-renames",
        `${base}...${head}`,
      ],
      cwd,
    );
    return { history, diff };
  };

  return {
    value: gitValue,
    async refresh() {
      await git(["fetch", "--prune", "origin"]);
      await git(["remote", "set-head", "origin", "--auto"]);
      const ref = await gitValue("symbolic-ref", "refs/remotes/origin/HEAD");
      return {
        branch: ref.replace(/^refs\/remotes\/origin\//, ""),
        base: await gitValue("rev-parse", "--verify", "origin/HEAD^{commit}"),
      };
    },
    async verifyRemoteHead(branch, head, destination = undefined) {
      const ref = `refs/heads/${branch}`;
      await git(["check-ref-format", ref]);
      const live = await gitValue(
        "ls-remote",
        destination ? "--symref" : "--refs",
        "origin",
        ...(destination ? ["HEAD", ref] : [ref]),
      );
      const refs = live.split("\n").map((line) => line.split("\t"));
      const commit = (name) =>
        refs.find(([oid, ref]) => ref === name && sha.test(oid))?.[0];
      const observed = commit(ref);
      if (observed !== head)
        throw new LandingStop(
          "review-needed",
          `The remote PR head changed on origin ${ref}${destination ? ` → ${destination.branch}@${destination.base}` : ""}. Expected ${head}; observed ${observed ?? "unavailable"}.`,
        );
      if (destination) {
        const symbolic = refs.find(
          ([value, name]) => name === "HEAD" && value.startsWith("ref: "),
        )?.[0];
        const target = /^ref: refs\/heads\/(.+)$/.exec(symbolic ?? "")?.[1];
        // A later destination tip is an advance for the update loop.
        if (target !== destination.branch)
          throw new LandingStop(
            "owner",
            `The remote PR destination changed for origin ${ref}@${head} → ${destination.branch}@${destination.base}. Observed origin HEAD → ${target ?? "unavailable"}.`,
          );
      }
    },
    async requireCommit(head) {
      try {
        await git(["cat-file", "-e", `${head}^{commit}`]);
      } catch (error) {
        if (attempt.signal.aborted) throw error;
        throw new LandingStop(
          "owner",
          "The reviewed commit is missing from this clone. Fetch the PR branch before invoking land.",
        );
      }
    },
    async verifyUpdate(proof, destination) {
      const [base, previous, next] = proof.split(":");
      if (next !== destination.base || !sha.test(destination.head))
        throw new LandingStop(
          "review-needed",
          "The unchanged update proof is no longer bound to the live head and destination.",
        );
      const result = await assess(base, previous, next, destination.head);
      if (!result.nonOverlapping || !result.patchUnchanged)
        throw new LandingStop(
          "review-needed",
          "The replacement cannot carry the completed review.",
        );
      return previous;
    },
    async update({
      original,
      integrated,
      destination,
      branch,
      validate,
      beforePush,
    }) {
      const { base } = destination;
      const old = await inspect(integrated.base, integrated.head);
      if (
        await gitValue(
          "rev-list",
          "--merges",
          `${integrated.base}..${integrated.head}`,
        )
      )
        throw new LandingStop(
          "owner",
          "PR history contains merges. Determine which commits belong to the PR and reconstruct them before continuing.",
        );

      const directory = mkdtempSync(join(tmpdir(), "babysit-land-"));
      const worktree = join(directory, "tree");
      try {
        await git([
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--detach",
          worktree,
          integrated.head,
        ]);
        try {
          await git(
            [
              "-c",
              "core.hooksPath=/dev/null",
              "-c",
              "rebase.updateRefs=false",
              "-c",
              "rerere.enabled=false",
              "rebase",
              "--no-autostash",
              "--reapply-cherry-picks",
              "--empty=ask",
              "--onto",
              base,
              integrated.base,
            ],
            worktree,
          );
        } catch (error) {
          if (attempt.signal.aborted) throw error;
          const conflicts = (
            await git(["diff", "--name-only", "--diff-filter=U"], worktree)
          ).trim();
          throw new LandingStop(
            conflicts ? "review-needed" : "owner",
            conflicts
              ? `Rebase conflicts in ${conflicts}. Resolve them with the branch-update procedure.`
              : `Rebase requires attention: ${error.message}`,
          );
        }
        const head = (await git(["rev-parse", "HEAD"], worktree)).trim();
        const latestProof = await assess(
          integrated.base,
          integrated.head,
          base,
          head,
        );
        const cumulativeProof = await assess(
          original.base,
          original.head,
          base,
          head,
        );
        if (
          !latestProof.nonOverlapping ||
          !latestProof.patchUnchanged ||
          !cumulativeProof.nonOverlapping ||
          !cumulativeProof.patchUnchanged
        )
          throw new LandingStop(
            "review-needed",
            "The replacement overlaps the base advance or changed the patch. Update the branch with the branch-update procedure and review it again.",
          );

        attempt.completed("replacement proof");
        try {
          await attempt.run("sh", ["-c", validate], worktree);
        } catch (error) {
          if (attempt.signal.aborted) throw error;
          throw new LandingStop(
            "failed",
            `Local validation failed on ${head.slice(0, 12)}. Fix the validation failure before publishing.`,
          );
        }
        const validatedHead = (
          await git(["rev-parse", "HEAD"], worktree)
        ).trim();
        const trackedChanges = await git(
          ["status", "--porcelain", "--untracked-files=no"],
          worktree,
        );
        if (validatedHead !== head || trackedChanges)
          throw new LandingStop(
            "failed",
            "Local validation changed the replacement commit or its tracked files.",
          );
        attempt.completed("local validation");

        const refreshed = await this.refresh();
        if (refreshed.base !== base || refreshed.branch !== destination.branch)
          throw new LandingStop(
            "owner",
            "The destination changed after validation. Re-establish the replacement on the live base.",
          );
        const outgoing = await inspect(base, head, worktree);
        if (
          !outgoing.diff ||
          outgoing.diff !== old.diff ||
          outgoing.history !== old.history
        )
          throw new LandingStop(
            "review-needed",
            "Outgoing commit history or the full patch changed. Review it before publishing.",
          );
        await beforePush();
        await this.verifyRemoteHead(branch, integrated.head);
        const ref = `refs/heads/${branch}`;
        await attempt.write("leased branch push", async () => {
          try {
            await git(
              [
                "push",
                "--no-follow-tags",
                "--recurse-submodules=no",
                `--force-with-lease=${ref}:${integrated.head}`,
                "origin",
                `${head}:${ref}`,
              ],
              worktree,
            );
          } catch (error) {
            if (/\[rejected\].*\(stale info\)/i.test(error.message))
              throw new LandingStop(
                "review-needed",
                "The remote PR head moved before the leased push. Review its live head.",
              );
            throw error;
          }
        });
        attempt.completed("leased branch push");
        return { base, head };
      } finally {
        try {
          const registered = await attempt.cleanup(
            "git",
            ["worktree", "list", "--porcelain", "-z"],
            root,
          );
          if (registered.split("\0").includes(`worktree ${worktree}`))
            await attempt.cleanup(
              "git",
              ["worktree", "remove", "--force", worktree],
              root,
            );
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }
    },
  };
}
