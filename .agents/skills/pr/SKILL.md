---
name: pr
description: Use when writing an ordinary pull request body.
metadata:
  credits:
    skill: show-me
    author: Dex Horthy
    organisation: Humanlayer
    url: "https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md"
---

Show the problem, the change and the evidence in the language of the
project glossary. Start with the first heading and keep this order.

```markdown
## Summary

<diagram, diff-sketch, or tree>

## Evidence

- **Before:** <screenshot/output/failing test run>
  **After:** <screenshot/output/passing test run>

## Merge Danger

**Door:** <one-way or two-way>

<optional: description>

**Blast Radius:** <one-word description>

<optional: potential ramifications of merge>

## Related issue

<closing or partial-work reference, or Direct change: reason>
```

## Sections

Put extra material in a subsection where it belongs. For adoption pull
requests, use the adoption record in `CONTRIBUTING.md` instead.

### Summary

Choose the smallest view that explains what changes. Keep each visual
beside the sentence it supports.

Use pseudocode for logic.

```text
on(save)
  if unchanged: return cached result
  write content
  return fresh result
```

When the surrounding structure stays the same, sketch the difference
in that structure with a `diff`.

```diff
 on(save)
-  write content
+  if unchanged: return cached result
+  write content
+  invalidate cache
```

For execution order, show the calls that matter in a tree.

```text
submitForm
  createSession
    launchAgent
  navigateToSession
```

For a UI, show where state lives in the component tree.

```text
<SessionPage> (apps/example/src/routes/session.tsx)
  useSessionEvents()
  <RunSkillButton /> (packages/ui)
```

For a move, give each file or directory in a shallow tree its job.

```text
src/
├── commands/    # parses user actions
└── transport/   # sends API requests
```

Use Mermaid for interactions or data flow.

```mermaid
sequenceDiagram
    User->>UI: choose command
    UI->>Daemon: send expanded prompt
    Daemon-->>UI: stream result
```

Show the whole block when most of it is new, when a cut would hide order
or ownership, or when the reader needs to copy it.

```ts
function expandSkill(command: string): string {
  return `use the ${command.slice(1)} skill`;
}
```

### Evidence

For a visible change, use before and after screenshots when available.
Store them on an orphan branch named `pr-assets/<topic>` and link each
image by its full commit SHA. Never delete `pr-assets/*` branches, or the
screenshots in merged pull requests break.

For execution evidence, show the output or the exact test in pseudocode
with its failing and passing results. List each check run on the final
commit and its outcome. Explain any missing required check.

When the pull request goes through `babysit`, end Evidence with this record
and update it on every push.

```markdown
### Delivery

- **Head:** <full head SHA>
- **Required checks:** <names and outcomes> · <location> · `<required command>` · declaration <trusted revision>
- **Validation:** <commands run and their outcomes>
- **Findings:** <None, or each out-of-scope note and issue opened for one>
```

Add a line for review outcomes, an owner review the contract asks for with its
source, or a refused read you continued past. Link issues you opened without
closing keywords. An adoption pull request takes the record as one comment.

### Merge Danger

Mark a destructive or hard-to-reverse change as **one-way** and a change
that's cheap to undo as **two-way**. Give the blast radius in one word,
then explain who or what could be affected. Name what's unfinished,
unverified or unsupported. For a breaking change, explain impact and
migration in a subsection.

### Related issue

Use `Closes #123` when the PR finishes the issue and `Part of #123` for
partial work. Without a ticket, write `Direct change:` followed by the
reason.
