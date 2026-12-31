---
name: repository-standards
description: Find the rules for a file before changing it, check the documentation's links and indexes, or see and update what Repo Canon installed here.
disable-model-invocation: false
---

Before you change one of these files, read its rules:

| File                                                                                            | Rules                                                                                                                     |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| The root `README.md`                                                                            | [repository README](repository-readme.md)                                                                                 |
| The README of an app, service, library or tool                                                  | [project READMEs](project-readmes.md)                                                                                     |
| Anything in `docs/`, or a glossary                                                              | [documentation](documentation.md)                                                                                         |
| `docs/agents/project.md`                                                                        | [project agent guidance](project-agent-guidance.md)                                                                       |
| `.github/required-checks.json`                                                                  | Every check a pull request must pass: `{"version":1,"checks":["PR metadata"]}`. `babysit` needs it on the default branch. |
| `LICENSE`                                                                                       | [license](repository-license.md)                                                                                          |
| `.scriptorium/Dockerfile`                                                                       | [factory image](factory-sandbox-image.md)                                                                                 |
| The manifest or tools of a new CLI or library, or of one that already uses this stack           | [TypeScript on Node.js](typescript-node-stack.md)                                                                         |
| The manifest or tools of a new site or web app, or of one that already uses one of these stacks | [TypeScript on the web](typescript-web-stacks.md)                                                                         |

After changing documentation, run `node operations/repo-canon.mjs check`.

## What is installed

`.repo-standards.json` lists every file that came from Repo Canon and its
version. To change one for every repository, change it in Repo Canon. A change
made here stays through updates.

```sh
curl -fsSL https://repo-standards.com/repo-standards.mjs | node - status
```

That shows the version, what was changed here and the newest release. Run it
with `update` instead of `status` only when the owner asks for an update, from
a clean working tree. Resolve what it lists under "Look at", follow any notes it
prints and commit the result as its own change.
