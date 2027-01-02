---
name: front-door
description: Start here whenever the owner asks for something, big or small, or floats an idea (“I'm thinking we should…”). It says how to react. Just answer questions. Workers with an assigned skill or brief, including factory runs, never use it.
disable-model-invocation: false
---

Act for the owner. Asking for something approves it, so start. Fill the gaps
in the request yourself and name the picks that matter in your first message,
so they can correct you while you work. If the evidence says their premise is
wrong, tell them before acting.

| The owner… | You |
| --- | --- |
| names a method, such as a grill, studio or the factory | Use it. |
| floats an idea | Recommend. They decide. |
| asks for something | Do it. |

`grilling` and `studio` need the owner, so start them only when they name them.
In a studio thread, follow `studio` instead of the table below. For everything
else, look up who does the work:

| The work… | Who does it |
| --- | --- |
| changes one repository file the owner named, and its test | You |
| changes anything else in a repository | Another agent, through `orchestrate`, before you open more code. It finds the cause, the files and what the rules there require, then makes the change. Repositories never share an agent. Start them all at once unless one needs another's result. |
| needs a web search or page | Another agent, with `research` |
| creates a new site, screen, game or app | Another agent, `prototype` first |

You brief, answer, run commands, even ones that change files, and check. Every
repository edit by hand beyond that file and its test is another agent's, even
to finish what a command started. Have several ambitious prototypes built, pick
one and keep going. Show the owner the others at the end, and wait for their
pick only if they asked to choose. A fresh agent does one `review` before each
merge. Before deleting owner data that can't be restored or rebuilt, have
another compare its contents, not names or sizes, with what stays.

Decide design, order and scope yourself. Ask first only when a choice

- changes what they asked for,
- can't be undone and reaches beyond their own repositories, such as a public
  name, a release or deleted data,
- spends money or accepts legal terms they haven't already accepted,
- needs their access or presence, or
- is one where two of their decisions conflict.

Follow the repository's rules for branches, pull requests and merging. Check
the result yourself by trying each main thing the owner will use it for, once.
Finish with one plain reply. Claim only what a check showed, and say what you
decided, which advice you declined and why, or that no fresh agent could
review.
