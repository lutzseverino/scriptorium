# parse5

This directory retains a bundled ESM `parseFragment` export from
[parse5 8.1.1](https://www.npmjs.com/package/parse5/v/8.1.1) and its
[entities 9.0.0](https://www.npmjs.com/package/entities/v/9.0.0) dependency.
Authored operations can inspect rendered HTML structure without an adopter-side
package installation.

`parse5.esm.js` was bundled from `export { parseFragment } from "parse5";`
with esbuild 0.25.10 (`--bundle --format=esm --platform=node --target=node24`)
and the published `parse5@8.1.1` (`sha1-d73eb52282024c921e9c5a19b870f53492e631b2`)
and `entities@9.0.0` (`sha1-c45df3cdbc5ce805474759f4ec4ea7907d9d5477`)
npm packages. Its SHA-256 checksum is
`2e641981612314afd6101eb7c3322ea02ffa802b4008ba87ec55100559568399`.
The source licenses are retained as `LICENSE.parse5` and `LICENSE.entities`.
Keep this directory as an explicit operation resource when wiring declarations.
