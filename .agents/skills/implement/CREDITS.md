# Credits

This skill is Repo Canon's own, taken from the `implement` skill in [Matt Pocock's skills](https://github.com/mattpocock/skills). Its upstream base is tag `v1.3.1`, commit `24fe0ef7737efae15c87225755e9f6f5965e4888`, at [`skills/engineering/implement`](https://github.com/mattpocock/skills/tree/24fe0ef7737efae15c87225755e9f6f5965e4888/skills/engineering/implement). That material is used under its MIT License, whose notice follows at the end of this file; adoption also installs it beside the skills. The skill differs from its upstream base: `SKILL.md` states that a prompt or brief naming the skill is its invocation. It adds a Reads section, which lists the repository files the skill reads and what it does when each is missing. `SKILL.md` drops `disable-model-invocation` and `agents/openai.yaml` enables `policy.allow_implicit_invocation`. It reads branch and validation requirements from the contribution guide. It replaces self-review and direct delivery with validated draft pull request creation using `pr`, then stops for a separate `review` agent. Given review findings, it pushes fixes to the same draft pull request and stops again. A factory without a configured review run retains delivery through `babysit` under its installed rules, including applicable internal reviews, merge conditions and worker handoffs. Both routes require the contribution guide's Worker handoff record; separate review applies the factory environment-step rule to the passing-checks condition. It keeps that record as the pull request body's Delivery subsection, updated on each push, and reports one lead line naming the pull request and its check state. At `self-reported`, its own check command result and the PR metadata entry point's status make the handoff, which never waits on or posts `Review rerun`. Installed rules select delivery; factory configuration supplies only the skip-label role. Without a contribution guide, it uses a dedicated branch and available checks before opening the draft. It applies codebase-design’s single Ownership check to its change, including that reference’s contract-disagreement route, with a missing-skill fallback in Reads. Planning policy is read from the target repository’s installed planning rules, with its contribution guide only as the non-adopter fallback. Delegation and session naming move from agent guidance into this skill's `DELEGATION.md` reference. Both implementation and delegation run the review skill's continuation gate before continuing an existing pull request, including resumed work, and stop when its shared attempt allowance is exhausted or unreadable. It routes ordinary issue records through the shared hand-summary posting method, keeping contract and exact-revision evidence separate under the installed comment policy. For skipped work, the PR creation step supplies the configured skip label and reads back the actual PR labels before recording a completed Delivery handoff; the target factory configuration read has an owner-stop fallback.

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
