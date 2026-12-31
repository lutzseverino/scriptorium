---
name: prototype
description: Build several ambitious alternatives when a request creates a new site, screen, game or app, or the owner asks for prototypes. For the agent a brief assigns them to, or when no other agent can take them.
---

Build several ambitious, clearly different answers to one design question.
Give whoever chooses working versions they can compare for themselves.

## Choose what to compare

Infer the question from the request and nearby code. Start building
without waiting for answers or a grill. When the request could fit
either path, choose the one the surrounding code suggests and state
the assumption at the top of the prototype.

- For business logic, data shape or state transitions, build a
  [logic demo](LOGIC.md) with models the owner can try in one HTML file.
- For look and interaction, build [UI variants](UI.md) on one route
  with a floating switcher.

Hold the goal and constraints steady. Pick directions that approach the
task in different ways. For each, name the difference the owner can
see or try. If two would teach the same lesson, replace one.

## Build for comparison

Place the code near the module or page it explores and mark it clearly
as a prototype. Keep state in memory and stub writes. If the question is
about persistence, use a scratch database or local file clearly named
“PROTOTYPE, wipe me”.

Spend the effort on the experience the owner will judge. Skip tests,
generalisation and error handling beyond what keeps the demo runnable.
Show the relevant state whenever an action or switch changes it.

Give the owner the file or the start command and links. Point out where
the directions differ and what to try to see the trade-off.

## Keep the answer

Once the question is settled, record the question, verdict and reason
on the implementation issue or in a commit. Commit the full prototype
to a throwaway branch and link it from the issue when there is one.

Bring the validated decision into the real code. The pure logic can move
into the module. Rebuild a winning UI to production standards. Keep the
demo, switcher, discarded directions and throwaway route off the main
branch.
