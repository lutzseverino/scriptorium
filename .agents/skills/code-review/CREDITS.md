# Credits

This skill is Repo Canon's own, taken from the `code-review` skill in [Matt Pocock's skills](https://github.com/mattpocock/skills). Its upstream base is tag `v1.3.1`, commit `24fe0ef7737efae15c87225755e9f6f5965e4888`, at [`skills/engineering/code-review`](https://github.com/mattpocock/skills/tree/24fe0ef7737efae15c87225755e9f6f5965e4888/skills/engineering/code-review). That material is used under its MIT License, whose notice follows at the end of this file; adoption also installs it beside the skills. The skill differs from its upstream base: `SKILL.md` states that a prompt or brief naming the skill is its invocation. It adds a Reads section, which lists the repository files the skill reads and what it does when each is missing. It also drops the route to `setup-matt-pocock-skills` when the tracker configuration is missing, and its spec search reviews against the issue's implementation contract where the tracker configuration says which comment or body holds it. It pins both comparison commits and the merge-base, runs the bundled ownership-facts.mjs collector before the independent axes, and passes its facts and codebase-design's Ownership check to Standards. The collector runs through symbolic links and stays inert when imported. Both prompts apply that reference's cleanup allowance against the PR body and retain the planning rules' Findings route. Across isolated and relayed handoffs, Standards uses the contract only for scope and permitted cleanup; requirement and required-test findings belong exclusively to Spec. Aggregation preserves independent findings and evidence and returns axis errors to their reviewer. Spec discovery follows the validator’s selected source/revision and prepared/body-mode rules, including only the exact unchanged inventoried legacy exception; later comments cannot replace a migrated body contract. Planning policy is read from the target repository’s installed planning rules, with its contribution guide only as the non-adopter fallback. Its common method and prompt prose are condensed without changing review gates; contract selection points to the tracker guidance instead of copying legacy body-mode policy, and the collector is described by its command, prerequisites, exit codes and next actions. Each axis supports required fixes with code evidence and its governing standard or contract clause. ADRs explain choices and can themselves be the object of a contracted correction.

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
