# Scriptorium releases

## Choose the version

`package.json` holds the version hosts install. A change to the host
configuration schema (even an optional field), a new repository configuration
major or a breaking change to the [sandbox image contract](../usage/sandbox-image.md)
requires a new Scriptorium major. Hosts need a deliberate upgrade to that
major. The [repository compatibility window](../usage/factory-configuration.md#compatibility-window)
lets repositories migrate separately.

After setting the version in the release pull request, run `pnpm release:sync`.
It updates the public schema, its documentation links and the configuration
examples. `pnpm validate` checks them against the manifest.

## Check a release

Pushing the annotated `vX.Y.Z` tag publishes a GitHub release. Hosts
automatically install the newest supported release within minutes.

Check that the release appears in the [release list](https://github.com/lutzseverino/scriptorium/releases)
and that the Release workflow's `verify` job passed. To repeat that check
from the tagged checkout with development dependencies installed, run
`pnpm release:check`. It fetches the published schema, tests it against the
configuration fixtures and follows both documentation links at the same tag.
