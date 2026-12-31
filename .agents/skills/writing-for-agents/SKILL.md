---
name: writing-for-agents
description: Use when writing or editing a skill, AGENTS.md, CLAUDE.md or a guide an agent follows.
---

Write the shortest instructions that change how the agent does the work.
For a skill, use [Skill mechanics](SKILL-MECHANICS.md) for sharing,
frontmatter and invocation.

## Put the work in order

1. Say when to use the document and what the reader will deliver.
2. Write the actions in the order they happen. Put each choice where the
   paths diverge. Say how the reader knows which path to take.
3. Give each step an outcome the reader can check. Replace “understand the
   bug” with “run one command that reproduces the reported failure”. If
   coverage matters, name the whole set to account for.
4. Put a definition, its limits and its exceptions together. Keep reference
   material out of the steps unless the reader needs it there.

If a reader rushes a step to reach the next, make the outcome more
precise first. If that fails, give the next step to a fresh session or
agent. A second file opened in the same conversation leaves both steps
in view.

## Point to what a branch needs

Keep what every path uses in the main file. Split off a reference when
some paths can skip it. At the point of use, name the condition, the file
and what to get from it.

> Before a release, read `docs/development/release.md` for the gates.

A skill description or a line in `AGENTS.md` costs attention on every turn.
Lead with the words the owner uses. Give each distinct case one trigger.
When the agent misses a reference, try a clearer trigger before moving the
contents into the main file.

## Cut a draft

- Give each instruction one home. Link to the rule or guide that owns a
  requirement. Where the repository installs a shared `AGENTS.md`, put
  project constraints in the file it names, such as `docs/agents/project.md`.
- Leave easy lookups in the project. Keep the trap a reader would miss
  after reading the configuration or running `--help`.
- For a bundled script, give the command, exits and next action. Ship its
  runtime. If it won't start, report the error and remedy and stop instead
  of imitating the script by hand.
- Reuse a familiar term for a repeated idea. “Red” tells the reader to
  observe a failing test. Define unfamiliar terms once.
- Say what to do. Keep a prohibition when it protects a hard limit and
  give the safe action beside it.

Read each line as a change to the agent's behaviour. Delete the whole line
if the agent would do the same thing anyway. When in doubt, try the task
with and without it and compare what the agent actually does.
