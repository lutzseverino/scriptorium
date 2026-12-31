# Skill mechanics

Give a method its own skill when someone needs to start it independently.

## Sharing

- Give a shared method its own skill. Write “the `<name>` skill”, “use
  `<name>`” or “call `<name>`”. No slash commands or links to another
  skill's `SKILL.md`.
- Put how to do a job in the skill for that job. Give a shared part to one
  skill and call it from the others. Rule files say only what a file must
  look like. Have the command print the
  shared next step.
- Share a file only as an exception. Keep it with the skill that owns it
  and link it relatively. Every profile installing a skill must install
  the skills it calls and the owners of files it links.
- Use **owner** for the person, **orchestrator** for the role and **review**
  for advice on work.

Name files where you use them. If a missing file changes the next step in
a way that isn't obvious, say how there.

## Invocation

Put `name` and `description` in the frontmatter. Describe the request or
assignment that should start the skill. For a method the owner can request,
say so. For a router, say how to choose and call each method.

For `triage`, `to-spec` and `to-tickets`, say that a request, assignment
or call from another skill starts the work. These methods act on the
tracker. A nearby discussion of issues is easy to mistake for a request.

Keep discovery enabled for skills reached through a request, brief or
another skill. Omit `disable-model-invocation` or set it to `false`. In
`agents/openai.yaml`, set `policy.allow_implicit_invocation` to `true`.
For a command-only skill, reverse those settings. A harness can hide
that skill from the agent, so even a brief that names it may fail to
load it.

Try the command, an ordinary request that should reach the skill and a
nearby request that should leave it idle.
