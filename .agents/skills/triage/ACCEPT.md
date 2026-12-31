# Accept mode

Review the exact contract independently. If this session wrote or published
it, refuse without posting and return the link for another session.

1. Check [publication mode](SKILL.md#publication-mode) and wait for the
   validator's notice matching the selected revision. If none arrives, report
   the missing notice to the owner and stop.
2. [Review the contract](SKILL.md#review-a-contract) against the full issue,
   code and evidence. Check any reservation of owner review before merge,
   even if it first arises here. Require the designation in the contract
   and its dated source in the notes. Include either omission in the verdict.
3. Post one separate verdict comment for this revision, pass or fail,
   before correction or readiness. Lead with the verdict. Include
   `**Verdict:**` holds or does not hold, `**Revision:**` the exact `sha256:`,
   and `**Findings:**` one bullet per finding with evidence, including live
   check results. End with the triage footer from `comment`.
4. On failure, return settled corrections and their sources to the writer.
   Route questions under [Waiting and closing](SKILL.md#waiting-and-closing).
   Restart at step 1 after any revision change. Only grant a holding revision.

## Grant readiness

1. Recheck the notice and restart review if the revision changed. For
   owner-only work, apply `state:owner` through the tracker with a note
   naming what's needed and stop. Add a native blocker for each open
   prerequisite and stop if a link fails. Check that each open issue the
   specification supersedes has a fate. Add no gate the
   owner didn't ask for.
2. Where `.repo-standards/selection.yaml` says `profile: factory`, choose the
   [factory labels](#factory-labels), and give a contract that asks for owner
   review before merge `gate:owner-review`.
3. Only a person with `admin`, `maintain` or `triage` on the repository can
   grant, or an agent on their account. Otherwise stop. Give them the links,
   reviewed revision, proposed labels and blockers, and report that factory
   work hasn't started.
4. Keep a matching model label or remove conflicts. Run the bundled command
   in the foreground with Node.js 24 or 26, the current `gh` credential and
   a caller timeout. Supply the issue number, reviewed revision and
   applicable model and skip labels.

   ```sh
   node <skill-directory>/ready.mjs <issue> <sha256:reviewed-revision> [companion-label ...] [--repo owner/name]
   ```

   Exit 0 confirms the grantor and revision. On exit 1 follow the diagnostic.
   For a stale grant, remove the old `state:ready` and review the current
   notice before retrying. A live stop can hold a confirmed grant. Resolve
   it before clearing it.
   Repeat the command to check a grant, attach missing companions or renew
   parent readiness after the latest ticket link appears in the timeline.
   Never bypass the command by applying readiness manually.

5. Report accepted links, grants,
   labels, blockers and every inference for veto.

Editing the contract ends its grant for good, even if the text comes back.
Grant a parent only after its tickets are linked, and again after linking a
later one. Its tickets each need their own grant.

## Factory labels

Give every ticket that isn't a parent one model label, with the prefix that
`.scriptorium/config.json` names. Choose from the
host's model guidance, taking the model that fits, then the narrower one, then
the cheaper. If guidance doesn't settle it, use the host's default. Use an
unguided model only when the owner names it. Give the reason in one line.

Add `factory:skip` in the same step when the factory must leave the ticket to
an agent you launch. That covers work that edits `.github/workflows/`, needs
host access the owner grants, or that the owner asked a conversation to do.
