---
name: release
description: Use when the owner asks to release or publish a version, to prepare a release or to set up how a repository releases.
---

Take a project from merged changes to a published version. One pull request
sets the version and its notes, the owner says yes once, and pushing the tag
does the rest. No planning issue is needed.

## What every release looks like

- **Version:** `1.2.3` counts breaking changes, features and fixes. Below 1.0
  a breaking change raises the middle number. Go to 1.0 when people outside
  the project rely on it. Use no release candidates or other suffixes. A 0.x
  release is an ordinary GitHub release, never a pre-release.
- **Manifest:** the version lives in the project's own, such as `package.json`.
- **Tag:** annotated, `v1.2.3`. Only a repository that releases several parts
  separately puts the part's name in front, such as `manager-v1.2.3`.
- **Notes:** `CHANGELOG.md` has one `## 1.2.3` section per release, newest
  first, without a date. Only the release pull request writes it, so parallel
  changes don't collide.
- **Published means final:** never move, reuse or delete a published version
  or tag. Leave the ones from before this procedure as they are.

What only the owner deploys, such as a site, has no versions. Say so and stop.

## Prepare

Do all of this without asking.

1. Read what the repository says about its own releases, in
   `docs/development/release.md` or the page its docs name. If it releases
   something but has no release workflow, [set one up](#set-up-the-workflow)
   first.
2. Fetch, then list what merged into the default branch since the last release
   tag. Pick the version from that. See that the default branch passes its
   checks, and fix it first if it doesn't.
3. Open one pull request that sets the version and adds the section to
   `CHANGELOG.md`. Write for the people who use the project. Say what changes
   for them, with breaking changes first and what to do about each. Leave out
   what they won't notice.

## Publish

1. Ask “Shall I publish X 1.2.3?” and show the notes. Yes is the approval for
   the whole release. Don't ask again.
2. Just before merging, fetch again. Add anything that landed meanwhile to the
   notes, and raise the version if it calls for that. Merge by the repository's
   rules once the checks pass.
3. Tag the merge commit and push the tag:

   ```sh
   git tag --annotate v1.2.3 <merge-commit> --message "X 1.2.3"
   git push origin v1.2.3
   ```

4. Follow the workflow run to its end.
5. Check the result the way a user gets it: install, download or run the
   published version, and open the GitHub release. Tell the owner it's out,
   with the link.

## When the run fails

Read the failed job's log. If the cause can pass, such as an outage or a
missing permission, clear it and use GitHub's “re-run failed jobs”
(`gh run rerun <run-id> --failed`). If a rerun can't work because the tagged
files are wrong, leave the tag. Fix the default branch and release the next
version. Never finish a release by hand.

## Set up the workflow

Make this its own pull request, merged before the first release that uses it.
`.github/workflows/release.yml` runs when a release tag is pushed and, in order:

1. checks that the tag matches the manifest and that `CHANGELOG.md` has a
   non-empty section for it,
2. runs the tests,
3. publishes what the project ships,
4. creates the GitHub release, titled “X 1.2.3”, with exactly that section as
   its notes.

Nothing is started by hand and no job waits for an approval. Every publishing
step first looks for what an earlier attempt already published, so re-running
failed jobs is safe. Pass tag names and inputs through environment variables,
give each job the least permissions it needs, and pin actions to commits. Test
any logic longer than a few shell lines.

Put the last released version in the manifest. If older notes live elsewhere,
start `CHANGELOG.md` with a line linking them. Keep in
`docs/development/release.md` only what is particular to the repository: where
the version lives, what the tag publishes, how to check the result and any
recovery that is really different. Delete the text, scripts, tests and settings
instructions this replaces.
