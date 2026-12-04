# Credits

This skill is Repo Canon's own, taken from the `writing-for-agents` skill in [Matt Pocock's skills](https://github.com/mattpocock/skills). Its upstream base is tag `v1.3.1`, commit `24fe0ef7737efae15c87225755e9f6f5965e4888`, at [`skills/productivity/writing-for-agents`](https://github.com/mattpocock/skills/tree/24fe0ef7737efae15c87225755e9f6f5965e4888/skills/productivity/writing-for-agents). That material is used under its MIT License, whose notice follows at the end of this file; adoption also installs it beside the skills. The skill differs from its upstream base: `SKILL.md` states that a prompt or brief naming the skill is its invocation. It adds a Reads section, which lists the repository files the skill reads and what it does when each is missing. Its pruning reference describes bundled scripts only through commands, exit codes and agent next steps, ships their standalone runtime and replaces by-hand fallbacks with a startup-error stop. It keeps requirements in the rules or contribution guide that hold them, with skills stating the method, and puts repository-specific agent constraints in the file a repository names for them where it installs `AGENTS.md` as shared content. Its skill-mechanics reference says that a prompt or brief naming a user-invoked skill is its invocation, whether a human, another skill's step or a delegation brief writes it: another skill reaching a skill no longer justifies model-invocation or a split, shared reference can live in a skill the others name, and a router's naming invokes the skill it picks. Its POSTING.md supplies the shared ordinary hand-summary and separate-evidence publication method, with target comment policy and legacy-host fallbacks; callers reuse it through declared skill dependencies. The method establishes recipient delivery before choosing a summary, retains separate questions when edits cannot reach them, and gives embedded examples a pure-reader verification command with declared inputs and a link-only fallback.

## License notices

```text
MIT License

Copyright (c) 2026 Matt Pocock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
