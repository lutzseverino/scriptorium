# Assignment format

`scriptorium submit` reads one JSON object on stdin. Choose `deliver` only when
the repository or Workbench allows Scriptorium to merge.
Otherwise set `branch` and follow the repository's pull request rules.

Commit messages and pull requests carry one short record: what changed and why,
what was checked, which review advice was declined and what could go wrong.

```json
{
  "version": 1,
  "key": "receipts-export-1",
  "operation": "implement_and_review",
  "title": "Export receipts",
  "brief": "Support exports receipts by hand for audits. Add exportReceipts(receipts, date) in src/receipts.js. Export receipts delivered that UTC date as CSV sorted by reference. With no matches return only the header reference,delivered_at. Test both cases. Add no command or storage.",
  "deliver": "main",
  "model": "claude-opus-5-6"
}
```

| Field | Use |
| --- | --- |
| `key` | Unique per repository. After a lost response, resend the same key and content. |
| `operation` | `run` investigates without writing. `outcome` combines results. `review` advises on commits. `implement` returns a tested change. `implement_and_review` adds one independent review. |
| `title` | Short name for status. |
| `deliver` | For `implement_and_review` only, name the target on `origin` instead of setting `branch`. After the check and review, the writer weighs findings once. On GitHub, Scriptorium then opens a pull request, waits for any required checks and merges exactly that commit. Other hosts get the commit without a pull request. A failed required check returns to the writer once, then stops the work. One that can't run for 15 minutes doesn't block, since the work passed locally. Don't watch the checks or add labels, readiness steps or comments. `completed` means it's on the branch. |
| `branch` | New local branch for either implementation. Choose this for parts that can't ship alone. Requires a clean checkout. |
| `base` | Committed revision, required for `review`. Implementations also accept assignments like `A2`. Defaults to `HEAD` with `branch`. With `deliver`, omit for the latest remote tip without needing a clean checkout. |
| `head` | Commit to review. |
| `model` | Optional worker model. Names starting with `claude` select Anthropic's coding agent. All others select OpenAI's. |
| `intent` | Other owner instructions for writer and reviewer. |
| `root` | Root assignment. Omit on the root itself. |
| `dependsOn` | Assignments that must finish first. |
| `references` | Sources for the worker. |
| `priority` | `high`, `normal` or `low`. Add `--urgent` when the owner wants it ahead of ordinary work. |
| `group` | Label for `scriptorium hold` and `scriptorium release`. |
| `check` | Required for implementations. Defaults to `npm test` when defined. Optional for `review`. |

Workers and checks run offline. Install dependencies in the `--local` checkout first.
For different packages, submit from your own copy to keep the shared checkout intact.
Checks can write only in their copy and `/tmp`.

Each review sees only its part. Have the last part check all parts together against the full acceptance list without another review.
