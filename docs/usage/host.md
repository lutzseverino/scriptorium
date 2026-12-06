# Host installation and configuration

One factory process serves every repository its host configuration lists. It
reads each repository's issues and pull requests from its
[hosting platform](#hosting-platform), keeps a clone of it, launches agents in
sandboxes built from the repository's toolchain image, and records what it is
doing in a status file. Every repository shares one queue. Configured high
priority goes first, then normal, then low; an issue without a priority label
counts as normal. Within each priority, work that finishes an open PR the
factory owns goes first: a review of it, a merge relaunch, a hand-back or a
hand-back's retry, and a fresh attempt whose answered stop names an open PR.
Work that starts goes after: triage, a first implement attempt, a retry without
a PR, and a review of a PR the factory did not open. A resumed run keeps the
group of the run it relaunches. Within one priority and group, older issues go
first, then repository name and issue number break ties. Provider caps,
implement limits and usage thresholds apply across all of them, and neither
priority nor the group overrides a gate, hold or readiness requirement.

## Install and start

The owner must set up the `scriptorium-v*` tag ruleset before the first host
installation, as the [release procedure](../development/release.md) describes.
Install pnpm 11 (the package pins 11.28.8), then check out a Scriptorium release tag (`scriptorium-vX.Y.Z`) of
`lutzseverino/scriptorium`, then from the checkout's root install the runtime
dependencies and start the process with the host configuration's path:

```sh
pnpm install --prod --frozen-lockfile
node src/main.ts /etc/factory/host.json
```

This manual installation runs on the host and does not inherit the toolchain
image's store setting. Production-only installation still uses a pnpm content
store. Keep the platform default when suitable; if it selects a path inside
the checkout or one the installing user cannot write, choose an external
directory owned by that user:

```sh
export pnpm_config_store_dir="$HOME/.local/share/pnpm/store"
pnpm store path
pnpm install --prod --frozen-lockfile
```

If home is restricted, use another writable absolute path outside the checkout.
pnpm 11 also supports `--store-dir /absolute/writable/store` on the install and
`store path` commands, or `storeDir` in the user's global YAML configuration;
`npm_config_store_dir` and non-authentication `.npmrc` settings are not read.
No existing cache needs deleting or migrating. The homelab automated updater
already passes its own explicit staging store with `--store-dir`, outside the
extracted source, and needs no additional image-derived setting.

Releases up to `scriptorium-v1.0.5` were published from
`lutzseverino/repo-canon`, with the package in its `factory/` directory; a
checkout of one of those tags installs and starts from `factory/` instead. A
host that updates on its own lists the releases of `lutzseverino/scriptorium`
for newer versions, since later releases are published only there.

The process needs stable Node.js 24 or 26 (24 is the default), Git 2.31 or
later and Docker on its `PATH`, and runs until it is stopped;
[restarts](#restarts) describes stopping it. It builds sandbox images with its
own user's UID and GID, with the Docker daemon's own builder unless
`imageBuilder` opts into the [factory builder](#the-factory-builder), which
also needs Docker's Buildx plugin;
[sandbox image retention](#sandbox-image-retention) describes what the
factory removes. An unreadable, malformed or invalid host configuration stops
it at start with every problem named. The host keeps its own service setup:
the service definition and its `PATH`, the provider credential files, and the
host configuration itself.

## Host configuration

The host configuration is one JSON file. Every field is required except
`providers.claude-code.usageCredential`, `implement`, `imageBuilder`, `imageRetention`, `imageStorage`,
`credentialObservations`, `runner`, `actionRequestJournalConsumed` and the fields whose default the table below gives. Unknown fields are refused,
and nothing comes from environment variables.

```json
{
  "repositories": ["acme/widgets", "acme/gadgets"],
  "providers": {
    "claude-code": {
      "cap": 2,
      "credential": "/etc/factory/claude-token",
      "usageCredential": "/etc/factory/claude-usage.json"
    },
    "codex": { "cap": 1, "credential": "/etc/factory/codex-auth.json" }
  },
  "models": {
    "effort": "high",
    "default": "claude-sonnet-5-5",
    "retry": "claude-opus-5-5@xhigh",
    "alternatives": {
      "initial": [],
      "retry": ["codex/gpt-5.5@high"],
      "triage": ["codex/gpt-5.5"],
      "review": ["codex/gpt-5.5", "claude-opus-5-5"]
    },
    "metadata": {
      "claude-sonnet-5-5": {
        "guidance": "Routine implementation and triage",
        "narrowerThan": ["codex/gpt-5.5"]
      },
      "codex/gpt-5.5": {
        "guidance": "Complex implementation",
        "effort": "xhigh"
      }
    }
  },
  "timeLimitMinutes": 240,
  "usage": {
    "drainThreshold": 90,
    "pauseThreshold": 95,
    "afterDrain": "auto-resume"
  },
  "pollSeconds": 300,
  "platforms": {
    "github": {
      "tokenCommand": ["/usr/local/bin/factory-token"],
      "authorizedRoles": ["admin", "maintain"],
      "neverAuthorize": ["dependabot[bot]"]
    }
  },
  "unpushablePaths": [".github/workflows/"],
  "stateDirectory": "/var/lib/factory",
  "gitIdentity": { "name": "factory[bot]", "email": "factory@example.com" },
  "imageBuilder": "daemon",
  "imageRetention": { "obsoletePairs": 3, "cacheMinimumAgeHours": 24 }
}
```

| Field                                   | Value                                                                                                                                                                                                                                                |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repositories`                          | A non-empty list of distinct `<owner>/<name>` GitHub repositories the factory serves.                                                                                                                                                                |
| `providers.<name>`                      | One entry per provider the host runs, named `claude-code` or `codex`. Only these providers are in the registry.                                                                                                                                      |
| `implement.total`                       | Optional whole nonnegative safe integer limiting simultaneous implement sandboxes across all repositories and providers. Zero admits no implement; omitted means no host-total implement restriction.                                                |
| `implement.perRepository`               | Optional whole nonnegative safe integer limiting simultaneous implement sandboxes in each repository across providers. Zero admits no implement; omitted means no per-repository implement restriction.                                              |
| `providers.<name>.cap`                  | The whole number of sandboxes that provider may run at once across every repository.                                                                                                                                                                 |
| `providers.<name>.credential`           | The absolute path of the launch credential: the Claude Code setup-token file, or the Codex login (`auth.json`). Claude also uses it for usage reads when `usageCredential` is omitted.                                                               |
| `providers.claude-code.usageCredential` | Optional absolute path of a host-renewed Claude interactive-login copy, used only for usage reads. A configured but unusable copy never falls back to the launch token. See [Claude usage login](#claude-usage-login).                               |
| `models.default`                        | The model an issue's implement attempt runs on without a model label or a [model policy](#model-selection) preference, and a triage or review run's without `models.triage` or `models.review`.                                                      |
| `models.triage`                         | Optional default model for [triage runs](factory-configuration.md#run-kinds). Without it, triage takes `models.default`.                                                                                                                             |
| `models.review`                         | Optional default model for review runs. Without it, review takes `models.default`.                                                                                                                                                                   |
| `models.alternatives`                   | Optional [ordered alternatives](#stage-alternatives) for `initial`, `retry`, `triage` and `review`.                                                                                                                                                  |
| `models.allowed`                        | Optional non-empty list of unique model names, without efforts. Every entry must resolve through a configured provider. Default and retry must be listed; provider and model are compared, ignoring effort. Without it, no membership check applies. |
| `models.retry`                          | The model a failed first implement attempt retries on, unless the repository's model policy prefers another.                                                                                                                                         |
| `models.effort`                         | Required nonempty host-wide reasoning effort. Each provider validates it wherever it is effective. There is no implicit adapter default.                                                                                                             |
| `models.metadata`                       | Optional object keyed by model identity, with nonempty `guidance`, an `effort` override and/or a [`narrowerThan`](#stand-ins) list per entry. Metadata must stay within configured providers and `models.allowed`.                                   |
| `timeLimitMinutes`                      | How long a run may take before it is stopped, and its sandbox's idle limit.                                                                                                                                                                          |
| `usage.drainThreshold`                  | The provider usage percentage, from 0 to 100, at or above which that provider claims no new issue, or `null` for none. See [usage thresholds](#usage-thresholds).                                                                                    |
| `usage.pauseThreshold`                  | The provider usage percentage, from `usage.drainThreshold` to 100, at or above which that provider's running runs stop too, or `null` for none. Optional; the default is `null`.                                                                     |
| `usage.afterDrain`                      | What reopens a drained provider's claims: `auto-resume`, a reading below the drain threshold, or `owner-resume`, only the owner's [resume command](#owner-holds-and-resume). Optional; the default is `auto-resume`.                                 |
| `pollSeconds`                           | The wait between passes.                                                                                                                                                                                                                             |
| `platforms.<name>`                      | One entry per [hosting platform](#hosting-platform) the served repositories are on; `github` is the only one. A repository on a platform without an entry isn't served.                                                                              |
| `platforms.<name>.tokenCommand`         | The executable and leading arguments that print a token for a repository on that platform. See [token command](#token-command).                                                                                                                      |
| `platforms.<name>.authorizedRoles`      | The platform's authorized roles for pre-v5 [readiness](#readiness), triggers and parent links. On `github`: `admin`, `maintain`, `write`, `triage` or `read`.                                                                                        |
| `platforms.<name>.neverAuthorize`       | Accounts excluded from pre-v5 readiness, triggers, parent links and trusted findings. Optional where the platform marks bots, as GitHub does; required where it doesn't.                                                                             |
| `unpushablePaths`                       | Path prefixes inside a repository that the factory's GitHub App can't push, such as `.github/workflows/`. Unpushed commits under these paths fail without a retry, naming the paths; see [run outcomes](#run-outcomes).                              |
| `stateDirectory`                        | The absolute path of the directory the process owns.                                                                                                                                                                                                 |
| `gitIdentity`                           | The `name` and `email` that commits made from the clones carry.                                                                                                                                                                                      |
| `imageBuilder`                          | Where sandbox images build: `daemon`, the Docker daemon's own builder, or `factory`, the [factory builder](#the-factory-builder), whose old cache the factory then prunes. Optional; the default is `daemon`.                                        |
| `imageRetention.obsoletePairs`          | The whole number of obsolete sandbox image pairs kept across every repository, newest first; pairs in use stay beyond it. Optional; the default is 3. See [image retention](#sandbox-image-retention).                                               |
| `imageRetention.cacheMinimumAgeHours`   | The positive whole number of hours since its last use after which the factory builder's cache is pruned, when `imageBuilder` is `factory`. Optional; the default is 24.                                                                              |
| `imageRetention.cacheMaximumBytes`      | Optional positive whole-byte target for the factory builder's cache, independently of age. No default. Ignored in daemon mode.                                                                                                                       |
| `imageStorage`                          | Optional storage admission policy; omitted means no filesystem reserve. See [storage admission](#image-build-storage-admission).                                                                                                                     |
| `imageStorage.storePaths`               | Nonempty list of absolute existing directories identifying every local Docker content/snapshot store's filesystem.                                                                                                                                   |
| `imageStorage.cachePath`                | Absolute existing directory on the filesystem backing the factory builder's cache; required when storage admission and the factory builder are selected.                                                                                             |
| `imageStorage.reserveBytes`             | Positive whole-byte minimum available space required before starting each new build.                                                                                                                                                                 |
| `imageStorage.resumeBytes`              | Positive whole-byte recovery threshold, strictly greater than the reserve; required to release a storage hold.                                                                                                                                       |
| `credentialObservations`                | Optional absolute path of the non-secret credential observations document the host writes and the factory only reads. See [credential health](#credential-health).                                                                                   |
| `attachmentUploadCredential`            | Optional host-owned user token source for implement runs' GitHub attachment uploads: exactly one `command` argument array or absolute `file` path. See [attachment-upload credential](#attachment-upload-credential).                                |
| `runner.repositories`                   | Optional list of distinct served `repositories` this host is the named runner of, ignoring case. See [runner event delivery](#runner-event-delivery).                                                                                                |
| `runner.tokenCommand`                   | The executable and leading arguments that print the runner account's token for one of `runner.repositories`, appended as `<owner>/<name>`. Required with `runner`.                                                                                   |

A model is `<slug>` or `<provider>/<slug>`, optionally followed by
`@<effort>`, and must resolve to a configured provider; the
[providers](#providers) section describes the grammar.

The host operator maintains `models.allowed` in the host configuration, for
example `["claude-sonnet-5-5", "codex/gpt-5.5"]`. Names use the same provider
routing as `models.default`, without `@<effort>`; aliases resolving to the
same provider and model count as duplicates. Add every default, retry, triage,
review, label-selected and policy-selected model the host should run, and
restart the host after editing.
An unlisted `model:` label holds the issue with a comment instead of falling
back to another model. Pickup and retry launch nothing until the label is
fixed or the operator lists that model. Interrupted, paused and merge
relaunches also wait if their recorded model has been removed from the list.
Omitting the list preserves unrestricted model selection.

### Host migration to v4.0.0

Supply `models.effort` explicitly before promoting a v4.0.0 candidate. To
retain a host's previous `high` effort, set `"effort": "high"` in `models`;
there is no inferred old-host effort or host schema version compatibility
layer. Validate the matching candidate configuration with the candidate's
read-only status command before promotion:

```sh
node src/main.ts status /path/to/candidate-host.json --json
```

This host migration is separate from the repository configuration v2/v3
[compatibility contract](factory-configuration.md). Existing recorded runs
keep their model and effort when resumed; capability restrictions still apply.

Host configurations from before `platforms` set
`"readiness": { "authorizedRoles": [...] }` and
`"github": { "tokenCommand": [...] }` instead. The factory still reads them, as
`platforms.github` without `neverAuthorize`, and refuses either alongside
`platforms`.

The factory owns its host configuration's settings, including each platform's
accepted roles and accounts that never authorize. A standards profile that
provides factory settings, such as Repo Canon's factory profile, supplies
defaults for them, but the factory reads only this file.

### Host migration to v5.0.0

V5 adds the optional host fields `models.alternatives` and
`actionRequestJournalConsumed`. Under the release policy, a host schema change
requires a major version even when the new fields are optional. A host pinned
to v4 must deliberately promote v5; planning or merging its release candidate
does not authorize publication or a live host edit.

1. Review the [model selection migration](#migrating-from-the-original-191-selection)
   before promotion. Initial implementation and hand-backs now honor strict
   model pins. A healthy named repository preference is retained except for
   authorized requested review diversity. Existing `narrowerThan` fit pairs
   retain eligible available-host-default pace behavior, but no longer
   authorize an outage switch.
2. Prepare a host configuration for the v5 checkout. Omit
   `models.alternatives` to add no fallback choices, or opt in per stage with
   the [stage alternatives](#stage-alternatives) syntax. Keep identities within
   configured providers and `models.allowed`, and check each candidate's own
   effective effort. An inherited primary uses its stage's chain. On a
   single-provider host, keep every default, preference and alternative on
   that provider; requested diversity remains best effort.
3. Review each repository's existing [model policy](#repository-model-policy).
   `wait` declines the outage/diversity chain; `host-default` authorizes the
   stage default and its ordered alternatives. An absent policy uses opted-in
   host choices for unpinned stages. Factory configuration versions 2 and 3
   remain supported; version 2 ignores the model policy. No configuration
   version bump or synchronized repository adoption is required. After the
   release is published, schema metadata can move to its
   [tag-pinned schema](https://raw.githubusercontent.com/lutzseverino/scriptorium/scriptorium-v5.0.0/schemas/factory-configuration.schema.json).
4. Before promotion, check each retained run clone against its expected
   factory branch and confirm that `HEAD` resolves to a commit. V5 holds
   relaunches for a different branch, detached HEAD or unresolved HEAD.
   Preserve staged, unstaged and untracked work before repairing a checkout.
   Review issues and PRs carrying the configured
   [skip label](factory-configuration.md#label-roles), including closed, unmerged
   PRs on branches that may be reused. A skipped issue can release a paused
   or interrupted claim. A skipped PR on the factory branch or the retained
   checkout branch can hold triage, writer and review launches. A skipped PR
   can also hold a writer or reviewer that targets it. An already running
   writer continues.
5. Check consumers of the [GitHub quota diagnostics](#github-quota-accounting).
   The existing quota-hold line now appends `resource`, `reset` and
   `requestId`. Transport failure diagnostics report a reason and the HTTP
   status when available. Update consumers that rely on the old line endings
   or raw diagnostic text before promotion.
6. From the v5 checkout, run
   `node src/main.ts status /path/to/candidate-host.json --json` to validate
   the candidate configuration and inspect gates before the separately
   authorized host promotion. [Model advice](#model-advice) contains decisions
   from the last admission pass; provider-only observations are partial and
   never permit a hand launch to substitute a pinned model.
7. Preserve a pre-promotion copy of the state directory and v4 configuration
   for recovery. Rollback using state written by a live v5 host remains
   unverified. Promote the authorized release and configuration together
   under the host's normal stop/restart procedure. Interrupted, paused and
   merge relaunches retain their recorded model and effort, and historical
   outage stand-ins remain readable. Confirm new run decisions explain
   primary authority, actual choice or wait, declined candidates and
   requested diversity. Provider capacity, usage and owner holds still apply;
   a provider switch cannot clear shared capacity, repository or quota holds.

The sandbox image contract and agent layer are unchanged from v4.6.1; the
canonical `.scriptorium/` inputs remain required. Hosts upgrading from older
releases must also satisfy the [v4 prerequisites](#host-migration-to-v400).
Keep `actionRequestJournalConsumed` omitted or false until the
[consolidated-comment rollout](#consolidated-comments-and-rollout) has its
staffed journal consumer and live acceptance. Installing v5 alone activates
neither that route nor [body publication or v5 grant rollout](body-contracts.md#v5-grant-verdict-rollout).
Installed guidance adoption, release publication and controlled live acceptance
retain their separate delivery and authorization gates.

### Usage thresholds

Each threshold applies to one provider at a time, across every repository,
and the other providers carry on. A provider's usage is the fullest window's
percentage its last good reading found; [usage reads](#usage-reads) describes
when that reading counts.

- **Drain threshold.** At or above `usage.drainThreshold`, the provider claims
  no new issue. A failed run's retry is a new claim and waits too. Running
  runs carry on, and so does an [interrupted run's](#restarts) relaunch, which
  is running work. With `auto-resume`, claims start again on the first reading
  below the threshold, even while runs from before the drain are still
  running. With `owner-resume`, the drain also sets an
  [owner hold](#owner-holds-and-resume).
- **Pause threshold.** At or above `usage.pauseThreshold`, the factory also
  stops each of the provider's running runs by killing its sandbox, and holds
  interrupted relaunches. The worktree and the `factory/issue-<n>` branch
  survive, and each stopped run becomes a [paused run](#paused-runs), which
  relaunches as the same attempt. The run time limit still stops a run that
  exceeded it first. Nothing overrides the pause threshold.
- **Usage hold.** A reading at or above either threshold starts a usage hold
  on its provider, which keeps that reading in force once the provider's usage
  is unknown: the reading expired, the provider refused or failed the read, or
  the process restarted. The hold ends on a usable reading below every
  threshold, at the reset the provider reported for its fullest window, or 24
  hours after the hold began, whichever comes first. That deadline is fixed
  when the hold begins and never moves on a later pass or restart, and a usage
  read's backoff is never that deadline. Without a usage hold, unknown usage
  holds no claim, as before.

A pause threshold below the drain threshold is refused; equal thresholds
drain and pause together. Either threshold may be `null`. With both `null`,
usage holds nothing, and a paused run waits only for its deadline.

For this factory release only, a configuration that still sets the legacy
`usageThreshold` is read as `usage.drainThreshold` with no pause threshold,
and the process log warns at start to replace it, for example
`"usageThreshold": 90` with `"usage": { "drainThreshold": 90 }`. Setting
`usageThreshold` together with `usage` is refused rather than choosing either.

### Owner holds and resume

With `"afterDrain": "owner-resume"`, a provider that drains gets an owner
hold: the first pass whose usage, read or kept by a usage hold, holds the
provider's new claims sets it. That is the drain threshold, or the pause
threshold when the host sets no drain threshold. The owner hold keeps that
provider from claiming any new issue, retries included, in every repository,
through low readings, unknown usage and restarts, until the owner resumes the
provider. A low reading, the provider's reset or the usage hold's deadline
ends only the usage hold, never the owner hold. Other providers keep claiming.

The owner hold holds no running work: running runs carry on, interrupted runs
relaunch, and the pause threshold still stops runs. A
[paused run](#paused-runs) relaunches by itself under its own rule, on a
reading below every configured threshold, whatever the owner hold or a reserve
raise says.

The owner resumes a provider with the `resume` command, run as the factory's
user from the release checkout, with the same host configuration:

```sh
node src/main.ts resume <host configuration> <provider> [--drain-threshold N]
```

The command checks the request against the host configuration and writes it
to `requests/` in the state directory; it never runs, stops or edits the
running factory. It prints the request's name, then exits with status 0 once
queued, 1 for a refused request or configuration, and 2 for a malformed
command. The running factory applies each queued request on its next pass,
within `pollSeconds` of its current one, in the order they were queued, before
it decides that pass. It logs `resume request <name> applied`, with what it
lifted or raised, or `resume request <name> was discarded` with the reason,
such as a provider the host configuration no longer lists, and removes the
request. A request is applied once, even across a restart, and one queued
while the factory is stopped applies on its first pass.

- **Plain release.** `resume <host configuration> claude-code` lifts the owner
  hold and nothing else. Claims then follow the drain threshold as with
  `auto-resume`: at or above it they still wait, and on a reading below it they
  reopen. The provider gets a new owner hold only once its usage has stopped
  holding its claims, on a reading below the threshold or at the end of its
  usage hold, and it then drains again.
- **Reserve use.** `--drain-threshold N` also raises the provider's drain
  threshold for new claims once, to `N`: above `usage.drainThreshold`, and at
  most `usage.pauseThreshold`, or 100 without one. The raise lasts until a
  reading below the configured drain threshold or until the reset the
  provider reported for its fullest window passes; a raise granted while no
  reset is known waits for the first one the provider reports. Then the
  configured drain threshold applies again, and a provider whose usage still
  holds its claims drains again. Usage reaching the raise also drains the
  provider, which sets a new owner hold under `owner-resume`. The raise never
  moves the pause threshold, and never releases a paused run.

Both work under `auto-resume` too. It sets no owner hold, though one set
before the host switched to it stays until a resume lifts it. For example,
with a drain threshold of 90, a pause threshold of 95 and `owner-resume`,
Claude Code reads 92% and has an owner hold:

```sh
# Claims wait for the usage to read below 90%, then reopen by themselves.
node src/main.ts resume /etc/factory/host.json claude-code
# Claims reopen at once and run up to 94%; at 94% a new owner hold is set.
node src/main.ts resume /etc/factory/host.json claude-code --drain-threshold 94
```

A raise the host configuration no longer allows, after an edit and restart,
ends on the next pass. An unreadable `owner.json` starts every provider of an
`owner-resume` host with an owner hold, so a damaged record never reopens
claims; resume each provider to lift it.

### Token command

The factory runs the `tokenCommand` of the repository's platform with the
repository's `<owner>/<name>` appended. For the repository's own token, that
is its last argument. For a sandbox's token, a second argument follows: the
[run kind's permission set](#run-kind-token-permissions) as one JSON object, in
the form GitHub's
[installation token request](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app)
takes as `permissions`, such as
`{"contents":"read","issues":"read","metadata":"read","pull_requests":"read"}`.
The command must:

- exit 0 and print exactly one token, with no whitespace inside it, on
  standard output, within 60 seconds, after which it is stopped;
- print a token that stays valid for at least 45 minutes after it prints it,
  such as a newly minted GitHub App installation token, which lasts an hour;
- given a permission set, print a token narrowed to exactly that set, such as
  by passing it as the request's `permissions`, or fail.

The factory caches each repository's token, and each permission set's token
apart from it, and reuses each for 30 minutes after the command printed it,
then runs the command again. It refreshes the repository's token when a pass
needs it, and every minute, between and during passes, each running sandbox's
token within its run kind's permission set. The repository's token serves the
factory's own [platform](#hosting-platform) reads and writes and its Git
operations in the clone; it never reaches a sandbox. Only the
[sandbox's GitHub access](#sandbox-github-access) uses the narrowed tokens.

A command that fails, or prints no single token, pauses that repository for
the pass, with the failure as the reason in the process log and the status
file, and the other repositories continue. A sandbox's token that fails to
mint at launch launches nothing, and the claimed issue launches on a later
pass. A running sandbox keeps its last token, which is still valid, and the
factory retries the refresh every minute. The factory names the failure but
never logs the command's output.

### Attachment-upload credential

Optionally set one source in the host configuration:

```json
{ "attachmentUploadCredential": { "command": ["/usr/local/bin/upload-token"] } }
```

Or use a host-managed file:

```json
{ "attachmentUploadCredential": { "file": "/etc/factory/upload-token" } }
```

The command receives the repository's `<owner>/<name>` as its last argument,
without a permission-set argument. It must exit 0 within 60 seconds and print
one user token, with no internal whitespace. A file must contain the same
single token; leading and trailing whitespace is trimmed. Neither form stores
the token value in the configuration. The host owns provisioning, access and
renewal. A yielded token must remain valid for at least 45 minutes, as with the
[installation-token command](#token-command).

Only implement runs receive this credential, including version 2's runs,
retries and recoveries. Triage and review runs never read its source or receive
its file or environment variable. With no field, launches behave as before.
The factory caches each repository's upload token for 30 minutes, adds every
value to its redactor, and refreshes the mounted file alongside the run's
installation token. A failed source prevents the implement launch; a failed
refresh keeps the previous token and retries on the next refresh, without
using another source. Command output and file contents never enter failure
messages.

The [sandbox access section](#sandbox-github-access) describes the mount and
the credential's upload-only purpose. `status` reports only whether this source
is configured, in text and as `attachmentUploadCredential.configured` in JSON.
It neither reads the source nor runs its command and exposes no path, command
arguments or token value.

### Run kind token permissions

Each [run kind](factory-configuration.md#run-kinds) gets a sandbox token
narrowed to its own GitHub App permissions. The factory fixes these sets;
neither the host nor the factory configuration names them. The App must hold
every permission a kind it runs requests, and the
[token command](#token-command) must narrow each token to its set: one that
ignores the set hands every sandbox the App's whole permissions.

| Run kind  | Permissions                                                                                           |
| --------- | ----------------------------------------------------------------------------------------------------- |
| Triage    | `contents`, `issues`, `metadata` and `pull_requests`: read                                            |
| Implement | `contents` and `pull_requests`: write; `actions`, `checks`, `issues`, `metadata` and `statuses`: read |
| Review    | `contents` and `pull_requests`: write; `actions`, `checks`, `issues`, `metadata` and `statuses`: read |
| Version 2 | `contents`, `issues` and `pull_requests`: write; `actions`, `checks`, `metadata` and `statuses`: read |

A triage run cannot comment, label or push. Implement and review cannot
comment on or label the issue either, but push, open, comment on and review
pull requests, and read the checks they wait on. Their findings reach issues
through their [run result](#findings), which the host files with its own
token. A run in a repository on
[factory configuration version 2](factory-configuration.md#version-2) gets
implement's permissions with `issues` write as well, so its agent still asks
its question on the issue and adds the needs-input label. GitHub grants
merging with the `contents` write a push needs, so a token cannot withhold
merging from implement: with review on, only review's skill merges, and
without it, implement's does.

## Providers

The provider registry in `src/providers.ts` holds one adapter per provider the
host configuration names: Claude Code and Codex. Each adapter launches its
agent through Sandcastle, lists its reasoning efforts, routes bare model slugs
by its vendor prefix (`claude-*` or `gpt-*`), renders the configured skill and
arguments as an invocation (`/skill …` or `$skill …`), reads its usage, and
recognizes its own usage-limit error at the end of an ended run's raw log. Its launch credential
is a host file: the Claude Code setup-token file, or the Codex login
(`auth.json`) the host keeps renewing. Claude can use a separate host-renewed
login copy for usage. Each credential is read again when needed; no provider
credential comes from an environment variable.

Claude Code's documented setup token supports launches but should not be
expected to read its undocumented, best-effort usage endpoint. A 403 can be a
permission refusal; a 429 means throttling. Neither waiting nor a successful
launch establishes usage permission. The factory backs off refused reads and
reports an unavailable episode once, with updates for changed failures and
numeric recovery. A good cached reading still applies for 20 minutes from its
observation, and a [usage hold](#usage-thresholds) keeps a high one in force
after that; otherwise, once it expires, new claims proceed without the usage
thresholds. Provider caps, run time limits and the provider's actual limit
still apply. A confirmed limit pauses its run until a usable low reading or
its fixed unknown-usage deadline: the first reliably parsed UTC reset relative
to the pause, capped at 24 hours, or a 24-hour fallback. A usable high reading
or a usage hold continues to hold it; capacity and repository holds can also
delay launch. That deadline is no spending quota or cap on repeated pauses.
[Usage reads](#usage-reads) describes backoff, recovery and the separate
`lutzseverino/homelab` responsibility for credential provisioning and renewal.

A model is `<slug>` or `<provider>/<slug>`, optionally followed by
`@<effort>`; a model label is the same under the repository's model label
prefix. A model on a provider the host does not configure, an effort the
provider does not list, or a bare slug no configured provider routes is refused
with the reason.

## Model selection

The host owns capabilities: the providers and models it can reach, their
efforts, `models.allowed` and the credentials. It also owns each run kind's
default: `models.default` for an implement attempt, `models.retry` for its
retry, and `models.triage` and `models.review`. A repository's preferences and
an issue's model label choose within those capabilities and never grant one.
Nothing model-specific is built into the factory; model identities are
configuration.

After choosing a model, the registry resolves effort in order: explicit
`@<effort>` on a label or host selection (or `effort` on a repository policy
selection), the chosen model's `models.metadata` override, then
`models.effort`. This applies to every run kind, fallback and diversity
alternative. The provider's accepted effort list still applies, including to
later explicit selections. A valid per-model override shadows the host effort
on that model. Metadata never adds a provider, changes `models.allowed` or
grants a capability, and selects a model only as a declared narrower-than
pair's [stand-in](#stand-ins).

Metadata uses the resolver's canonical `<provider>/<model>` identity. Bare
and qualified aliases are deduplicated; conflicting metadata is refused.
Keys cannot contain `@<effort>`. The exposed catalog is the finite union of
metadata, stage defaults and `allowed` identities, sorted
by canonical identity. An unrestricted provider does not enumerate every
possible model. Guidance is optional, including on a configured default.

Model guidance is the host owner's short statement of which work a model in
the host's catalog suits. Where several models fit, choose one the host
declares narrower than another fitting model, otherwise choose the cheaper
one. A model without guidance is used only when
named for a launch or as a configured default. Triage receives validated
catalog, guidance, effort and default facts through the shared run prompt;
Repo Canon owns the judgment rule. Factory review and implement retry remain
deterministic under repository policy, host defaults and existing provider
diversity. Per-issue factory review-model selection remains deferred.

Each launch resolves its model in this order, and records the model and where
it came from (`selection` in its run record: `issue-label`, `policy`,
`host-default`, `fallback`, `diversity`, `stand-in` or `recorded`):

- An initial implement attempt: the issue's model label, then the repository
  policy's `runKinds.implement.initial`, then `models.default`.
- An implement retry: the policy's `runKinds.implement.retry`, then
  `models.retry`.
- A triage or review run: the policy's `runKinds.triage` or `runKinds.review`,
  then `models.triage` or `models.review`, then `models.default`.
- A hand-back from review resolves as an initial implement attempt; an
  interrupted, paused or merge relaunch keeps the model it recorded.

Provider admission and applicable shared gates apply before launch. A fresh
launch may select an authorized stage alternative when provider admission
denies the primary or when review requests provider diversity. A healthy host
default still eligible after that decision can use the [stand-in step](#stand-ins).
A relaunch keeps its recorded model and selection explanation.

A stage preference of `{ "source": "issue-label" }` reuses the issue's model
label, for example to keep retries on it. A stage selecting a label runs that
model or waits. A missing label for a label preference produces a model-label
hold comment. Several,
unresolvable or unlisted model labels hold every continuation of the issue, as
before, whatever the stage would select. A policy preference outside the
host's capabilities holds the same way.

### Stage alternatives

`models.alternatives` is an optional object. It accepts only `initial`, `retry`,
`triage` and `review`. Each value is an ordered array of model selections using
`<slug>` or `<provider>/<slug>`, optionally followed by `@<effort>`. Each entry
must resolve through a configured provider, meet `models.allowed` if set, and
use an effort accepted by its own provider. The stage rejects repeated canonical
provider/model identities, including the stage's host default and aliases that
differ only in spelling or effort. Errors name the entry's configuration path.

An omitted key or empty array adds no alternatives. Inherited defaults use the
chain for the stage being launched. The factory evaluates only that stage's
declared candidates, in order within a provider preference, and checks each
against its own admission gates. The selected candidate launches with its own
effort and completes the selection step.

The run record's `modelDecision` and the run comment describe the primary,
its source, the model that ran, the authority for the choice, and provider or
diversity reasons where applicable. [Model advice](#model-advice) shows the
same decision data for the last admission pass. An exhausted chain also appears in the active pass's
hold details or the legacy hold notice. When a consolidated run comment nears
its size limit, it keeps its earlier results and their placement, and shortens
the model explanation instead: first to a one-line summary, then to the
primary, the model that ran and its authority, and finally to the plain wait
reason or nothing. The run record still holds the full decision.

### Repository model policy

For version 3 factory configurations, the optional repository-owned
`.scriptorium/model-policy.json` holds the repository's preferences.
Version 2 ignores this file and uses its issue-label selection and host stage choices.
The factory reads it from the same default-branch
revision as `.scriptorium/config.json`, never from a run's pull request. A
repository without a model policy uses the host's stage defaults and alternatives
for stages whose selection is unpinned.
A present file that is unreadable, not JSON or invalid pauses the repository
with its correction, as invalid configuration does; it never reads as absence.
[Coverage](#coverage) reports which path the pass read the policy from.

Version 3 configurations also read the policy's previous path,
`.github/factory-model-policy.json`, when `.scriptorium/model-policy.json` is
absent. This fallback lasts one configuration version: the next factory
configuration version reads only `.scriptorium/model-policy.json`, so move the
file now. When both paths exist, the factory does not choose between them: it
pauses the repository with an error naming both paths until one policy
remains, at `.scriptorium/model-policy.json`.

```json
{
  "version": 1,
  "fallback": "host-default",
  "runKinds": {
    "triage": { "provider": "claude-code", "model": "claude-sonnet-5-5" },
    "implement": { "retry": { "source": "issue-label" } },
    "review": { "provider": "codex", "model": "gpt-5.5", "effort": "high" }
  }
}
```

`version`, `fallback` and `runKinds` are required; every kind and attempt is
optional and falls back to the host default. A selection is exactly
`{ "provider", "model", "effort"? }` or exactly `{ "source": "issue-label" }`;
an omitted effort takes the model override, then host effort. Unknown fields, mixed
selections and empty or untrimmed strings are invalid.

`fallback` governs access to the stage's host choices when the primary is at
its provider cap, drained, under a usage hold or under an owner hold. It also
governs the candidate inventory for requested review diversity. `wait` leaves
the primary as the sole choice for those decisions. `host-default` authorizes
the stage's host default followed by its alternatives. Repository and quota
holds, readiness, and shared implement capacity still gate work on any provider.

### Provider diversity

When the repository's configuration sets
`runKinds.review.differentProvider`, a review compares its chosen provider
with the provider of the implement attempt that produced the PR, including a
retry or a hand-back. A launchable primary on a different provider satisfies the
request. If the primary shares the implementing provider or cannot launch, the
factory considers authorized alternatives on different providers first. When
none can launch, any launchable authorized same-provider choice can satisfy
admission, and the run records diversity as unavailable. A review pinned to a
label reports the actual provider comparison. A chain alone does not request
diversity.

### Migrating from the original #191 selection

Scriptorium v5.0.0 changes the shipped #191 authority rules as follows.

Keep the issue label on initial implementation and its hand-backs to pin
the model. A retry or another stage pins the same label when its policy selects
`{ "source": "issue-label" }`. If the pinned provider is full or held, wait
for its gate to clear. Apply the same pin for a labelled hand launch and use
status to inspect the gates. Partial pace advice supplies no replacement
authority.

To let unpinned work continue during a provider hold, declare compatible models
in the affected stage's `models.alternatives`, in the order you want them tried.
For example, configure `review: ["codex/gpt-5.5@high"]` under `models.alternatives`
when the review primary uses Claude Code and Codex is configured and allowed.
If review inherits `models.default`, its chain still comes from `review`.
Each candidate resolves its own explicit effort, metadata override, or host
effort, in that order. On a single-provider host, keep every selection within
that provider. Review can still run independently and reports requested
provider diversity as unavailable when it runs on the implementing provider.

A repository with `fallback: "host-default"` uses the stage's host default
followed by its alternatives. A repository with `fallback: "wait"` declines
that chain. An absent policy, including supported version 2 configurations
that ignore the policy file, uses the host's opted-in alternatives for unpinned
stages. Provider diversity uses the same authorized candidates.

Keep fit pairs to use spare usage for an available fresh host default. The
pace rule remains available with repository `wait` and checks requested
diversity. An unavailable primary uses the stage fallback policy. Historical
run records can still carry the original outage stand-in reason.

### Stand-ins

A host can declare that one model's suitable work is a subset of another's
with `models.metadata.<model>.narrowerThan`, a non-empty list of broader models:

```json
"metadata": {
  "claude-sonnet-5-5": { "narrowerThan": ["codex/gpt-5.5"] }
}
```

Each entry must be a canonical `<provider>/<model>` identity without
`@<effort>` or surrounding whitespace, on a configured provider and within
`models.allowed`, and other than the model it is declared on. Declarations
form no cycle, and each pair stands alone: a model narrower than one narrower
than a third is not narrower than the third. Aliases of one model carry the
same list or are refused as conflicting metadata. A broader model joins the
catalog. Hosts use the pair to declare fit for the pace rule.
[ADR 0009](../adr/0009-stand-in-a-broader-model-at-launch-by-provider-pace.md)
records why.

A provider has **spare usage** while its fresh reading's longest window with
both a length and a reset is used less than the percentage of that window
already elapsed, and every shorter window it reports is below the configured
drain threshold, which a host that sets none never reaches. Its usage is
unknown, never spare, without a fresh reading or without such a window. The
[launch budget](#read-only-launch-budget) shows each provider's `spareUsage`.

The stand-in step applies to an available fresh host default. It takes the first
directly declared broader model whose provider can launch now and has fresh
spare usage, while respecting requested review diversity. Otherwise the host
default runs. Repository `wait` leaves this pace decision available on a host
default. The stand-in resolves effort from its own metadata override, then
`models.effort`.

The run record keeps the chosen identity and reason in `standIn`, and the run
comment shows the usage and elapsed percentages. Historical records can also
show `chosen provider cannot launch` with the gate's reason.

## Repository conventions

Each repository names its labels, model label prefix and prompt in
`.scriptorium/config.json`, read from its default branch on every pass.
Scriptorium v4.0.0 reads repository inputs only from `.scriptorium/`,
with no legacy-directory transition; move both `config.json` and `Dockerfile`
there before upgrading the host. The v2/v3 configuration window is unchanged.
The [factory configuration schema](factory-configuration.md) documents those
required fields and the repository's ownership of readiness. The factory
knows no repository convention by default.

## Hosting platform

The factory reaches each repository's hosting platform, GitHub for now,
through [Postern](https://github.com/lutzseverino/postern), which reports the
platform's facts: issues, label changes, comments, repository roles, bots and
pull requests. Readiness, the queue and authorization stay the factory's own
decisions. Postern detects the platform from the repository's remote, and the
factory uses that platform's `platforms` entry for its token command, roles
and accounts. [ADR 0006](../adr/0006-reach-the-hosting-platform-through-postern.md)
records this boundary.

The factory refuses to serve a repository, as a paused repository with the
reason in the process log and the [status file](#status-file), while the
others continue, when:

- no platform adapter serves its remote;
- the host configuration has no entry for its platform;
- its platform marks no bots and its entry has no `neverAuthorize` list.

A platform failure, such as GitHub being unavailable, fails that repository's
reads for the pass, or the write it was making, and the next pass tries again.
GitHub rate limits instead start a [quota hold](#github-quota-holds), with no
more reads before its deadline. The factory adds a state label before it
removes the one it replaces, so a write that fails part way never leaves a
claimed issue without one. It creates its state labels when they are missing
and leaves an existing label's color and description as they are.

## Readiness

The factory decides pickup itself from an issue's ready-label changes, the
repository's issue-contract validator's posted result, a parent's body edits
and links, and its blockers, as the platform reports them. It reads no issue
body and interprets no implementation contract. On GitHub its links and
blockers are native; on a platform without native links Postern reads them
from the issue's `Parent` and `Blocked by` sections, which the factory names.

- **Pre-v5 person-applied authorization.** Except for the factory's own triage run
  below, the account that last applied the ready label must be a person holding
  one of its platform's `authorizedRoles` now, by the role name the platform
  reports. The factory reads that account's repository role on every pass,
  once per account and repository. Readiness a bot or app applied never
  counts, nor does readiness from an account in `neverAuthorize`, whatever its
  role, or from an account without a role. A role it can't read holds the
  issue for that pass. The validator applies its own role rule as well, so a
  host can narrow who starts runs but never widen it; a refusal names the
  role.
- **Pre-v5 factory-triage exception.** With `runKinds.triage` on and
  `triageResult` configured, readiness the factory's own triage run applied
  counts without a role when its latest application is by `triageResult.author`
  and the validator's current result approves that event and verifies the
  factory proof. See [Triage readiness](factory-configuration.md#triage-readiness)
  for the proof rules. Every other contract-result check, parent rule and blocker
  rule still applies; a stale or non-approving result grants no readiness.
- **Contract result.** Whether readiness is bound to the issue's
  implementation contract is the validator's decision, which it posts on the
  issue. The factory reads, through Postern, the latest comment by the
  [configured](factory-configuration.md#contract-result) trusted author that
  carries a line `<!-- <marker> {…} -->` under the configured marker, and
  parses that line's JSON object. It reads formats
  `repo-canon/issue-contract-state/v1`, `repo-canon/issue-contract-state/v2`,
  `repo-canon/issue-contract-state/v3`, `repo-canon/issue-contract-state/v4` and
  `repo-canon/issue-contract-state/v5`.
  Repo Canon's installed reader validates a v3 Seams exemption or v4 factory
  review wrapper, then the factory applies every check of its v1 or v2 base to
  the top-level decision. The historical exemption grants no readiness; a v4
  review attestation backs only factory-triage readiness on a direct contract,
  as [triage readiness](factory-configuration.md#triage-readiness) says. V2,
  including a wrapper with a v2 base, also requires the current body
  mode/cutoff, exact observation, selected body edit or eligible legacy source,
  and verified factory association for factory-triage readiness; stale
  observations wait for reevaluation. V1 follows the result
  [Repo Canon v0.21.0](https://github.com/lutzseverino/repo-canon/blob/v0.21.0/docs/development/issue-contract-validation.md#published-result)
  publishes. The ready label counts under v1 only when the result:
  - has that base format;
  - is `approved`, names the ready label, and names the current ready-label
    event as its `reviewEventId`;
  - is newer than every comment created or edited on the issue, its body's
    last edit, its latest comment deletion and every label change, to the
    second. The factory's own hold comments, known by their exact marker and
    wording, its [run and action comments](#run-comments), known by their
    marker line and the bot account that posts them, and changes to the labels
    its configuration names, other than the ready label, don't count, so
    neither a hold comment, an edit of the run comment nor the running label
    written at pickup makes a result stale;
  - names a contract source, an Agent Brief comment or the issue body, that
    the platform still reports with the edit time the result records.

  If the ready label is present but the factory's events read lacks the
  validator-approved `reviewEventId`, the factory waits silently for up to
  60 minutes from that approving result's platform published or updated time.
  This includes re-applied readiness when an older add event is still visible.
  The approval must pass the same author, freshness and source checks above.
  Every pass re-reads the events; no hold comment is posted and retries are
  kept. The same wait applies to parents, so their sub-issues receive no
  parent-readiness holds during the wait. The missing event authorizes no
  launch, parent release or closure; once it appears, its actor must still
  pass authorization.

  At 60 minutes, the factory posts: "readiness is held: the validator approved
  event `<id>`, but the factory's read of the issue's events doesn't show it
  after 60 minutes; check the platform's event history before re-applying
  readiness". This uses the shared silent-wait bound. Without a current
  authenticated approval naming the missing event, the existing refusal
  remains.

  A missing result, one whose format the factory doesn't read, an unreadable
  one, and one that doesn't approve the current ready-label event hold the
  issue with a hold comment. A result older than a change, or whose source has
  changed or gone, waits for the validator's next result, without a comment:
  the validator evaluates every comment, edit and label event, so its next
  result follows. So a triaged request whose body is edited after readiness
  runs once the validator posts a newer approving result. Since Repo Canon
  v0.32.0, the validator selects the contract from its content. Category
  labels describe classification and never choose the contract or grant
  readiness. Comment deletions are GitHub facts the neutral comment port doesn't
  expose, read through Postern's authenticated `access.request`. An unreadable
  comment list or deletion history waits for access to recover. A platform
  that doesn't report body edit or comment deletion times can't show a result
  current, so it holds every ready issue. This is a pickup-snapshot guarantee,
  not an atomic lock against a contract edit after pickup.

- **V5 grant verdict.** The configured verdict author authenticates the
  validator’s grant judgment. The host requires the live ready label, a
  matching latest application, a matching selected source and revision, and
  the current observation digest with exact body and comment edit identities.
  A digest mismatch waits for automatic reevaluation. Live configured stops
  exclude readiness even when the verdict records a current grant. A stop
  answered without changing the source can reuse that grant after
  reevaluation. Removing ready withdraws the grant, and reapplying needs a
  new grant. Editing or restoring the selected source also needs a new grant.
  `authorizedRoles` and `neverAuthorize` still govern triggers, later parent
  link actors and trusted findings.
- **Pre-v5 parent body revision binding.** A parent's ready label must be newer than
  its body's last edit, to the second. A title change or ordinary discussion
  doesn't count. After reviewing an edit, remove and re-apply the label.
  Whether an edit cancels another issue's readiness is the validator's
  decision.
- **Parents.** An open issue with native sub-issues is a parent, and it never
  launches. Its sub-issue runs only while the parent's readiness counts and the
  parent has no open native blocker. With complete link history, additions at or
  after readiness keep it valid only when every link actor passes the same
  readiness policy: an authorized person who is not a bot or never-authorize
  account. An unauthorized, unknown or unreadable actor, or an unknown link
  time, holds the parent; a later authorized link never hides an earlier
  unauthorized one. Without complete history, readiness must be newer than the
  parent's latest sub-issue link, to the second. On a platform that doesn't
  report link times, the factory skips the link check. A native parent in
  another served repository is judged from that repository's own pass, ready
  label and authorization policy. If its configuration or facts could not be
  read this pass, including during a quota hold, its sub-issue waits without a
  hold comment; retries wait too. A parent in a repository the host does not
  serve holds pickup with a reason in status and a parent-readiness hold comment
  on the sub-issue. A native parent reported closed holds nothing, whether or
  not its repository is served.
- **Closing.** An open issue whose readiness counts, with at least one native
  sub-issue and every sub-issue closed, in any repository, is closed with a
  comment listing them.

The contract result also gates retries, resumes after a needs-input answer,
child release and readiness-dependent parent closure. A retry that meets a
stale result waits instead of failing. Parent link-time and native-blocker
checks still apply.

With the version 3 triage run kind on, the factory writes the ready label only
when applying a triage run's done result, together with the posted brief, as
[Run results](#run-results) describes, and in no other case. With
`triageResult` configured, it writes the label as `triageResult.author`;
without it, the factory-triage exception doesn't apply, so the person-applied
rule decides that readiness. Under version 2, and under version 3 without
`runKinds.triage`, the factory never writes the ready label. Pre-v5 readiness
then comes only from an authorized person.

Refused readiness is a skip with its reason in the process log and the
[status file](#status-file).

### Hold comments

With [consolidated run comments](#consolidated-comments-and-rollout), an
active pass shows its current holds in the run comment and keeps earlier
holds with the phase that observed them. Before a pass starts, one notice
holds all current actionable reasons. The factory edits it in place when
those reasons change and when they clear. The rules below describe the
legacy route and which holds warrant publication on either route.

The factory comments on actionable holds: refused readiness (the actor, a
missing role, a parent's edit after readiness, or a missing, unknown-format,
unreadable or non-approving contract result),
a parent not ready under the parent rules above, a model-label error (several
labels, an unresolvable label or an unlisted model), and a repository paused
for its configuration, a [factory hold](factory-configuration.md#factory-hold),
and a release hold on merging. Each reason has one
marker-keyed comment on the held
issue. Changed details update it in place; a cleared reason edits it to say
it is resolved. Recurrence reuses that comment, including after a host restart.
Comments are never deleted.

Open blockers, including a parent's blockers, usage drains and owner holds,
provider caps and states already carrying labels or notices (running, paused,
needs-input, failed and skip) stay log-only. A transient unreadable role
lookup, a stale contract result and an unreadable comment list also stay
log-only. The [run, action and parent-close comments](#run-comments) keep
their own wording and lifecycle. If no valid repository configuration is
cached, including after a restart, the host cannot read its issues and posts
no hold comment.

Where the factory skips a parent's link check, on a platform that doesn't
report link times, the repository's issue-contract trigger removes readiness
when a ticket links to a ready parent. A missed event leaves stale readiness
in place; that weaker guarantee is accepted.

## Runner event delivery

When this host is a repository's named runner, the factory delivers that
repository's events to the entry points Repo Canon installs, under the runner
account's token, so `runner` results appear without manual runs. Name the
repository in `runner.repositories` and give `runner.tokenCommand`:

```json
"runner": {
  "repositories": ["acme/widgets"],
  "tokenCommand": ["/usr/local/bin/runner-token"]
}
```

The command follows the [token command](#token-command)'s contract, without a
permission-set argument, and prints a token of the runner's dedicated
account. That token needs the permissions Repo Canon's entry points document,
such as issues and contents write for the issue-contract validator and commit
status write with pull request read for the PR metadata, check-command and
sandbox image entry points. It is redacted like every token and reaches only
those entry points, never a sandbox, a check command or an image build. The
repository's own token still makes the factory's reads and Git operations.
Delivery needs Repo Canon v0.32.0 or later for the off-Actions entry points
`vendor/repo-canon/validate.mjs` with check-command input and
`vendor/repo-canon/sandbox-image.mjs`.

Set the repository variable `REPO_CANON_RUNNER_ACCOUNT` and
[`contractResult.author`](factory-configuration.md#contract-result) to the
same runner account. Repo Canon's readiness and merge callers need Variables
read permission to verify the configured account. Scriptorium's legacy v1–v4
readiness handling still expects GitHub Actions as the validator author.
The host runner supplies one destination credential. A separate source-read
credential for private repositories is supported by Repo Canon's Issue
contracts workflow on GitHub Actions. The check command is the repository's
[`checkCommand`](factory-configuration.md#check-command).

### Polling

There is no inbound endpoint. On each pass, after its clone update and image
build, the factory reads each runner repository from that repository's durable
cursor in the [state directory](#state-directory), with the repository's own
token. These reads count toward its [quota hold](#github-quota-holds), and a
held repository is not polled. A result can therefore arrive up to one
`pollSeconds` after its event. Each pass reads back five minutes before the
previous one started, so an event GitHub records late is still observed, and
delivers nothing it has delivered already.

Delivery covers what the platform still records at the pass:

- **Issues.** `opened`, `edited` (body or title), `reopened`, `closed`,
  `labeled` and `unlabeled`, rebuilt from the issue's timeline and edit
  history, and issue comment `created`, `edited` and `deleted`, found by
  comparing each issue's comments with the copies the factory stores: their
  id, node id and last body. A deletion carries that stored copy. Each event
  keeps its own `kind`, `actor`, `label`, `comment`, `bodyChanged` and
  `openingLabels` as far as they were observed, and goes to the
  issue-contract entry point as its own run. A comment created or edited and
  then deleted between passes is not delivered; nor is any event whose actor
  is `contractResult.author`, the validator itself, as GitHub starts no
  workflow for its workflow token's events. Pull requests and their comments
  never get an issue-contract run.
- **Pull requests.** An `opened`, `edited`, `synchronize`, `reopened` or
  `ready_for_review` change runs the PR metadata entry point once on the
  pull request's current state, which several changes between passes share.
- **Heads.** Each new current head of an open pull request whose head is in
  the repository itself runs the sandbox image build entry point, with that
  head as the Dockerfile's source and the entry point's own change detection,
  then the check-command entry point with the `runner` role. A head pushed
  and replaced between two passes gets no run. A head from a fork gets the PR
  metadata run only: its `Runner checks` status stays missing until someone
  with write access pushes the change to a branch in the repository or runs
  the entry point by hand, so the host runs code only from accounts with
  write access.
- **Heads without a default-branch image.** When the default branch's
  `.scriptorium/Dockerfile` is missing or fails to build at the commit pinned
  for a head's delivery, including at the first pass's catch-up, that head
  gets its image build but no check command, and the process log says why. Its `Runner checks` status
  stays missing, as a fork head's does, even once the default branch builds;
  the next push observed after that build gets its check. So the head lane
  never stalls, and the image build of a pull request that fixes the
  Dockerfile still runs. When the pass has no image for a host cause
  instead, such as a clone that did not update, an
  [image storage hold](#image-build-storage-admission) or a pause that
  skipped the build, the head's delivery, its image build included, waits
  for a pass that has the image.

Repo Canon-sent dispatches, such as an operator's cutoff `evaluate` or
`activate`, are not delivered at `runner`; run Repo Canon's off-Actions
validator entry point for an evaluation. The factory's own evaluation
requests after contract publication, including retries, go through the same
serialized issue-contract path instead of a `repo-canon-issue-contract`
dispatch, with the synthesized `edited` event the dispatch adapter uses.

The host owns the wait for a matching validator notice when publishing a
prepared Agent Brief or accepting a direct contract. If publication must wait,
the host requests evaluation on the first waiting pass and once more on the
first pass still waiting at or after the shared 60-minute silent-wait bound.
It checkpoints both attempts before sending them. Later passes and host
restarts reuse those times, even if a dispatch response was lost. A matching
notice can advance the retained result at any point, subject to the existing
readiness checks. Body publication continues to request evaluation after
recording its attestation.

### First pass

When a repository first names this host as its runner, or names it again after
`runner` stopped naming it, the first pass delivers no historical event. It
records the cursor, the current heads and the comment copies of open issues,
then catches up once: it runs the PR metadata entry point on each open pull
request, the image build and check command on each open same-repository head,
and sends one evaluation request per open issue. Closed issues and pull
requests get no request. The reads count toward the quota hold like any
others. A repository removed from `runner.repositories` loses its cursor,
copies and pending deliveries at the next pass or restart.

### Deliveries

Each repository has three delivery lanes, for issue contracts, PR metadata
and heads. Each runs its deliveries one at a time, in the order passes
observed them, so runs for one issue never overlap and none cancels an
earlier one. Every validator run reads the platform after the events it
delivers were observed. Pending deliveries survive a restart and run again
from the start if a restart interrupted them. A delivery whose preparation
fails, such as a token command failure or a head the clone cannot fetch,
waits for a later pass, naming why in the process log, and holds its lane
until it succeeds. A head's delivery ends instead once its pull request is
closed or has a later head. An entry point's nonzero exit, such as a failing check, is its
result: the process log names it with the end of its output.

Every entry point and the check command come from one default-branch commit
pinned for the delivery: the commit the latest pass reset the clone to, in a
checkout of its own. A head that edits an installed entry point or the check
command changes neither what runs nor what it posts. The head checkout is a
private copy, with no objects linked to the clone, and serves only as the check
command's working tree and the Dockerfile's source; the image build runs
before the check command writes to it.

An entry point runs with only `PATH`, `HOME`, `TMPDIR`, Docker's client
variables, the command-line Git settings every host Git process carries, and
`POSTERN_TOKEN`, the runner account's token. Every Git it starts in a head
checkout, which the check command can write, therefore ignores that checkout's
hooks and configured commands. The check command runs inside the repository's
[sandbox image](sandbox-image.md), the image the factory builds from the
default branch's `.scriptorium/Dockerfile`, through `docker run` with the head
checkout as its only mount and no token, host configuration or credential in
its environment. The image build is Docker's context-free `docker build -`, so
its steps see no host file or variable. The check command's `docker` client
stops at `timeLimitMinutes`, and each entry point may run 2 minutes longer, so
it can still post a timed-out command's failure. Its container is named for the
delivery and removed once the entry point ends, even when the command ignores
the stop. Each head checkout is removed after its delivery, and a stopped
process's at the next start; one the check command left impossible to empty
stays where it is, named in the process log, and never holds a delivery.

## Sandbox GitHub access

At launch the factory mints a token narrowed to the run's
[kind](#run-kind-token-permissions) and writes it, as GitHub CLI configuration
readable only by the host's user, into a directory of its own for that run,
and mounts the directory read-only at `/run/factory/github`.
The sandbox's environment points the GitHub CLI at that directory
(`GH_CONFIG_DIR`) and makes Git ask the GitHub CLI for its `github.com`
credentials, so neither reads the token from an environment variable. Each
time the run's token is refreshed, within the same permissions, the factory
replaces the files whole, so every new GitHub CLI or Git call reads the current
token. A process that is already running keeps the token it read when it
started, and its requests fail once that token expires. The run's prompt
therefore tells the run to wait by repeating short GitHub CLI calls rather than
keeping one process, such as `gh pr checks --watch`, running through a long
wait. Concurrent runs of different kinds in one repository each keep
their own kind's token, and the factory's own reads and refreshes never
replace it. The
factory removes the directory when the run's agent exits, so a token outlives
no run.

The installation token is the sandbox agent's GitHub identity for repository
work. An implement run also receives the host's optional
[attachment-upload credential](#attachment-upload-credential), solely for
GitHub attachment uploads. Its private file is mounted read-only at
`/run/factory/github/attachment-upload-token`, beside the installation-token
configuration. `FACTORY_ATTACHMENT_UPLOAD_TOKEN_FILE` names that file; the
token value never enters the environment. The run's prompt names the variable
and its purpose. Refresh replaces the file whole, and exit removes it with
the run's private directory.

The upload credential supplies no alternate identity for repository operations.
A push that the GitHub App or the run kind's permissions don't allow stays refused.
The provider login a run signs in with adds none: the image's provider policy
turns off ChatGPT apps for Codex and claude.ai connectors for Claude Code,
which could otherwise act as the account's linked GitHub user. The
[sandbox image contract](sandbox-image.md#factory-agent-layer) gives the
details.

## Run results

Every run ends by leaving a run result: a JSON file its agent writes to
`/run/factory/result/result.json`. That directory is the run's own, writable,
and separate from the read-only token directory, and the factory reads the file
when the agent exits, before it removes the directory. The run's prompt states
the interface for its kind and repository. The object holds only these fields:

| Field      | Meaning                                                                                                                                                                                                                                                                                                   |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outcome`  | `done`, `stop` or `failed`.                                                                                                                                                                                                                                                                               |
| `state`    | For a triage run that is done, the ready label. For a stop, the label of whoever must answer: version 2's needs-input label, or a configured reporter, grill or owner state; or, for a triage run, the configured carried state, which asks nobody. No other result has one.                              |
| `labels`   | Optional other labels to apply, each in a family [`runKinds.<kind>.resultLabels`](factory-configuration.md#run-results) lists. A label a role gives factory mechanics, such as running, failed, a stop, a gate or readiness, is refused; `skip` and the priority roles are not. A failed result has none. |
| `body`     | Markdown the factory posts on the issue, without a disclaimer, at most 60,000 characters.                                                                                                                                                                                                                 |
| `reason`   | One line of at most 300 characters on why the run ended; required when it failed.                                                                                                                                                                                                                         |
| `revision` | For a triage run that is done, the exact `sha256:` revision of a directly authored specification or implementation ticket it reviewed and accepts, instead of a brief; its `body` is the review's notes. No other result has one.                                                                         |
| `findings` | For an implement or review run in [version 3](factory-configuration.md#version-3), an optional list of at most 10 [findings](#findings) for the host to file. No other result has one.                                                                                                                    |

After the agent exits, the factory, not the agent, posts the body in its frame:
the body first, a disclosure footer with run facts, then a marker naming the
run as the last line. Nothing precedes the body's own lead line. The footer is:

```text
<sub><disclosure> · <kind>, `<provider>/<model>@<effort>`[, stand-in for <chosen>: <reason>], attempt <n>, <outcome>[: <reason>]</sub>
```

The disclosure defaults to
`Generated by AI`, or `Generated by AI during triage` for triage; the
[disclosure settings](factory-configuration.md#comment-templates)
supply configured wording. For a stand-in run, `, stand-in for <chosen>: <reason>`
follows the model that ran, retaining both the chosen model and why a broader
one ran. Other runs have no stand-in part.

A triage run's Agent Brief also carries Repo Canon's writer run line, naming
the same run, between the body and the footer. A filed [finding](#findings)
carries it after its filing citation. Repo Canon owns the line's name and
shape, defined in its
[pinned protocol](https://github.com/lutzseverino/repo-canon/blob/4e71d468302827f74788cf5f35aa23380a5730c8/docs/development/issue-contract-v5.md#canon-writer-run-line):

```html
<!-- repo-canon:run {"format":"repo-canon/run/v1","run":"<host-issued run ID>"} -->
```

A review attestation and body mode's separate triage evidence comment carry
no such line, because their own `run` field binds the run. A publication or
filing that resumes after an interruption keeps the rendering it first saved.

In body mode, the published Agent Brief is the result body, then its run line
and the same full footer, then `## Original request` and the verbatim intake.
The separate triage evidence comment also carries that footer as its last
visible line, before its evidence markers. A triage body must supply its own
lead line before `## Agent Brief`; the frame adds no preamble. This requires Repo Canon
v0.31.0 in served repositories; see the
[disclosure upgrade note](factory-configuration.md#comment-templates).

A triage run's marker is the configured
[`triageResult.marker`](factory-configuration.md#triage-readiness), so its
brief backs the readiness it asks for. It then applies the requested labels and
the state together, and removes a triage run's triage label. A failed write
retries on the next pass without posting the comment again, and the run does
not settle until both land, so the comment and the labels always agree. Model
text is contained before it is posted. Only the host cites a filing run, in
the issues it [files](#findings), so the factory first drops each body line
that is one `<!-- scriptorium:filing-run … -->` comment, whatever its payload. A body of
only such lines and whitespace counts as no body, and the length limit counts
the body as posted. Every other `<!--` in the body or reason is escaped, so it
cannot open an HTML comment and forge the factory's or the validator's marker.
Pull request comments and review-thread replies during a run stay the agent's
own.

A multi-line or over-long string reason is normalized instead of rejecting the
result: each line break becomes one space (CRLF counts as one), surrounding
whitespace is trimmed, and text over 300 characters is cut with a trailing `…`
within that limit, without splitting a UTF-16 surrogate pair. Trailing periods
are then removed and HTML comments contained as usual. A non-text or blank
reason, or a failed result without a reason, still fails validation, as do all
other result defects. When a reason needs normalization, the process log keeps
the full original beside the kept reason, with line breaks escaped to keep the
entry on one line. Only the normalized reason is used in posted comments and
other run records.

A missing or invalid result fails a run that exited by itself, with the reason,
whatever its pull request shows, and the factory posts and applies nothing it
asked for. A failed result fails the run with its own reason. Either retries as
any failed first implement attempt does. The process log records each result's
outcome and reason, or why it was invalid, when the agent exits. The run's
[completion signal](#foreground-execution-and-incomplete-runs) remains separate
loop control. The posted result's body also becomes the
[run comment](#run-comments)'s latest result, and its phase's line links it.

A result's `findings` never make it invalid: the host reports each invalid
entry instead of filing it. A `findings` value that is not a list, lists more
than 10 entries, or belongs to a triage or version 2 result is invalid, as is
any field the table does not name.

A done triage result with a `revision` accepts that existing contract revision
through Repo Canon's factory review attestation, as
[body-backed triage contracts](body-contracts.md#accepting-a-direct-contract)
describes. When the repository's installed issue-contract module has no review
attestation, the result is invalid with that reason, and nothing is posted.

### Findings

An implement or review run's sandbox token cannot write issues, so the run
lists the out-of-scope findings its repository's rules have it file in its
run result's `findings`, and the host files them. The run checks the target
repository's open issues first, so each entry is either a new finding or new
evidence on an existing issue, written in final form:

```json
"findings": [
  {
    "repository": "acme/widgets",
    "title": "Retries ignore the configured limit",
    "body": "### Steps to reproduce\n\n…\n\n<sub>Generated by AI</sub>",
    "observed": true
  },
  {
    "repository": "acme/gadgets",
    "issue": 12,
    "comment": "Seen again while …\n\n<sub>Generated by AI</sub>"
  }
]
```

A new finding names its target `<owner>/<name>`, a trimmed one-line `title`
of at most 256 characters, a Markdown `body` in that repository's issue form
shape of at most 60,000 characters, and whether the run `observed` the defect
itself or only read of it. A recurrence names the repository, the existing
issue's number and the Markdown `comment` to post on it. Text is contained as
a result's body is, and citation lines are dropped. An entry with another
field, a missing or malformed one, or the same repository and title as an
earlier new finding is invalid.

Before it posts the result's comment, the host files each entry in order:

- It files only into a repository it serves, once its
  [token command](#token-command) mints that repository's own token, and
  that repository's factory configuration names a triage state. Any other
  target is listed as not filed, naming the target repository and why.
- It creates each new finding as an issue with the run's title and body,
  followed by the run's filing citation and writer run lines, labelled with
  the target's triage state. A filed finding starts triage in its repository
  through the [filing-run check](factory-configuration.md#handoffs).
- It posts each recurrence as one comment, unchanged, on the existing issue.
  A number that names a pull request or no issue leaves it unlinked.
- It edits nothing it posts. A refusal the platform would repeat leaves the
  entry not filed, with the refusal. Any other failure, a target whose
  [GitHub quota is held](#github-quota-holds), or one whose configuration no
  pass has read since the host started leaves the result's comment unposted,
  and a later pass continues from the entry that failed.

The host records each write before and after it makes it, so a restart never
files twice: a retried create first looks for the issue the lost write may
have left, and a retried comment for the posted text. The result's comment
then shows its body followed by a table with one row per finding: the filed
issue, the linked issue and its comment, the target and reason of one not
filed, or why an entry was invalid. The factory still posts nothing on pull
requests.

## Run comments

### Consolidated comments and rollout

The host supports one ordinary record per pass through triage, implementation,
review and merge. The current action shows the recipient, question and answer
path. Collapsed phase sections keep the full ordinary result bodies as literal
text and record holds. Stops, resumes, review hand-backs and restarts keep
editing that comment. A pass after terminal failure starts a new comment.

Placement is fixed when each result first publishes. If the complete comment
with a new result would exceed 65,536 characters, the factory publishes that
result through the legacy result writer and links it from the phase. It keeps
already-inline results where they were published. If the complete linked form
also exceeds the limit, publication enters a hold and retries the retained
result. The process log names this hold. Keep the saved placement and the run
record across recovery. [The result reader](terminal-results.md) observes both
placements through its version 1 interface.

The selected prepared Agent Brief, the configured validator's notice, the
factory's Accept-mode attestation and exact-body publication proof stay
separate because trust checks authenticate their author, identity or unedited
revision. The run comment links these records. Ready-label events, pull request
reviews, threads and check outcomes keep their existing authority.

Set the optional host setting `actionRequestJournalConsumed` to `true` only
when a staffed consumer is handling the [action-request journal](#action-request-journal)
and all repositories using the consolidated route have compatible installed
rules. Omission or `false` keeps the legacy comment route and separate fresh
owner and maintainer action comments. Repositories with custom `comments.run`
or `comments.action` templates keep the legacy route, with the same `{result}`
and phase and action `{link}` inputs. A verified human reporter still gets one
fresh pointer per request and replies on the issue through the existing route.

Existing hosts and installed rules can continue together. Upgrade the host
with the switch off while compatible installed rules and consumers are being
verified. Before wider activation, adopt the capacity follow-up under
[Repo Canon #1345](https://github.com/lutzseverino/repo-canon/issues/1345),
deploy the staffed consumer with its own checkpoint and complete the
[controlled pilot in #332](https://github.com/lutzseverino/scriptorium/issues/332).
The pilot covers a real staffed handoff, a fresh reporter pointer and reply,
an edit with unchanged labels, restart and delivery deduplication, and an
actual overflow publication. Activate the switch for the pilot within that
scope. Deployments without a verified staffed route keep the legacy default.
The source merge and fixture tests supply no live pilot evidence.

### Run comment layout

Each pass through the pipeline has one run comment on its issue, or on the
pull request of an independent review, from its first launch, triage or
implement on readiness, to merge or failure. Every run kind, stop and resume
of the pass edits the same comment in place, as
[ADR 0008](../adr/0008-split-work-into-run-kinds-handed-off-by-the-host.md)
records. By default it holds four parts, with status markers from the
installed comment rules'
[Status markers](https://github.com/lutzseverino/scriptorium/blob/main/.repo-standards/rules/comments.md#status-markers)
and no checkboxes:

- a lead line, a heading with the pass's marker and state, such as
  `### 🔄 Implementing`, and for a paused pass its cause and, when it has
  one, its reset, such as `### ⏸️ Paused: usage limit, resumes at 18:00Z`
  or `### ⏸️ Paused: pause threshold`, and when a person must act, who, such
  as `### 👤 Waiting for an answer · @octocat must act`;
- a pipeline line of each phase's marker and name, such as
  `✅ Triage → 🔄 Implement → ⬜ Review → ⬜ Merge`;
- an outcome line for each phase with a run result or a reason, such as
  `**Triage:** <summary> · [result](<link>)`, with the lead line of its
  latest result and a link to it, rather than a copy. The summary removes
  heading markers and paired bold, italic and strikethrough delimiters outside
  code spans and URLs (link destinations and titles, autolinks and bare URLs).
  Each remaining unescaped backtick, asterisk, underscore or tilde gets a
  backslash; a final backslash that escapes nothing is doubled. Existing
  escapes, code spans and URLs stay as written. After escaping, it is cut to
  100 characters with an ellipsis only when needed. A code span, link, image,
  autolink, bare URL or escape sequence that the cut would split is dropped
  whole, with the ellipsis right after the preceding text. Saved summaries
  follow this rule on their next write too. For a saved summary ending in `…`,
  repair also removes emphasis openers whose closers were cut off and drops
  any partial span at its end. Rewriting a normalized summary leaves it
  unchanged. A phase whose
  result was linked before the comment kept lead lines reads it from that result's
  comment;
- a `<sub>` footer with the latest written phase's run facts: its provider,
  model and effort, the chosen model and reason when it ran as a stand-in,
  its attempt and review round, and the time of the comment's latest change.

A failed pass adds a `> [!CAUTION]` alert with the failure. When a person
must act, an `> [!IMPORTANT]` alert follows with their mention and the lead
line of the stopped or failed phase's latest run result, when it left one,
such as
`> @octocat: Should the client call v2?`. The factory mentions the issue's
author for a reporter stop and, for a stop in the grill or owner state, a
failure or a gate, the
[`comments.mention`](factory-configuration.md#comment-templates) logins or,
by default, the repository's owner when that owner is a user. A pass where
nobody must act, a stop in the triage state, a carried stop, and a person the
factory cannot name, such as an organization owner, get no mention and no
alert. Triage shows once
it ran in the pass, and Review once the repository turns review on. A phase
that starts, and a merge, finishes an earlier phase left running, paused or
stopped; a review whose round handed the pull request back shows 🔁 while
implement continues. A failure after its pull request closed or merged
without closing the issue is the merge's. A merge relaunch shows `Merging`
while it runs and `Awaiting merge` once it is done.

The comment's last line is its marker,
`<!-- scriptorium:run {…} -->`, whose JSON holds each phase's facts,
including its latest result's lead line, the time the comment last changed,
whether the pass has ended and, after a stop releases the claim, its continuation:
the PRs and review the answered stop resumes on. The factory reads the
marker back on every write, so what the issue was told survives host
restarts without host state; it trusts only a comment its bot account posted.
A write after the pass merged or failed starts the next pass's comment, so a
retry after a failure, once its failed label is removed, starts a new one.

Progress writes, at each launch, pause and wait for merge, are
best-effort: a failed one is logged and the next write carries the state on.
A posted result's report write, a pass's final write at merge or failure,
a stop's continuation and every action are required: the decision fails and retries on a later pass, and a
retry finds the same comment and posts no action twice. A write that changes
nothing keeps its update time, so an unchanged comment is not edited.

The host reads the issue's current stop, readiness and native blocker facts
when it writes a stopped phase. It checks again before posting an action or
recording an action request. A later pass refreshes the phase even when the
work cannot launch. While answered work waits to resume, the phase shows
`Paused` and names a current blocker or hold when present. Its continuation
still points to the same work and pull requests.

An issue-local failure in a standalone result post or its terminal report
write stays with the run. The host logs the issue and error once per pass.
The run keeps its publication progress, stays claimed and waits for publication
without settling or relaunching. The repository's other endings publish and
settle, and its other issues can launch in the same pass. A later pass,
including after a restart, resumes publication. It reuses any standalone result
comment that already landed and retries the report write alone if the post
finished. A rate-limited refusal places the repository's
[quota hold](#github-quota-holds). An unauthenticated or forbidden refusal fails
the repository's platform reads for the pass.

A retained triage publication waiting for the validator appears in
`status.json` under the repository's `held` issues and in `unresolvedRuns`
with phase `exited`. The wait starts when publication first encounters the
hold and keeps that start across passes and restarts. If the publication
still waits beyond the shared 60-minute bound, the host applies the configured
owner state, posts one hold comment with the notice or reason and the required
repair, and releases `factory:running`. The run comment shows that the issue
is waiting for an answer, and ordinary owner waits include the issue.

Repair the reason named in the hold comment. The host checks again on later
passes and continues the same publication when its prerequisites are met. It
resolves the hold comment and clears the owner state it applied. Repositories
without an owner label keep the publication wait in its retained status.

The result report retains terminal identities for the supported
[`results` command](terminal-results.md). When triage publication stops after
the validator selects another source, the report records a distinct `stop`
and withdraws the brief's `done` identity. Both identities survive a report
write failure and host restart; publication completes only after that required
report write succeeds.

An action comment is posted fresh, once per occasion, only when a person must
act: when a run's stop leaves the issue in the reporter, grill or owner state,
or in the triage state alone with no new trusted triage trigger, when review
stops at a gate, and when the run fails. It is one line: a marker, ❌ for a
failure and 👤 otherwise, then whoever must act and the stopped or failed
phase's run result lead line in bold, such as
`👤 **@octocat, Should the client call v2?**`, when the factory can name them,
then the label to act on and a link to the run comment. It mentions whoever
the run comment mentions; a triage-state stop mentions nobody. A stop's
action also names the states that
[answer](factory-configuration.md#answers) it. A failed triage run's action,
and a triage-state stop's, names the triage label's new application, since
the run consumed its trigger. Its
marker line names the run comment and the occasion, which makes a retried or
re-observed occasion find it. A version 2 stop under the needs-input label
gets no action comment: its agent asked on the issue itself. A pause, a
resume and a pull request awaiting merge edit only the run comment.

A parent whose sub-issues closed gets the close comment, posted fresh before
it closes. Hold comments stay separate, since holds precede claims. Every
comment's wording comes from the
[comment templates](factory-configuration.md#comment-templates).

## Redaction

The factory replaces with `<REDACTED>` every token the token command printed
during the process's lifetime, including replaced ones, every attachment-upload
token read from its configured source, and every provider
credential value a launch delivered: the Claude Code token, and the Codex
login's API key and tokens. It redacts them from:

- the process log;
- each run's log, which it copies line by line from the raw log Sandcastle
  writes into the run's private directory, where a Codex run also records the
  message of each Codex `error` and `turn.failed` event as it arrives;
- the status file's reasons.

A restarted process redacts the tokens it printed itself; the earlier
process redacted its own logs as it wrote them.

## State directory

The process owns everything under `stateDirectory`. The two
[action-request journal](#action-request-journal) files stay together across
restart, separately from the operational event stream.

| Path                                                | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status.json`                                       | The status file.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `events.jsonl`                                      | The append-only [operational event stream](#operational-events) for external delivery.                                                                                                                                                                                                                                                                                                                                                            |
| `events-state.json`                                 | The process-owned event checkpoint and pending append, including its related usage or owner policy write. Keep it with the event stream across restarts.                                                                                                                                                                                                                                                                                          |
| `action-requests.jsonl`                             | The append-only [action-request journal](#action-request-journal) for a staffed consumer.                                                                                                                                                                                                                                                                                                                                                         |
| `action-requests-state.json`                        | The process-owned journal checkpoint and pending append. Keep it with the journal across restarts.                                                                                                                                                                                                                                                                                                                                                |
| `repositories/<owner>/<name>/clone/`                | The shared clone. Each pass resets it to the remote's default branch; sandboxes never mount it.                                                                                                                                                                                                                                                                                                                                                   |
| `repositories/<owner>/<name>/clone/.sandcastle/`    | Legacy Sandcastle linked worktrees kept after upgrade for inspection; first-launch recovery copies their work into run clones and leaves them untouched.                                                                                                                                                                                                                                                                                          |
| `repositories/<owner>/<name>/run-clones/issue-<n>/` | The claim's private run clone, made with `git clone --no-hardlinks`, without alternates or shared objects. The sandbox works directly in this clone on `factory/issue-<n>` using Sandcastle's `head` strategy.                                                                                                                                                                                                                                    |
| `repositories/<owner>/<name>/logs/`                 | Each run's redacted log, `issue-<n>-attempt-<a>.log`.                                                                                                                                                                                                                                                                                                                                                                                             |
| `usage.json`                                        | Each provider's last good usage reading with when it was read, its reset and every window the provider reported, the earliest time the provider may be read again, its latest safe usage failure and observation time, and its usage hold with when it began and ends. It holds no credential or provider answer.                                                                                                                                 |
| `quota.json`                                        | Each repository quota hold with its observation time and reset deadline. Held repositories make no further reads before that deadline, including after a restart.                                                                                                                                                                                                                                                                                 |
| `owner.json`                                        | Each provider's [owner hold](#owner-holds-and-resume) with when it was set and the usage that set it, its reserve raise with its threshold, start and reset, whether it is draining, and the resume requests already applied whose files remain.                                                                                                                                                                                                  |
| `requests/`                                         | The resume requests the `resume` command queued and the running factory has not yet applied, one JSON file each, named by when it was queued.                                                                                                                                                                                                                                                                                                     |
| `repositories/<owner>/<name>/runs/`                 | Each run's record, `issue-<n>-attempt-<a>.json`: its repository configuration, provider, model, effort, attempt, start, log, base commit, whether it exited or was interrupted, the pause a stop at the pause threshold fixed, its pause's cause, reset, time and deadline, its run result as read and whether its comment and labels landed, and whether the host settled it. What the issue was told lives in its [run comment](#run-comments). |
| `repositories/<owner>/<name>/sandboxes/`            | The private directories of runs whose agents are still running: each run's token directory, result directory and raw log.                                                                                                                                                                                                                                                                                                                         |
| `repositories/<owner>/<name>/runner/`               | A [runner](#runner-event-delivery) repository's `state.json`, holding its delivery cursor, its stored comment copies, its pull request heads and its pending deliveries, with the pinned default-branch checkouts, head checkouts and inputs its deliveries use. A repository that stops naming the host loses it.                                                                                                                                |

Scriptorium v4 reads no `repositories/<owner>/<name>/claims/` directory, which
earlier releases kept for awaiting-merge notices and stop continuations, and an
operator can delete it. A stop an earlier release recorded there resumes as a
fresh attempt on the issue's branch.

Sandbox images live in the host's Docker daemon, tagged as the
[sandbox image contract](sandbox-image.md) describes. The repository's
`.scriptorium/Dockerfile` is read from the clone on every pass.

## Run outcomes

Ended runs and orphaned claims use the same table, in order. Its first input is the run's [result](#run-results);
the platform and the run's branch decide the rest, and every ending without a
valid result that did not exit by itself: an orphaned claim, a run the factory
found orphaned on a restart or a timed-out run, and a record from before run
results. That fallback keeps
recovery evidence and the claim's continuation; it never turns a run that
exited by itself without a valid result into a success. Pull requests come
from the issue's closing references and its `factory/issue-<n>` branch. A
closed issue settles as done first. For an open issue, a merged PR's actual
closing-reference evidence determines completion. A stop, a question waiting
on an answer or carried by another record, takes precedence over an unmerged
PR, even after timeout or orphaning: version 2's configured needs-input label,
or in version 3 any of the configured triage, reporter, grill, owner and
carried states.

| First matching observation                                 | Run outcome    | Action                                                                                |
| ---------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------- |
| Issue closed                                               | Done           | Release the claim.                                                                    |
| A run that exited by itself without a valid result         | Failed         | Fail with the reason; retry an implement attempt 1 once.                              |
| A failed result                                            | Failed         | Fail with its reason; retry an implement attempt 1 once.                              |
| A stop result                                              | Stopped        | Release the claim once its state is applied, as for a stop label below.               |
| A triage run's done result                                 | Done           | Release the claim once its readiness and labels are applied.                          |
| Pull request merged with a closing reference to this issue | Done           | Close the issue and clear the claim's running, paused, needs-input and failed labels. |
| Pull request merged without a closing reference            | Failed, final  | Fail without retrying; the owner must decide whether the work finished the issue.     |
| A stop label present                                       | Stopped        | Release the claim and retain the existing work and PR context for resumption.         |
| Pull request open                                          | Awaiting merge | Show it on the run comment and keep the claim; assess a merge relaunch below.         |
| Unpushed commits under `unpushablePaths`                   | Failed, final  | Fail without retrying and name the paths.                                             |
| Anything else                                              | Failed         | Retry an implement attempt 1 once; fail attempt 2, a triage and a review run.         |

A triage run changes no code: its result decides it, and without one it ends
once its issue leaves the triage state, releasing its claim, and fails when it
ended with the issue still in triage. Every other done result leaves delivery
to the rows below it. With review on, a pull request left open hands off instead of awaiting
merge, as [run kinds](factory-configuration.md#handoffs) describe: an
implement run's PR starts review, and a review's PR left a draft starts a
hand-back to implement on the same PR, at most twice. A review that would
hand back a third time fails the issue because its rounds did not converge. A handed-off PR does not
await merge. A review that marked its PR ready and left it open
awaits merge like any other run.

An ended run awaiting merge shows it on the Merge line of its
[run comment](#run-comments), with why the run ended, and the factory retains
the claim without a live agent while it waits. The reason is the run result's,
or, without a result, what the factory observed: the time limit, or that no
factory run holds the claim. An eligible stale PR gets a merge relaunch as
described below. Otherwise the owner resolves the pull request by merging or
closing it; the factory keeps observing the outcome under the table above.
Merging does not always close the issue. Later polls and host restarts find
the comment already showing it and edit nothing, and a failed write retries
on a later pass. A failure, or a stop that waits on a person, also posts an
action comment.

The running label and an unsettled host run record are independent pickup
gates. Removing the running label alone leaves the host record holding the
issue, including after restart. Removing that label alone starts no new attempt
and does not authorize a merge relaunch.

The configured state labels have these meanings:

- `labels.running`: the factory holds the issue, including while awaiting merge.
- `labels.needsInput`: an owner question holds the work. Once answered, remove
  this label to resume the same work and PR, whether the PR is open or
  closed-unmerged. The run comment keeps the continuation across restarts and
  starts a fresh attempt 1 once the existing readiness, authorization, blockers,
  skip, repository, capacity and usage gates allow pickup. Its prompt directs
  the agent to preserve the PR, reviews, answers, handoff context and all local
  work, reopen the existing PR when needed, refresh the default branch, rebase
  or replay only this issue's changes and revalidate before delivery. It must
  never open a replacement PR; uncertain ownership requires an owner handoff.
- `labels.failed`: the run failed for good. Address its failure and remove the
  label to retry under the same pickup gates.
- `labels.paused`: provider usage paused the run; the factory resumes it
  automatically. Do not remove this label by hand.

These are configured strings, not fixed label names. Skipped work stays outside
factory pickup and follows its repository's designated merge handoff. A merged
branch-only PR is insufficient evidence to close an issue: only an actual
closing reference authorizes that completion.

Interrupted and [paused runs](#paused-runs) bypass the table and relaunch as
the same attempt. An orphaned claim with no interrupted or paused record uses
the table; an existing run record supplies its attempt number, and a claim
with no record counts as attempt 1. An issue carrying the configured running
or paused label that no run on the host holds is such a claim. Failing or
releasing a claim removes whichever of the two labels it carries, and a claim
kept awaiting merge or retried carries the running label. The run comment starts
no babysitting or retry attempt by itself and changes no outcome precedence.

### Merge relaunches

An optional [release hold](factory-configuration.md) makes merge relaunches wait
while another open PR carries `labels.releaseHold`, or the hold cannot be read.
It leaves implementation launches, retries and interrupted or paused runs
under their usual gates; a [factory hold](factory-configuration.md#factory-hold)
also holds those, and defers merges the same way. Release-held PRs resume after a successful clear read,
waiving only the behind requirement below. Sticky per-run evidence and the
release-held PR numbers persist in the run record; a merge run ended by a hold
does not consume its head. The issue's release-hold comment updates and resolves
in place across restarts.

Each pass assesses an ended run or orphaned claim awaiting merge for one
**merge relaunch** per PR head. Exactly one open, same-repository PR must be
owned by the run: its head branch is `factory/issue-<n>`, or its author matches
the factory identity successfully read through the supplied platform
connection. A closing reference alone, a person's unrelated PR, or an arbitrary
bot author grants no delivery ownership. If the identity read fails (including
an installation token's unsupported viewer read), only branch ownership counts;
the repository is neither paused nor failed for that failure.

The PR must target the refreshed remote default branch and be behind it:
`origin/HEAD` is not an ancestor of the PR head fetched by SHA into the clone.
Current-base PRs wait. Issues carrying the configured needs-input or failed
label and issues with a running sandbox get no merge relaunch. The configured
skip label reserves delivery for the orchestrating agent outside the factory,
so it also holds merge relaunches, including interrupted or paused delivery.
A failed label or an unresolved recorded model also holds that resumption.

A merge relaunch takes a provider cap slot and waits for the pause threshold
and for the repository to resume, as an interrupted run does. It keeps the
attempt, provider, model, effort and PR history of the run that opened the PR;
it consumes no retry. A label-only orphan uses its model label or the host's
default model, as pickup does. An unresolved model is logged and skipped.
The host persists consumed PR/head pairs before launch, across passes and
restarts. An unchanged consumed head stays awaiting merge. A new head is
assessed again: each advance of the default branch can earn another relaunch
when a head produced by previous recovery falls behind. The bound is per PR
head, not one recovery for the entire PR.

The merge-relaunch prompt identifies the same PR, head and current base, and
preserves dirty work, reviews and handoff context. The configured skill and
installed repository rules decide delivery, checks, review and merge
conditions. The prompt retains the delivery-push mechanism: fetch origin,
resolve its default branch, inspect outgoing history and diff, rebase or replay
only the issue's changes, and revalidate. Never merge the default branch into
the issue branch. Recovery-state instructions apply to restoring local state.

Repo Canon v0.19.1 has no branch-update recovery or final freshness guard: its
ruleset does not require strict check freshness. A default-branch advance
between the recovery push and merge can therefore still race, as on other
factory merges. Installing a Repo Canon release containing [#697](https://github.com/lutzseverino/repo-canon/pull/697)
freshness and branch-update recovery closes that window;
[#749](https://github.com/lutzseverino/repo-canon/pull/749) tightens freshness
confirmation. Code on Repo Canon main alone changes no installed adopter.

The relaunch ends through the same run-outcome table. Conflicts, failed
validation or checks, uncertain ownership and permission refusals require a
reasoned owner handoff with work preserved, without merging or switching
identity. The host observes Git ancestry and launches agents; delivery Git
operations and babysit remain the agent's responsibility. The existing
post-run restricted-path assessment keeps its role; no pre-push gate is added.

### External review of factory pull requests

On 2026-10-25 the owner accepted that Codex cannot be triggered by the
factory app, although a request from the owner's account works, and that no
settings fix is available. The [decision in issue #47](https://github.com/lutzseverino/scriptorium/issues/47#issuecomment-6400027564)
is to proceed with the factory's internal Standards and Spec reviews and no
external reviewer on its app-authored PRs. An owner can still manually request
Codex review. Runs use only their supplied credentials; they never switch to
the owner's account to trigger one.

The host adds unattended-execution, completion, supplied-credential and work
preservation context to every launch prompt, including retries and recovered
runs. It supplies observed holds as facts. It neither reads the repository's
external-review policy nor adds review or merge policy to the prompt. The
configured skill and installed repository guidance own that policy and its
request and wait workflow.

In this repository, `.github/factory-review-policy.json` contains version `1`
and the factory app's `author` login. The babysit request and wait commands
compare the PR's author with that login, accepting GitHub's REST
`<slug>[bot]` and CLI `app/<slug>` forms. Matching PRs get no external review
request or response/review wait on initial or later heads, including after
fixes, rebases and resumed runs. The separate
`.github/pull-request-reviewer.json` remains intact for owner-authored PRs.
Repositories without the app-author policy keep their configured reviewer
behavior for every PR.

Required checks and their waits, internal Standards and Spec reviews, merge
authorization and handling of review findings that actually arrive still
apply. The merge outcome comment records actual internal review outcomes and
states: "No external reviewer runs on app-authored PRs." Skipping external
review is neither a response timeout nor external approval.

### Delivery from the current default branch

Before every delivery push, including retries and recovered runs, the agent
refreshes the remote default branch and inspects both outgoing history and
the change against it. From the run's worktree:

```sh
git fetch --prune origin
git remote set-head origin --auto
git log --stat --patch -m origin/HEAD..HEAD
git diff --stat origin/HEAD...HEAD
git diff origin/HEAD...HEAD
```

Resolve the remote's default rather than assuming `main`. Review every
outgoing commit, including each merge parent's patch, for issue ownership.
A clean final workflow diff is insufficient: a workflow edit followed by its
revert, or an unrelated rewritten base commit, can still be outgoing history.
Keep intentional workflow edits visible; never strip them to make a push
succeed.

When the base has advanced, rebase the verified issue commits onto
`origin/HEAD`, or replay only those commits onto a new branch from it. Never
merge the default branch into the issue branch. Before changing history,
preserve the original head with a backup branch and retain staged, unstaged
and untracked work. For a verified issue-only dirty worktree, one option is
`git stash push --include-untracked`, record its object ID, and restore with
`git stash apply --index <saved-stash>` after rebase or selective replay. Keep
the backup and stash until the reconstruction and all worktree layers have
been verified. Preserve any additional ignored work separately. Recheck both
history and diff, review `git status` and the index, and rerun the repository's
required validation on the reconstructed change before publication.

Continue an existing PR and its review and handoff context where applicable;
reconstruction alone authorizes no force push or replacement PR. If ownership
is uncertain, an update or restoration conflicts, or publication needs an
owner decision, preserve the original work and ask under the repository's
owner-question rules. After a permission refusal, stop and hand off without
a second push, credential discovery or identity switch. Ask how to proceed
without assuming broader App permissions are necessary. A later owner request
can authorize reconstruction; the refusal itself cannot authorize a retry.

The shared clone's `updateClone()` refreshes its default branch before a
launch. A relaunch reuses the issue's run clone on its existing branch and
preserves its dirty working tree; that refresh does not update the issue
branch. Delivery Git operations belong to the implementation agent.
The host's history-aware restricted-path detection runs after an ended run or
claim, not as a pre-push gate. The exact Git operations behind the reported
[workflow-permission refusals in #49](https://github.com/lutzseverino/scriptorium/issues/49)
remain unverified. Local regression fixtures demonstrate rebase and selective
replay with an advanced default branch, hidden workflow history and preserved
dirty work; they do not reproduce a GitHub refusal or prove agent compliance.

### Foreground execution and incomplete runs

The factory adds an unattended execution contract to the configured prompt,
including retries. There is no interactive notification or resume loop:
validation must finish in the foreground and its exit status must be checked
before delivery. Shell detachment (`&`, `nohup`, `disown`) cannot keep work
running after the sandbox closes. A command timeout must be resolved as a
failure; it never counts as passing validation.

Claude launches with `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, both in the
provider environment and in CLI `--settings`. The CLI settings override
conflicting user and project `env` settings; managed settings remain owned by
the factory image. This removes explicit background tools and automatic
backgrounding. Claude's default Bash timeout is 30 minutes, capped by the
host's `timeLimitMinutes`; its maximum Bash timeout is that host limit.
Commands must still fit the run's remaining time, and the host can stop the
whole run sooner. Codex keeps its existing command timeout behavior.

The prompt requests `<promise>COMPLETE</promise>` only after the requested
delivery or explicit owner handoff is recorded, matching the launcher's
completion signal. A signal ends loop control and proves no GitHub outcome.
The table above still applies: a signal without delivery or a valid run result
fails, while a valid PR or owner handoff remains valid without a signal. Runs use one Sandcastle
iteration; another iteration would launch a fresh invocation.

When a run returns without the signal, the process log gives a diagnostic
and recovery identities. Its run record holds `launchResult`: the returned
branch, completion signal, preserved worktree path, and captured session ID
and session file path when available. Raw output and resume functions are
excluded. The host also inspects local Git state into `recovery`, containing
the branch, its commit (`head`), and any registered worktree. This inspection
also covers launcher errors that return no metadata. A recovery-inspection
failure is reported; keep the clone for inspection.

Each sandbox mounts only its run clone's working tree and Git directory.
Temporary `git worktree add`, `remove` and `prune` operations touch that clone
alone. Its `origin` names the upstream repository, so fetches and delivery
never write through the shared clone.

The host treats a run clone's Git directory as untrusted, since its sandbox can
write it. Every Git process the host starts, including Sandcastle's own calls
in the run clone and those of [runner](#runner-event-delivery) entry points,
carries command-line settings in its environment. Hooks are disabled.
`core.fsmonitor`, `core.sshCommand`, `core.askPass`,
`core.alternateRefsCommand` and credential helpers are ignored. Automatic
maintenance never starts, since its `gc` would run a clone's
`gc.recentObjectsHook`, so Git no longer compacts the host's clones on its own.
`GIT_ALLOW_PROTOCOL` allows the HTTPS transport alone. A remote the sandbox
repoints, gives a `vcs` helper or rewrites with `insteadOf` therefore cannot
run an upload-pack command or remote helper on the host, whatever protocol
policy the clone configures. The host still reaches GitHub over HTTPS; only its
copies of the shared clone, into a new run clone or a
[runner](#runner-event-delivery) checkout, allow the local `file` transport.
Sandboxes receive none of these settings.

Committed work remains on `factory/issue-<n>`. The host reuses the same run
clone on retries, paused and interrupted relaunches, and review handoffs,
including staged, unstaged and untracked changes, without resetting them.
Before each launch the host reads
the preserved state again and tells the agent to continue from it and revalidate
before publication, following the [delivery procedure](#delivery-from-the-current-default-branch).
Continuing preserves work and existing PR, review and handoff context; it does
not require retaining unrelated history or override an owner's explicit
request to reconstruct the issue's changes on a current base. Recovery
performs no push or PR creation and grants no
readiness. Pauses and interruptions retain their existing relaunch rules.

On the first launch after upgrading from linked worktrees, the host copies
that issue's preserved branch, working files and staging index from the shared
clone into its new run clone. The legacy checkout remains untouched for
inspection; subsequent launches use only the run clone.

The run clone belongs to the issue's claim. Retries, attempts, implement and
review runs, pauses, interruptions, failures and owner stops reuse it, keeping
committed, staged, unstaged and untracked work while the issue remains open.
A completed claim removes its clone. Each successful host pass also removes
retained clones whose issue is closed or no longer open (deleted or
transferred), even after a failure or owner stop left no live run record, and
after host restart. Removal always waits for any sandbox still running in the
clone to exit. Failed or inconclusive platform reads keep the clone.

An interrupted clone creation can leave a temporary `issue-<n>-<suffix>/`
directory; the next launch of that claim removes it, as does a host pass that
observes the issue closed or no longer open. A leftover `issue-<n>/` directory
without its Git directory is replaced on that launch. Removal first moves the
clone into such a temporary directory, so an interrupted or failed removal
never leaves a partial clone for a launch to reuse. A failed removal is
reported, and each later successful host pass retries it.
Legacy `clone/.sandcastle/` worktrees stay untouched after their first-launch
copy, so upgraded hosts retain them for inspection.

For manual recovery after a final failure, retain
`repositories/<owner>/<name>/run-clones/issue-<n>/`. Inspect the run record and
that clone's branch commits and `git status`, including its index and
untracked files. Continue in that clone, or let the factory reuse it after
removing the failed label when the failure has been addressed. Revalidate the
recovered work before delivering it. An owner-directed reconstruction follows
the same preservation and history checks above, handing back preserved work
when ownership is uncertain or conflicts arise. Do not remove the run clone
while it holds work you need. A captured session is diagnostic context; the
factory does not resume a live session or a background process.

## Paused runs

A paused run is one whose agent exited on its provider's usage limit, one
the factory stopped at its provider's [pause threshold](#usage-thresholds),
or a non-`done` run ending during its repository's
[GitHub quota hold](#github-quota-holds). A genuine permission refusal still
stops for the owner even beside exhausted quota. The run-result format stays
unchanged; the host detects the exhausted quota itself.

For provider pauses, when the agent exits, the run's provider
adapter reads the end of the run's raw log before its private directory is
removed, and recognizes the provider's own limit error there: Claude Code's
session, weekly or usage limit message, or Codex's usage-limit error. The
model's prose and a high usage read after the exit don't count. When the error
states a reset, such as `resets 12:50pm (UTC)`, the factory keeps it as
written.

A run that exits on its limit pauses when its agent exits. A run stopped at
the pause threshold pauses when the pass that stops it begins, keeping the
reset the reading reported, and it pauses for that cause however its agent
then exits, even on its usage limit. A run that exited before the stop settles
as it ended. A later pass that repeats the stop changes nothing.

The factory fixes the pause's deadline as the run pauses, once. A reset stated
as a UTC time of day, such as `5:50pm (UTC)` or `17:50 (UTC)`, is its first
occurrence at or after the pause, so a run that paused at 15:03 UTC on October
14 has a deadline of 17:50 UTC that day, however late a pass or restart looks
at it. A reset a usage reading reported is that time. Any other reset, or
none, gives the longest hold, 24 hours after the pause, which also caps a
dated reset.

A paused run bypasses the run outcome table, whether its pull request is open,
it has none, or the factory stopped it at the time limit. It is not a failure:
it spends no attempt or retry and takes no provider cap slot. The factory
replaces the issue's running label with the configured paused label and shows
the pause on its phase's line of the [run comment](#run-comments): the cause,
`usage limit`, `pause threshold` or `GitHub rate limit`, the reset when known, and the run's model
and attempt. It asks nobody to act, since the factory resumes the run by
itself, and contains no log output. The paused label records that the issue
was told, so later passes and restarts don't repeat it.

The run relaunches like an [interrupted run](#restarts): as the same attempt,
with the same model, effort, prompt, retry context and log, on its
`factory/issue-<n>` branch, so an agent that was babysitting a pull request
resumes on it. A run paused for a GitHub rate limit waits for its
repository's quota deadline; unknown provider usage adds no wait, while a provider usage hold or
high reading still applies. At most three same-attempt relaunches are allowed
for a GitHub rate limit; the next such ending is an ordinary failure through
the existing outcome and retry rules. The counter survives restarts and
other interruptions. Unlike an interrupted run, a provider pause holds it:

- Usage at or above either threshold, read or kept by a usage hold, holds it,
  before and after its deadline.
- Usage read since the pause and below every threshold relaunches it at once.
- Unknown usage, or a reading from before the pause, holds it until its
  deadline and no longer. A new claim is not held by unknown usage without a
  usage hold; a paused run is, because its pause shows that the provider ran
  out, but only until the deadline, so a provider whose usage stays unreadable
  cannot hold it forever.
- With neither threshold set, a reading releases nothing, and it relaunches at
  its deadline.
- An owner hold or a reserve raise neither holds nor releases it.

The deadline bounds only the hold caused by unknown usage. A usable high
reading or a usage hold still holds it after the deadline; the deadline
promises no launch despite capacity or repository holds and sets no spending
quota.

It also waits for its provider's cap and for its repository to resume, however
long those take. Before it launches, the factory swaps the paused label back for the
running label; if that write fails, the run does not launch that pass.
Resuming shows the run running again on the same run comment. A relaunch that
hits a provider limit again pauses again, edited onto that comment, with no
cap on provider pauses.

While a run is paused, its claim is released, and both labels removed, once
its issue closes or carries the configured needs-input label. An open issue
carrying the paused label is never picked up as a fresh attempt.

### GitHub quota holds

At every run exit and when a host platform read fails with Postern
`rateLimited`, the host probes `/rate_limit` for each served GitHub repository
with that repository's own token. It holds claims and launches in every
repository whose core or GraphQL quota is exhausted before admitting more
work. Repositories sharing quota therefore hold together without an
installation setting; repositories with quota remaining keep working.

Each repository keeps its own deadline: the retry time a refused request
stated in its `Retry-After` or rate-limit reset header, otherwise the latest
reset `/rate_limit` reports for an exhausted quota, otherwise 15 minutes after
observation. The headers on `/rate_limit`'s own answer describe the core quota
only, so they set no deadline. No repository
read, including another quota probe, runs there before its deadline. At the
deadline the host probes again before polling or launching; continued
exhaustion starts another hold. Holds persist in `quota.json` across restarts.

A held repository is a [repository pause](#repository-pauses) with the `host`
cause and the reason `GitHub rate limit; quota held until <deadline>`. Its
passes therefore show as failing in [health](#health), with `failingSince` and
`failure` set, until the quota resets and a pass completes there again.

A run ending during a hold releases its sandbox slot. The host records its
pause before publishing any quota-related owner stop, and writes its paused
label and run notice using cached comment facts without another read. If
GitHub refuses those writes, they wait until access resumes. The cause and
reset appear on the existing run comment, with no owner action requested.
This is the repository quota counterpart of the provider
[usage hold](#usage-thresholds), as [ADR 0013](../adr/0013-detect-github-quota-exhaustion-in-the-host.md)
amends ADR 0003; usage holds remain provider-only.

### GitHub quota accounting

The host log's `GitHub quota` lines account for GitHub HTTP calls made through
Postern with the host repository token. This covers REST and GraphQL, every
page of a paginated read, runner polling through Postern, and the existing
quota probes. Each polling pass and run-exit observation has its own `pass`
ID. For each repository the `pass-end` line reports `attempted` fetches and
`observed` HTTP responses, including error statuses. An observed count of zero
means the hook saw no HTTP responses for that repository in that pass. A
transport failure has no observed response. A pass that failed, was
interrupted, or contains an unfinished exchange is incomplete. A
`pass-start` with no matching `pass-end` also means the record is incomplete.

Each `exchange` line records available quota resource, remaining balance,
server reset, request ID, and the exact `graphqlCost` only if the existing
GraphQL response supplies `data.rateLimit.cost`. Missing facts are
`unavailable`. Remaining balances reflect the shared quota and can change
between two host requests as other consumers use it.
[GitHub GraphQL rate-limit reference](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)

In the existing `quota held until` line, `resource`, `reset`, and `requestId`
refer to the response that triggered the hold. A later probe can supply the
hold deadline under the existing fallback rules. Its headers do not fill in
missing facts about the triggering response.

Installation is `unavailable` on the host's token-only path, including after
refresh. The `postern-fetch-only` coverage field means host totals are partial:
Git subprocess traffic, runner entry-point traffic, provider traffic, and
requests made with separate user or attachment-upload credentials are outside
this observation. Redirects followed within fetch also make coverage
incomplete. Sandbox accounting is tracked in
[Scriptorium #376](https://github.com/lutzseverino/scriptorium/issues/376) and
updater accounting in [homelab #506](https://github.com/lutzseverino/homelab/issues/506).

### Usage reads

Each pass reads each configured provider's usage unless its read deadline
has not arrived. Claude Code's `/api/oauth/usage` is undocumented and
best-effort. The [documented long-lived token](https://code.claude.com/docs/en/authentication#generate-a-long-lived-token)
from `claude setup-token` supports model requests and launches, but should not
be expected to permit usage reads. Successful launches do not establish that
permission. HTTP 403 may mean the token lacks usage-read permission; the status
alone does not prove a scope error. HTTP 429 means the usage read was throttled,
which does not establish permission either. Backoff does not grant permission.

Codex usage reads require `codex` on the factory process's `PATH`. The factory
runs whichever executable that `PATH` resolves. When a Codex app-server refusal
reports an upstream HTTP response in the form `<METHOD> <URL> failed: <status>`,
the factory records `http:<status>` for a three-digit status from 100 to 599.
Other refusal wording, startup failures, timeouts and early closes are
`read-error`. The episode diagnostic includes the CLI version when the
initialization reply supplied a recognizable one. The factory uses the
existing initialization reply to learn the version.

The first unavailable read is written to the process log with the provider,
the numeric HTTP status or safe failure category, when it is next read, and
the effect on the usage thresholds. Repeated unchanged failures and cooldown
skips stay quiet, including after restart. A different status or failure
category produces an updated diagnostic. The next successful numeric reading
reports recovery once and rearms failure reporting; an answer without a usage
window is not recovery. Usage diagnostics and episode state contain only safe
details. The HTTP classification retains the numeric status, and the optional
version appears only in the log. URLs, credentials, raw RPC messages, response
bodies and the rest of the user-agent string stay private.

When a refusal carries `Retry-After`, as seconds from the answer or as an HTTP
date, the factory does not read that provider's usage again before then, and
reads it on the first pass at or after that time. Other providers are read
as usual meanwhile.
For HTTP 403, a missing, malformed or past header instead gives a one-hour
fallback; for HTTP 429 it gives a separate 20-minute fallback, each measured
from response receipt. Codex app-server refusals carry no `Retry-After` and use
these fallbacks for 403 and 429. Other failures retain normal next-pass polling
without a usable header. These deadlines apply per provider across every repository
and survive restarts. This waiting holds back only usage reads, never launches,
and never sets a usage hold's deadline.

The factory keeps each provider's last good reading with the time it was read
and its fullest window's reset, when the provider reports one, and uses it for
20 minutes from then: a failed or skipped read neither discards it nor makes
it younger. After that the usage is unknown, whether the reading was low or
high. A high reading has started a [usage hold](#usage-thresholds) by then,
which keeps it in force until the hold ends; without one, unknown usage
permits new claims without the usage thresholds. Provider concurrency caps,
run time limits, and the provider's actual limit still apply. A confirmed limit exit pauses its
run for the finite unknown-usage hold described in [Paused runs](#paused-runs):
the first reliably parsed UTC reset relative to the pause, capped at 24 hours,
or the 24-hour fallback. This does not cap repeated genuine pauses.
The readings, read deadlines, safe episode categories and usage holds are kept
in `usage.json`, so a restart preserves backoff and episode deduplication. Each
provider's `failureAt` is the ISO time of its latest failed observation,
including an answer without a usable window or a repeat of the same failure
category. A deferred read preserves that time. A successful numeric reading
clears it. Missing or invalid failure times load as `null`, preserving valid
readings, read deadlines and usage holds.

Replacing a credential takes effect at the next eligible usage probe without
restarting or deleting `usage.json`; it does not bypass an active refusal
backoff. Codex continues to use its host-renewed `auth.json` for both launches
and usage. Claude uses the separate copy below when configured; omitting it
keeps the existing best-effort setup-token usage read.

### Claude usage login

`providers.claude-code.credential` remains a plain setup-token file for
launches. `providers.claude-code.usageCredential` optionally names a separate
JSON copy of an interactive claude.ai login. The usage endpoint needs
`user:profile` permission; a setup token for model requests does not establish
that permission. The endpoint remains undocumented and best-effort even with
an interactive login.

The factory consumes this copy format (values below are examples):

```json
{
  "claudeAiOauth": {
    "accessToken": "<ACCESS_TOKEN>",
    "expiresAt": 1893456000000
  }
}
```

`accessToken` must be a non-empty string without whitespace. `expiresAt` is a
finite number of milliseconds since the Unix epoch, later than the current
host time. Preserve the expiry from the renewed login; do not invent a longer
lifetime. Extra metadata, such as `scopes`, is ignored. No refresh token is
required or used. Publish only the fields above so the factory has no refresh
authority.

The host owner provisions and renews it; for this service that is
`lutzseverino/homelab`'s responsibility:

1. As root, install Claude Code and complete its
   [interactive claude.ai login](https://code.claude.com/docs/en/authentication#log-in-to-claude-code)
   in a dedicated root-owned configuration directory, for example by running
   `CLAUDE_CONFIG_DIR=/root/.claude-factory-usage claude`. Keep the original
   login, including its refresh token, readable only by root. Do not give the
   factory access to that directory.
2. Arrange host-owned renewal before the access token expires. On Linux, the
   interactive login is in that directory's `.credentials.json`; export only
   `claudeAiOauth.accessToken` and `claudeAiOauth.expiresAt` from each renewed
   login into the copy above. Verify that the login has `user:profile`
   permission; local scope metadata alone does not prove endpoint access.
3. Publish the copy atomically at the configured absolute path, for example
   `/etc/factory/claude-usage.json`: write a temporary file in that directory,
   set its ownership and permissions, then rename it over the old copy. A
   root-owned file with mode `0640` and a group containing the factory's
   service user lets the factory read it without changing it. The service user
   also needs directory traversal permission. Keep the root login and refresh
   token out of this copy, its directory and the service's environment.
4. Set `usageCredential` in the host configuration when starting the factory.
   Later file replacements need no restart. The factory reads the copy only
   on the host for usage, never mounts it in a sandbox, and never renews it or
   substitutes it for the launch token.

A missing, unreadable, malformed or expired copy fails the usage read before
any endpoint request and never falls back to setup-token. It leaves usage
unknown once any recent cached reading expires, through the same bounded
unavailable/recovery reporting as other read failures. Launches still use the
setup token. An empty-window answer is also unknown, not recovery.

To troubleshoot, check the configured path, service-user access, JSON shape,
expiry, host clock and root renewer's operation without printing credentials.
For HTTP 403, check the interactive account and usage-read permission; for
HTTP 429, wait for the recorded read deadline. Renewing or replacing a copy
respects that deadline. Numeric recovery is reported on the next eligible
successful read. Tokens, raw errors and response bodies stay out of process
logs, status and usage records.

## Restarts

A restart, such as for a factory upgrade or a changed host configuration, never
spends a run's retry. On `SIGTERM` or `SIGINT` the process stops claiming and
launching, records each running run as interrupted, removes the sandbox
containers and the runs' private directories, and exits without waiting for the runs to finish. A run the
factory was stopping at the pause threshold is recorded as paused instead. On
startup, before it claims or launches anything, it removes every sandbox
container an earlier process left, then takes up the runs recorded as
interrupted or paused, and pauses a run an earlier process that ended without
the signal was stopping at the pause threshold. A paused run stays paused,
keeping its pause time and deadline, and its issue is told once in all. A paused run recorded by a factory release that kept no pause
time pauses at its recorded exit, or at its start when it has no exit, so its
deadline never counts from the restart and an overdue run relaunches without
changes to its record or labels.

An interrupted run launches again as the same attempt, with the same model,
prompt and log, continuing its `factory/issue-<n>` branch in its run clone,
and keeps its claim meanwhile. It takes its issue's turn in
the queue and waits for its provider's cap, its provider's pause threshold and
for its repository to resume; the drain threshold does not hold it. It continues as it would have without the restart, so a
readiness change or a new blocker does not hold it; it releases its claim
instead once its issue is closed or carries its configured needs-input label. Its time
limit starts again at the relaunch.

A sandbox container is any container from a factory sandbox image, which
carries the `factory.agent.identity` label, so a host runs one factory process
and starts no other containers from those images.

## Sandbox image retention

Each repository's sandbox image is a pair: the agent image
`factory-sandbox:<hash>` and its toolchain image
`factory-sandbox:<hash>-toolchain`, named by the
[image tag](sandbox-image.md#image-tags-and-compatibility). A changed
`.scriptorium/Dockerfile` or agent layer builds a new pair and leaves the old one
obsolete. After each pass the factory removes its own obsolete pairs beyond
`imageRetention.obsoletePairs`, keeping the newest. A host that opts into the
[factory builder](#the-factory-builder) also has that builder's cache pruned
once it is at least `imageRetention.cacheMinimumAgeHours` old.

The factory keeps, whatever the allowance:

- every repository's current pair, which repositories with the same
  `.scriptorium/Dockerfile` share;
- a pair the image of a run that has not exited belongs to, even if its
  sandbox container does not exist yet;
- a pair whose image any container on the host uses, running or stopped,
  including an image a rebuild for a new UID and GID left untagged.

The allowance counts these kept obsolete pairs too, so when they reach it the
factory keeps them and no other obsolete pair: the host can hold more obsolete
pairs than `imageRetention.obsoletePairs` for as long as they are in use. A
pass removes nothing while any repository has no current image, because its
`.scriptorium/config.json` or `.scriptorium/Dockerfile` is unavailable, its image did
not build or it could not be read; that repository may still need any old
pair. The process log says once that retention waits and for which
repositories, and retention resumes on the first pass that prepares every
repository's image. A failed build therefore never costs the last usable
images.

Only the factory's own images are candidates:

- tags of the `factory-sandbox` repository that are exactly a 64-digit
  lowercase hexadecimal hash, alone or followed by `-toolchain`;
- the `factory-<owner>-<name>-<hash>:latest` images that factory releases from
  `lutzseverino/repo-canon` built, but only under the exact name such a release
  gave a repository the host configuration lists. Each counts as one pair, by
  its age.

Every other image stays, including other tags in `factory-sandbox`, lookalike
names, legacy images of repositories the host no longer lists, and untagged
images. The factory removes an image by its tag and never forces a removal, so
another tag on the same image keeps that image, and Docker refuses to remove an
image a container started meanwhile uses. It never runs Docker's image, system
or builder prune commands, which act on the whole host.

The factory never prunes the Docker daemon's own build cache or another
builder's: their records carry no owner, so nothing proves which cache is the
factory's.

Each removal, pruned cache, failed removal and failed inventory goes to the
process log. A failure never pauses a repository or fails a run: a removal
that fails leaves its pair in place, and an inventory that fails removes
nothing that pass.

### The factory builder

By default the Docker daemon's own builder builds sandbox images, as
`docker build` does: it reads base images the daemon already has, pulls the
others through the daemon's registry mirrors, and its build cache is the
operator's to manage, since the factory cannot tell its own cache from other
builds on the host.

With `"imageBuilder": "factory"`, the factory builds every sandbox image in its
own Buildx builder, `factory-sandbox`, which its first build creates with the
`docker-container` driver from the pinned `moby/buildkit` image. That needs
Docker's Buildx plugin. The builder's cache holds only the factory's builds,
so the factory prunes it by age after each pass and, when configured, toward its byte-size target. Base images in a
`.scriptorium/Dockerfile` are pulled by that builder, with the host user's Docker
login but without the daemon's registry mirrors, so a base image that exists
only in the local daemon does not build there. While its cache lasts, the
builder holds a second copy of the layers it built besides the images it loads
into Docker.

Either builder gives the same pair the same tag, so switching reuses the pairs
already built. Switching back to `daemon` stops the cache pruning; a factory
builder left from earlier stays, with its cache, until the operator removes it
with `docker buildx rm factory-sandbox`.

### Upgrading to retention

An existing host configuration needs no change, and its sandbox images still
build with the daemon's own builder: without `imageBuilder` and
`imageRetention`, the host keeps three obsolete pairs and prunes no build
cache. The first pass that prepares every repository's image after the
upgrade removes the obsolete pairs and served repositories' legacy images
beyond the allowance. Build cache stays in the Docker daemon's own builder,
mixed with other builds on the host, so the factory leaves it alone; whether
to prune it is the operator's choice.

## Image-build storage admission

Existing configurations keep their builder and need no migration. To enable
admission, identify the actual native local Docker content and snapshot stores,
including a separate containerd store when used. Verify their locations from the
host's daemon/containerd configuration and mount layout. Then set, for example:

```json
{
  "imageStorage": {
    "storePaths": ["/var/lib/containerd", "/var/lib/docker"],
    "reserveBytes": 16106127360,
    "resumeBytes": 18253611008
  }
}
```

These example paths must be replaced with this host's verified paths. A path is
an operator assertion about the store's backing filesystem, not an instruction
to discover or relocate a store. The checkout, process root and Docker data-root
alone do not identify every content/snapshot store. The host process needs to
see the same backing mounts as the native daemon. Docker Desktop/VM stores,
remote stores and unresolved mappings cannot be measured this way; leave the
policy disabled until a trustworthy native local mapping is available.
Loading an enabled `imageStorage` policy resolves every configured store and
cache path, checks that it is a directory and validates its local filesystem
reading. A missing, inaccessible, non-directory or unmeasurable path rejects the
configuration with its field, path and underlying error. This preflight uses the
loading process's effective identity and mount view; it runs no Docker command,
reclamation or admission-state write. Run deployment preflight as the actual
service identity with the service's mount visibility. An administrator's
successful parse does not prove that the service can access those paths.
A host wrapper's `check-config` calls the installed release's
`readHostConfiguration`; running that wrapper as another identity cannot
certify service access.

An explicitly configured readable parent or mount point can identify a store's
filesystem without traversing the private store directory. The host operator
must verify that it maps to every actual backing filesystem in the service's
mount view; a parent on a different mount measures the wrong filesystem.
Configure such a directory explicitly. The factory never climbs to an ancestor
or substitutes the process root when a configured child is inaccessible.

Enabled admission rejects non-Unix Docker endpoints and factory builders that
use a remote, different or multiple daemon endpoint. Missing, unreadable,
invalid or incomplete observations hold builds rather than fall back to a
measurement of the process filesystem.

For `imageBuilder: "factory"`, also set `imageStorage.cachePath` to an existing
directory on the verified backing filesystem of that builder's BuildKit volume.
When the builder has not yet been created, identify its future volume's backing
filesystem and use an existing directory there. Do not assume it shares the
image store. Store aliases on one device are measured as one filesystem, using
the lowest available reading; every distinct constrained filesystem must qualify.
`statfs` available blocks exclude space reserved from ordinary users.

The example uses a 15 GiB reserve and a configurable 2 GiB recovery margin
(resume at 17 GiB), as reviewed in issue #70. These are opt-in example values,
not global defaults. A byte is the configuration unit: 1 GB is 1,000,000,000
bytes; 1 GiB is 1,073,741,824 bytes. Choose both thresholds explicitly.

The host checks before a toolchain build, an agent-stage build, builder setup
and a factory bake. Below reserve it attempts only dedicated factory-cache
reclamation, then measures again. Daemon mode leaves all shared cache to the
host operator, even if an old factory builder exists. Existing image retention
still runs under its complete-current-image, reference and rollback protections;
a storage hold never relaxes those protections. No image pruning is attempted
as part of admission when the current image inventory is incomplete.

Once held, every constrained filesystem must reach `resumeBytes` on a fresh
reading. Equality at reserve admits an unheld build; equality at recovery
releases a held one. The hold survives host restarts in the private
`image-storage.json` record. Failure to record admission state also holds builds.
Existing-image reuse proceeds, and running work can finish. Storage pressure
alone consumes no attempt, changes no ticket readiness and creates no provider
usage hold, owner hold or paused run. Affected repositories wait for a later
pass to prepare their image.

A factory builder may additionally set `imageRetention.cacheMaximumBytes`,
with or without a filesystem reserve. Age pruning runs first. A separate
[Buildx prune](https://docs.docker.com/reference/cli/docker/buildx/prune/)
uses `--max-used-space` for the byte target; pressure also uses
`--min-free-space` at the recovery threshold, without an age filter, so recent
unused cache is expendable. Only `factory-sandbox` is selected. In-use cache
stays; failed pruning or reported cache remaining above the configured target
holds new builds. The post-prune check accepts Buildx JSON byte strings and unit-formatted
variants; the latter have the precision Buildx reports. Unsupported Buildx flags
or unreadable usage fail closed. A missing builder has no cache to prune.

The cache target and filesystem reserve are separate conditions. The host's
roughly 8 GB daemon GC target is host policy, not a factory-cache default.
Pruning a cache on another filesystem cannot recover an image store, and a
cache target cannot guarantee free space.

One host process serializes whole image preparations and cache maintenance;
each subsequent build measures again after the earlier operation completes.
This coordinates the factory's own work, not CI, external builders, other host
processes or growing running workloads. Those need host coordination and can
consume the reserve during an admitted build. Admission does not reserve bytes
or guarantee a build's peak disk requirement.

The private process log reports the hold. `status.json.imageStorage` exposes
`held`, `reason`, `observedAt`, the byte thresholds, each filesystem's identity,
configured paths and available bytes, and the reclamation pressure, freed-space
report and error. `held` includes configuration and measurement failures;
`reclamation.pressure` is true only after a fresh, valid observation below the
applicable reserve or recovery threshold. An unreadable path keeps admission
held, with the path and cause in `reason`, without implying storage pressure on
retries or after restart. Thresholds are null for a cache-target-only policy. These
diagnostics do not appear in the public provider event stream or issue comments.

## Repository pauses

A repository is paused for a pass, claiming and launching nothing there, when:

- its token command fails;
- its clone does not update;
- its `.scriptorium/config.json` is missing, unreadable or invalid, or its
  version 3 model policy is unreadable or invalid, or exists at both its
  current and previous paths;
- it has no `.scriptorium/Dockerfile`, its sandbox image does not build, or storage admission holds a new build;
- its configured state labels cannot be created;
- its [hosting platform](#hosting-platform) isn't served;
- its platform reads fail;
- its [GitHub quota is held](#github-quota-holds);
- an open issue or PR carries its [factory hold](factory-configuration.md#factory-hold)
  label, or that hold cannot be read. A merge relaunch whose target PR alone
  carries the label still launches.

The status file and the [`status` command's coverage](#coverage) record the
pause with its cause: `repository-input` for the repository's own inputs,
`host` for the token command, the clone, the platform, the state labels,
storage admission and a GitHub quota hold, and `factory-hold` for the factory
hold. When several conditions apply, the pass's final pause reason is the one
reported, and a factory hold never replaces a pass pause. Pause reasons name repository inputs
by their repository path, such as `.scriptorium/config.json`, never by the
host's clone path.

Its ended runs keep settling while its platform reads succeed, and the other
repositories continue. A repository pause is no [paused run](#paused-runs): it
never adds the paused label. Its reason appears in the process log and the
status file, and an actionable configuration hold gets a [hold comment](#hold-comments)
on affected issues when the host can read them using a valid configuration. A run whose sandbox is still running counts against its
provider's cap and time limit even while its repository can't be read. A
repository pause with a `repository-input` or `host` cause fails the pass for
[health](#health).

## Read-only launch budget

From the installed package directory, read the host configuration and its
operational observations without starting the factory:

```sh
node src/main.ts status /etc/factory/host.json
node src/main.ts status /etc/factory/host.json --json
node src/main.ts status /etc/factory/host.json --json --live-usage
```

Text and JSON expose the same provider facts, in configuration order, and the
same normalized model facts from the validated host configuration. The
configuration is validated before any usage read. By default the command reads
local observations only. `--live-usage` also attempts the configured providers'
existing usage reads, honoring persisted read backoff. A failed read or an
answer with no usage window preserves a cached reading only for the existing
20-minute freshness period, and preserves a usage hold until its existing
deadline. Errors use safe categories, never provider responses or credentials.
The live read uses only configured host usage credentials; it grants no token
permission to a sandbox.

Each provider's fresh reading lists every window the provider reports under
`usage.reading.windows`, each with its percentage `used`, its `reset` and its
length in `minutes`, either of which is `null` when the provider reports none.
Codex reports each window's length; Claude's five-hour and seven-day windows
take theirs from their names, and its model-specific windows are not read.
The drain and pause thresholds still read the fullest window. `spareUsage` is
`yes` while the longest window with a length and a reset is used less than the
percentage of it already elapsed and every shorter window is below the
configured drain threshold, and `no` otherwise, both with that `pace` window
and its `elapsed` percentage. It is `unknown` with the reason
`no-fresh-reading` or `no-pace-window` when there is no fresh reading or no
window with both a length and a reset.

The command does not run a daemon pass, reconcile state, claim work, launch a
sandbox, apply or queue a resume, or write the factory's state. It leaves owner
holds in force through low and unknown usage. Reserve expiry and effective
thresholds use the same rules as the host, projected without saving changes.
Queued resume requests remain unapplied. Codex's existing usage adapter may
make its temporary private credential copy and remove it after reading; the
configured credential and factory records remain unchanged.

### Forward recovery of retained exited work

After upgrading from v4.1.1 or earlier, which counted exited runs awaiting
publication or ending observation as running, normal passes and supported
restart recovery restore truthful sandbox capacity for existing retained exited
runs. No record edits or deletion, cap increases, force-cleared claims or
replacement attempts are needed. A repository that cannot be read still retains
its exited work; passes continue to write status and provider observations.
Running sandboxes in that repository continue to occupy capacity until their
agent exits.

Publication resumes from its saved checkpoint once the repository and validator
prerequisites recover, preserving the result, run identity, attempt and PR
ownership. Publication, readiness, review and final settlement keep their
existing gates. A missing ending is never evidence of a paused run. Slot
recovery is not completed PR delivery: an open PR can still await review or
merge while its exited run consumes no running capacity. An unreadable or
older status observation remains unavailable under the rules below; absence
of trustworthy counts never establishes free capacity.

### Implement capacity

The optional host configuration object `implement` accepts `total` and
`perRepository` independently. No numeric defaults are installed. Every implement
sandbox must fit its provider cap and each configured implement limit, including
initial attempts, retries, resumption, interruption recovery, review hand-backs
and merge delivery that runs implement. Admissions consume slots immediately
within the same pass, preserving the existing queue priority and other gates.
Triage and review consume provider slots but no implement slots.

All dimensions count the same factory-managed sandboxes whose agent has not
exited. A sandbox still stopping counts until its agent exits. Pending result
publication, ending observation, paused or interrupted records, and claims
awaiting merge take no slot after exit. A posted result or an open PR alone does not prove exit.
A later launch reacquires capacity.
These caps neither end running work nor change usage or owner holds.

The `capacity` field in status JSON extends the existing version 1 projection:

- `counting: "non-ended-runs"` identifies the shared run-exit boundary: the
  run's agent has not exited, independently of its derived ending or settlement.
- `observation` has the same provenance shape as provider observations. Counts
  come from `status.json.capacity.observedAt` and are always `last-observed`;
  missing, legacy, unreadable, future or inconsistent snapshots and pending
  operational transactions make them `unavailable`. A live usage read does not
  establish work counts. The event checkpoint has no capacity fallback.
- `host` and each entry of `repositories` contain `runKinds` (runs whose agent has not
  exited: `implement`, `triage` and `review` counts) and `implement` with `limit`,
  `running` and `free`. Repository entries also name `repository`.
- Limits come from the validated configuration read by the command. A `null`
  limit means unset, with `free: null`; with a limit, free is
  `max(0, limit - running)`. Zero free means exhausted. Unavailable observations
  have `runKinds: null`, `running: null` and `free: null`, retaining the configured
  limit. Text renders unset limits explicitly and observed unrestricted slots
  as `unlimited`.

The host's atomic status file carries the same capacity shape with concrete
counts and its original `observedAt`, before the command adds provenance.
Provider holds and usage facts remain independent of these free-slot counts.
This mechanism accounts only for factory-managed sandbox admission. Independent
hand launches cooperate with observations; there is no registration interface,
shared booking service or serialization across launchers. Numeric free capacity
is no reservation or launch grant.

Homeserver's chosen values (one implement per repository, two per host) belong
to the separate [homelab configuration rollout](https://github.com/lutzseverino/homelab/issues/367)
and its [granted live acceptance](https://github.com/lutzseverino/homelab/issues/368),
using the released configuration interface. This generic source change installs
neither those values nor that deployment; guidance rollout remains separate.

### Coverage

The `coverage` field in status JSON tells a hand launcher whether this host's
factory covers a repository's work, from the last pass's view of the
repository's own default branch:

```text
coverage.observation             same shape as capacity.observation: state (last-observed | unavailable),
                                 source "status.json", at, optional problem
coverage.repositories[]          one entry per repository the host configuration lists, in its order
  .repository                    "owner/name"
  .configuration                 null while the observation is unavailable; otherwise:
    .state                       valid | missing | unreadable | invalid | not-read
    .version                     2 or 3; only when valid
    .runKinds                    the enabled run kinds, ordered triage, implement, review; only when valid
                                 (version 2: ["implement"])
    .problem                     why the configuration is not valid; only when not valid
  .modelPolicy                   null while the observation is unavailable; otherwise:
    .state                       read | absent | rejected | not-read
    .path                        .scriptorium/model-policy.json or .github/factory-model-policy.json; only when read
    .problem                     why the policy was refused; only when rejected
  .paused                        null when the pass left no repository pause or factory hold
                                 (and while the observation is unavailable); otherwise:
    .cause                       factory-hold | repository-input | host
    .reason                      the pass's pause reason
```

- A repository the host configuration does not list is not served by this
  host.
- `configuration` is what the pass read from `.scriptorium/config.json`:
  `missing` when there is no such file, `unreadable` when it cannot be read,
  `invalid` when it is not JSON or fails its version's contract, including a
  version other than 2 or 3, and `not-read` when the token command or clone
  update failed first. A repository whose inputs are only in a legacy
  directory reads `missing`. The last valid configuration the factory keeps to
  settle existing runs is never reported as the current one.
- `runKinds` names only kinds from the closed set Scriptorium owns, never their
  skills or arguments.
- `modelPolicy` is where the pass read the [repository model
  policy](#repository-model-policy) from: `read` with the `path` it came from,
  `absent` when neither path exists and launches take the host's defaults,
  `rejected` when a present policy is unreadable or invalid or both paths
  exist, which also pauses the repository, and `not-read` for a version 2
  configuration or when the pass never reached the policy. A pass that cannot
  read the configuration but still settles runs with the last valid version 3
  configuration reads the policy too.
- `paused` is the repository pause or factory hold described under
  [Repository pauses](#repository-pauses), with the same reason as the status
  file. A `repository-input` or `host` pause claims and launches nothing that
  pass. A `factory-hold` holds ordinary pickup but keeps the existing
  exceptions for a run's own pull requests, including the held PR's own merge
  relaunch, so it does not assert that nothing launches. Provider usage and
  owner holds stay under `providers`, and paused runs are not reported here.

The factory covers a run kind's work in a repository only when all of these
hold:

- the repository is listed;
- the coverage observation is available;
- `configuration.state` is `valid` and lists that kind in `runKinds`;
- `paused` is `null`.

Coverage is always `last-observed`, at the status file's `updatedAt`; it is
never current. It is `unavailable`, with every entry's `configuration`,
`modelPolicy` and `paused` set to `null`, when the status file is missing, unreadable (including
for a user who cannot read the host's state directory), future-dated, written
by a release that does not record coverage, inconsistent, or lacks an entry for
a listed repository. Then `null` establishes nothing: neither coverage nor its
absence. A pending operational transaction concerns provider work counts and
leaves coverage available. The command reads coverage only from the status
file: it clones, fetches and reads no repository, runs no token command and
writes nothing. Text output shows each repository as
`<repository>: configuration=<JSON> modelPolicy=<JSON> paused=<JSON>`, with `paused=none` when
the observation is available and nothing pauses it, and `unavailable` values
otherwise, followed by `coverage observation=<JSON>`.

### Health

The `health` field in status JSON tells an orchestrating agent whether this
host's passes are working in each repository, which runs are still unresolved
past their time limit, and which issues wait on the owner:

```text
health.observation               same shape as capacity.observation: state (last-observed | unavailable),
                                 source "status.json", at (the status file's updatedAt), optional problem
health.repositories[]            one entry per repository the host configuration lists, in its order
  .repository                    "owner/name"
  .pass                          null while the observation is unavailable; otherwise:
    .failingSince                when the current unbroken run of failing passes began;
                                 null when the latest pass did not fail
    .failure                     the latest failing pass's reason; only while failing
    .lastPublication             { at, issue, runKind } of the last run result the host published
                                 in this repository; null when its records hold none
    .lastSettlement              { at, issue, runKind } of the last run the host settled
                                 in this repository; null when its records hold none
  .ownerWaits                    null while the observation is unavailable, when the repository's
                                 configuration names no owner label, or when the latest pass did not
                                 read its open issues; otherwise:
    .label                       the configured owner label, such as "state:owner"
    .issues[]                    { number, title, url } for each open issue carrying it, by number
health.overdueRuns               null while the observation is unavailable; otherwise every run
                                 still unresolved past its time limit, ordered by limitAt:
  []                             { repository, issue, runKind, startedAt, limitAt, phase, resultPosted }
    .phase                       running | stopping | exited
```

- **Failing pass.** A pass fails for a repository when it pauses the
  repository for a reason of its own, a `repository-input` or `host` cause
  under [Repository pauses](#repository-pauses), or when a decision it applies
  there fails, so the repository waits for the next pass. A factory hold alone,
  set or unreadable, is a person's pause and never fails a pass. A pass that
  completes for the repository ends the run of failures, and `failingSince`
  returns to `null`; a later failure starts a new one.
- **Failure reason.** `failure` is the failed decision's error as the process
  log reports it, or otherwise the pass's pause reason. It is
  [redacted](#redaction) and names repository inputs by their repository path,
  never by the host's clone path.
- **Last publication and settlement.** `lastPublication` is the last run result
  whose publication completed after its required report write succeeded,
  including a triage brief's publication or publication stop. Once the
  standalone result comment and labels land, the host keeps that comment's link
  in its run record, so a report retry does not post them again.
  `lastSettlement` is the last run the host stopped holding,
  including an attempt it retires to launch the next. The host keeps both, and
  `failingSince`, in the status file it writes, and takes them from there when
  it starts, so they survive a [restart](#restarts). A status file written by
  a release that records no health establishes nothing: those fields start at
  `null` and fill from the first pass that records them.
- **Owner waits.** The owner label is the one a version 3 configuration names
  for the `owner` label role; version 2 configurations and version 3
  configurations without that role report `null`. The pass uses its read of
  open issues and reflects owner labels it writes while reconciling publication.
  The list contains issues only.
- **Run phase.** `running`: the agent was launched and has not exited, and no
  stop was requested. `stopping`: a stop was requested, for the time limit,
  the pause threshold or otherwise, and the agent has not exited. `exited`: the
  agent exited and the run's ending is not yet resolved, for example while its
  result publication or ending observation is pending, including a
  publication a restart found pending; `resultPosted` says
  whether its result publication, including the required report write, has
  completed. A run whose ending is
  resolved never appears, whether done, awaiting merge, stopped, failed,
  paused or interrupted. Phases read the same exit fact as capacity counts.
- **Time limit.** `limitAt` is the run's start plus `timeLimitMinutes`. A run
  is past its limit when `limitAt` is at or before the command's `observedAt`,
  and runs at the same limit order by repository, then issue. Runs come from
  the last-observed status file, so a run listed while the process is down is
  still unresolved as far as the host's records show. Health adds no timeout and
  changes no stop.

Health is always `last-observed`, taken from the last pass's status file at
its `updatedAt`. It is `unavailable`, with every entry's `pass` and
`ownerWaits` and the whole `overdueRuns` set to `null`, under each condition
that makes [coverage](#coverage) unavailable, and when the status file was
written by a release that does not record health or its health facts are
inconsistent. Then `null` establishes nothing: no health, no failure, no empty
list. A pending operational transaction leaves health available. A pass that
ends before writing the status file leaves the previous file, whose age shows
in `observation.at`. The command reads health only from the status file: it
reads no repository, clone, token or run record, makes no platform call and
writes nothing. Text output shows each repository as
`<repository>: pass=<JSON> ownerWaits=<JSON>`, then `overdue runs=<count>`
with one indented `<repository>#<issue>: runKind=… phase=… startedAt=…
limitAt=… resultPosted=…` line per overdue run, then
`health observation=<JSON>`, with `unavailable` values while the observation is
unavailable.

### Observation provenance

There is no liveness or operational-observation timeout. Reading a file cannot
establish that a daemon is running or that its counts still describe running
sandboxes. Work counts are therefore always `last-observed`, with the original
provider observation time, including while the process is down. The newest
provider observation in `status.json` or the version 1 `events-state.json`
checkpoint supplies work facts. Missing, unreadable, legacy, future-dated,
duplicate or inconsistent count observations produce unavailable counts rather
than zeroes. An incomplete checkpoint transaction requires host recovery; the
command never replays it.

Separate `usage.json` and `owner.json` records supply usage and owner facts;
when those records have no provider observation, the operational snapshot can
supply explicitly last-observed facts instead. Each source's problem is named.
A successful live usage read makes only the usage observation `current`. It
cannot establish work counts or release an owner hold. A stale reading is
`unknown` after the existing freshness period even when its operational
snapshot is still available. Unknown usage without an active usage hold follows
the host's existing threshold behavior; this introduces no launch fallback.

The per-provider `observations` object has independent `work`, `usage` and
`owner` entries. Each has `state` (`current`, `last-observed`, or `unavailable`),
`source` (`status.json`, `events-state.json`, `usage.json`, `owner.json`, or
`provider`), `at` (ISO timestamp or `null`), and an optional safe `problem`.
For work and snapshot fallbacks, `at` is the provider observation time.
For cached usage without a reported failure, it is the reading time when
available. Separate owner records and usage records with neither a reading nor
a failure use the file modification time. A record's modification time
establishes no daemon liveness.

When status reports a usage failure, `problem` includes the safe category and
`at` dates the failed observation. Stored failures use `failureAt` and live
failures, including `no-window`, use the time of the live attempt. A live read
deferred by backoff shows the deadline and any stored safe category. Its `at`
is the stored failure time when known and `null` otherwise. Unknown stored
failure times also appear as `null` in offline status. Any last good reading
shown in `usage.reading` keeps its own time. Status leaves usage state on disk
untouched.

### JSON contract, version 1

The command's JSON document has `version: 1`, `observedAt` (when inspection
began), `capacity`, [`coverage`](#coverage), [`health`](#health), `models`,
[`modelAdvice`](#model-advice), [`narrowerModels`](#narrower-models),
`attachmentUploadCredential` and `providers`.
`attachmentUploadCredential` contains only `configured`, a boolean from the
host configuration, never a credential value or its source. Each
provider reuses the operational fields documented under
[Status file](#status-file), with the following additions and unavailable
representations. Its `observedAt` identifies the projection time, while the
`observations` entries identify the underlying evidence. Configured caps and
thresholds come from the configuration read for this command.

| Field                                     | Meaning                                                                                                                                                                                                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `counting`                                | `non-ended-runs`, identifying the shared run-exit boundary.                                                                                                                                                                                                              |
| `cap`                                     | The configured provider sandbox cap.                                                                                                                                                                                                                                     |
| `running`, `free`                         | Runs whose agent has not exited across all served repositories, and `max(0, cap - running)`, or `null` when work cannot be established.                                                                                                                                  |
| `paused`                                  | Last-observed paused work, including a sandbox stopping for a pause; `null` when unavailable.                                                                                                                                                                            |
| `retained`                                | Last-observed exited runs retained by the host, including unresolved endings, pending publication, paused and interrupted work and claims awaiting merge; `null` when unavailable. Paused work can be a subset of retained work.                                         |
| `claimsHeld`                              | Whether observed usage or owner control holds new claims; `null` when the observations cannot establish this.                                                                                                                                                            |
| `pausedRecoveryUsageHeld`                 | Whether usage holds paused-run recovery under the configured thresholds, without a reserve raise. Interrupted running-work recovery instead uses the pause threshold. Owner holds apply to new claims, not paused-run recovery. `null` means unavailable usage evidence. |
| `launchPermission`                        | Always `not-established`: this command grants no claim or continuation launch.                                                                                                                                                                                           |
| `pauseAtThreshold`, `drained`, `draining` | The operational facts, or `null` when required evidence is unavailable. `draining` means claims are held and last-observed running work remains.                                                                                                                         |
| `thresholds.effectiveDrainThreshold`      | The configured drain threshold with an applicable reserve raise, or `null` when disabled or owner control is unavailable; consult `observations.owner` to distinguish those cases.                                                                                       |
| `reason`                                  | The operational reason, or `unavailable` when observations cannot establish one.                                                                                                                                                                                         |
| `nextAction`                              | The operational advice, or `inspect-observations` when required facts are unavailable. This is advice about observed policy, never a launch grant.                                                                                                                       |
| `observations`                            | The independent provenance entries defined above.                                                                                                                                                                                                                        |

A `null` hold or reserve means no applicable hold or raise only when its
observation is available; with an unavailable observation it means no fact can
be established. `usage.state: "unknown"` does not mean zero usage. Independent
facts coexist: a provider can have positive `free` slots, paused work, both an
owner hold and a usage hold, and a reserve raise at the same time. The owner
hold takes reason precedence without hiding those other fields.

Ended runs, interrupted work awaiting relaunch, and retained claims awaiting
merge occupy no sandbox slot. A sandbox stopping at the pause threshold still
occupies a slot until its run ends. Counts describe factory-owned work;
independent hand-launched work is not registered by factory admission. A read
is neither an atomic slot reservation nor serialization between launchers.
Hand launchers cooperate with observed caps and holds, but must handle
unavailable or changed observations. Repository readiness, per-run pause
recovery and every other launch gate still apply even when `free` is positive
and an observed usage gate is clear.

The top-level `models` field (rendered as `models=<JSON>` in text) contains:

- `effort`: the required host-wide effort.
- `defaults`: normalized `default`, `retry`, `triage` and `review` selections,
  each with `provider`, `model` and resolved `effort`. Omitted per-kind defaults
  inherit the full `default` selection, including explicit effort.
- `catalog`: one entry per canonical `identity`, with `provider`, `model`,
  optional `guidance`, optional `effort` override, optional
  [`narrowerThan`](#stand-ins) list and `effectiveEffort` for a selection
  omitting effort. A default selection's explicit effort can differ
  from its catalog entry's effective effort.

Model facts come from the configuration validated for this command, rather
than the daemon's last pass; they do not assert daemon liveness or grant launch
permission. The status base and this model extension ship together in v4.0.0.
Hand launchers read this single projection for both budget and model facts.

Consumers should check `version`, inspect provenance and unavailable values,
and allow additive fields. Implement capacity and run-kind counts use the same
admission projection. This command does not read orchestration threads or
implement the downstream records view.

The top-level `credentials` field (rendered in text as `credentials health=…`,
with one line per provider and run kind) is the status file's
[credential health](#credential-health), as the last pass computed it. When
the command cannot read it from `status.json`, `credentials.health` is
`unknown`, `observedAt` is `null`, every fact is `unknown`, and `problems`
names why. The command reads no credential copy and adds no staleness limit of
its own.

### Model advice

`modelAdvice.admissions` shows the last pass's first launch or skip decision
for each evaluated issue or pull request. The factory evaluates repository policy,
the selection stage, issue labels, continuations, holds and capacity together,
using the pass's usage readings and time. Status reads the resulting decision
from `status.json`. Its `observation.at` is the pass time. A live usage refresh
updates provider observations and the partial pace comparison below. The
recorded admission decisions still describe their original pass.

Each entry identifies the `repository` and `issue`. A `launch` entry adds the
`actual` model and effort, its `selection`, `runKind` and `attempt`.
It describes admission's selection, before sandbox launch completes. A
`skip` entry gives the wait `reason` and the applicable named `hold` when
available. When selection reached a primary, `modelDecision` preserves its
source, actual model or wait, authorization, declined candidates and requested
diversity outcome. A repository hold can stop admission before selection
reaches a primary. A recorded relaunch can carry its earlier `modelDecision`
or `standIn` explanation. Older reviews can carry their outcome as
`diversity: "unavailable"`. Provider capacity, usage denials, and shared
implement capacity have distinct reasons. Repository-level pauses, including
GitHub quota holds, are shown in [coverage](#coverage) when the host could
not evaluate issues in that repository.

An empty list means the observed pass recorded no launch or skip entries
for the configured repositories. A missing, older or unusable record, or one
that predates a configured repository's first observed pass, leaves
`admissions` at `null` and the observation unavailable. The text shows the
observation followed by the recorded decisions. Both decision and provider
observations leave `launchPermission` at `not-established`.

### Narrower models

The top-level `narrowerModels` field lists each model the host declares
narrower than another, in catalog order. It compares pace for a hypothetical
host default using each provider's usage, usage and owner holds, reserve
raise, last-observed running work, cap and thresholds.
`modelAdvice.providerOnly` marks this view `partial` and names missing
context, including repository policy, stage and continuation, the issue
label, diversity and shared gates. A host that declares no pair has an empty
list and no pair text line. Each entry retains its `model`, `narrowerThan`
and `pick` fields:

| `pick.state`   | Fields and meaning                                                                                                                                                                                                                                        |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stand-in`     | `runs`, the broader model with its resolved effort; `reason`, `{ "kind": "spare usage", "used", "elapsed" }`; and `declined`, for any broader model tried before it. Historical output can carry `{ "kind": "chosen provider cannot launch", "reason" }`. |
| `chosen model` | `runs`, the narrower model with its resolved effort; `chosenCannotLaunch`, its observed provider gate reason or `null`; and `declined`, why each broader model did not qualify for pace.                                                                  |
| `unknown`      | `unavailable`, the facts this command cannot establish for a provider the step reads: `<provider> work`, `<provider> usage` or `<provider> owner control`. The command never guesses a pick from missing observations and never shows one as a stand-in.  |

Each `declined` entry names its `broader` model and its `kind`:
`cannot launch` with the gate's `reason`; `no spare usage` with that
provider's `spareUsage`, whose `unknown` state covers a stale or missing
reading; or `outside capabilities` with the resolver's `reason`. Text renders
one line per entry after `models=`:

```text
narrower codex/gpt-narrow: host-default pace candidate claude-code/claude-broad@xhigh; spare usage (30% used, 50% elapsed)
narrower codex/gpt-narrow: host-default pace keeps codex/gpt-narrow@high; claude-code/claude-broad has no spare usage (over-pace, 60% used, 50% elapsed)
narrower codex/gpt-narrow: host-default pace keeps codex/gpt-narrow@high; claude-code/claude-broad spare usage unknown (no-fresh-reading)
narrower codex/gpt-narrow: pick unknown; unavailable: codex work, claude-code work
```

Hand launchers establish their own model authority and applicable launch gates.
When the issue label pins the selected model, use that model when its gates
allow and wait when it is held.

Exit status is `0` for an observation (including unavailable facts), `1` for
invalid or unreadable host configuration, and `2` for malformed arguments.
Warnings and configuration errors go to stderr, leaving JSON stdout parseable.

## Live view

For a person watching the factory, for example in a terminal left open over
SSH, the `watch` command shows the same observations as a screen that redraws
itself:

```sh
node src/main.ts watch /etc/factory/host.json
```

It reads the host configuration once, then reads the observations `status`
reads every `pollSeconds`, the interval the factory's own passes use, until it
is interrupted. It never reads live usage and has no flags, setting or
environment variable of its own. Each frame shows:

- **Header:** when the latest pass wrote the status file, how old that
  observation is, and the refresh interval. An age beyond two intervals is
  highlighted, since the factory then has not written for a while.
- **Running:** each unresolved run under its repository, with its run kind,
  issue, provider, model and effort, a bar of its elapsed time against the time
  limit, and `OVERDUE` once it passes that limit. A stopping run is marked
  `stopping`, and an exited run whose result or ending is still pending shows
  as `publishing` or `settling`.
- **Ready queue:** per repository, how many ready issues the factory could pick
  up now, and the oldest one with how long it has waited since its ready label
  was last applied. The line below shows the host's implement cap when one is
  configured and says when it is full; a repository at its own implement cap
  says so.
- **Providers:** running against cap, a usage bar marked at the drain and pause
  thresholds (or `usage unknown`), the thresholds and reset, and any owner
  hold, usage hold, threshold hold, reserve raise or full cap, each with its
  reason.
- **Recent activity:** per repository, the latest claim, publication and
  settlement, each with issue, run kind and time, or `none`.
- **Problems:** failing passes with their reasons, runs overdue as of the
  frame, as Running marks them, owner waits
  with their issue links, providers waiting on an owner's resume, unhealthy or
  unknown credentials, every unavailable observation with its cause, every
  problem the reader reports with an observation it still uses, such as
  `cached usage expired`, and any provider fact no observation records. It
  says `none` only when every fact is known and clean.

The ready queue counts a ready-labelled issue only when the factory could pick
it up now: nothing about the issue or its repository holds it, both shared
implement limits (`implement.total` and `implement.perRepository`) have room,
and at least one model route admission would authorize for it is free of
provider gates. An issue held by a blocker, a readiness refusal, parent
readiness, a model refusal, a skip or hold label or a repository pause is not
counted. Neither is one waiting for an implement slot, nor one whose every
authorized route is held by a provider cap, usage threshold or owner hold; the
implement cap line and the provider section show those holds. A free
alternative route satisfies only the provider gate, never an implement limit.
Admission launches every issue it can pick up in the same pass, so after a pass
that fills the free slots the queue is empty, and a full host says so on the
implement cap line.

In a terminal, the view uses the alternate screen, redraws each frame in place,
redraws at once when the terminal is resized, at the time of the redraw, and
restores the screen when it is interrupted with Ctrl-C or a termination
signal. Its colours mark state on top of words and glyphs, so every fact also
reads without them. When output is not a terminal or `TERM` is `dumb`, each
refresh appends one complete plain frame, separated by a blank line.
`NO_COLOR` set to any non-empty value does the same in a terminal, because the
in-place redraw needs escape sequences: the output then holds no escape
sequence at all. There each frame ends at the cursor and its blank separator
comes before the next frame, so a plain frame has the same rows, and shows the
same facts, as a redrawn one. Lines fit the terminal's width, or 80 columns
outside a terminal, counting wide characters such as emoji as two columns.

A frame fits the terminal's height too. When the full frame is taller, it
first drops its blank lines and footer, then compacts its sections: a run sits
beside its repository without its time bar, the implement cap moves into the
ready queue's title line, a full provider says `full` instead of a line of its
own and leaves the threshold numbers to its bar's marks, a repository's recent
activity runs together without clock times, still naming each issue and run
kind, and an owner wait keeps its title beside the issue. When more rows are
needed and the width allows, provider holds share a line, each repository's
activity fits on one row with clock times, and owner waits appear in a column
of individual issue URLs beside the other problems. If the frame is still too
tall, every section keeps its title,
Problems keeps every line it can, the other sections share the remaining rows,
and a cut section ends by saying how many lines a taller terminal would show.
Recorded text, such as issue titles and pass failures, shows its control
characters as visible symbols, so it cannot change the terminal.

A missing, unreadable or legacy status file shows the affected facts as
unavailable with the reader's problem, never as an idle factory, and the view
keeps refreshing. A status file written before the [additive view
fields](#status-file) shows the ready queue, each run's model and the latest
claim as unavailable. Exit status is `0` when interrupted, `1` for an invalid or
unreadable host configuration, and `2` for malformed arguments. The view
writes nothing but its output and makes no network, provider or usage call.

## Status file

After every pass the factory replaces `status.json` whole. It lists each
repository in the host configuration's order with its state, `running` or
`paused` with the `cause` and `reason`, its `configuration` as the pass read
it and its `modelPolicy` source, in the shapes [coverage](#coverage) reports,
and the issues the pass held
with their admission or publication reasons. A paused entry's `cause` and `reason` describe the
pass's final pause reason, or the factory hold when the pass has no pause
reason. Each entry also has the `pass` and `ownerWaits` facts in the shape
[health](#health) reports. The file's `unresolvedRuns` lists every run the
host holds whose ending is not resolved, with the `repository`, `issue`,
`runKind`, `startedAt`, `limitAt`, `phase` and `resultPosted` that health's
overdue runs are selected from.
The file's `modelAdmissions` holds the entries shown under
[`modelAdvice.admissions`](#model-advice), at the pass's `updatedAt`.

Three fields feed the [live view](#live-view) and nothing else; `status`
ignores them, and files written before them lack them. Each repository entry
has a `readyQueue`, the ready issues the factory could pick up now after the
pass's own launches, by the [live view's rule](#live-view), as `issue` and
`readySince`, the time its ready label was last applied, oldest first, or `null`
when the pass read none of the repository's issues. Each also has a
`lastClaim`, the latest claim this host made there as `at`, `issue` and
`runKind`, or `null`; a restarted process keeps the one it reads back. The
file's `runModels` lists each unresolved run's `repository`, `issue` and
`startedAt` with the `provider`, `model` and `effort` it runs. These sit beside
`pass` and `unresolvedRuns` rather than inside them, so those records keep
their exact shapes.
It also lists every configured provider in configuration order, even with no
frontier issue or running work. A repository with active merge relaunches has
`mergeRelaunches` entries naming each `issue`, `pullRequest` and `headCommit`;
these distinguish delivery recovery from pickup and failure retries. The
factory posts no status to GitHub.

Each `providers` entry has the following version 1 operational contract,
also used by the event stream's `state` field. Times are UTC ISO 8601 strings;
percentages are numbers. The snapshot's `updatedAt` identifies the pass, and
each provider's `observedAt` identifies that observation.

| Field                                 | Meaning                                                                                                                                                                                                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`, `observedAt`              | Provider name and observation time.                                                                                                                                                                                                                                                               |
| `usage`                               | `{ "state": "known", "reading": { "used": 92, "at": "…", "reset": "…" } }` for a fresh reading, or `{ "state": "unknown" }`. The reading's `at` is when it was obtained; `reset` is optional. A fresh cached reading remains known after a failed read.                                           |
| `usageHold`                           | Automatic usage hold: `used`, `at`, optional `reset`, and fixed `since` and `until`; otherwise `null`. Its evidence still applies when `usage` is unknown.                                                                                                                                        |
| `ownerHold`                           | `{ "since": "…", "used": 92 }`, or `null`. `used` is `null` for recovery from an unreadable owner record. Only an owner resume releases it.                                                                                                                                                       |
| `reserve`                             | `{ "drainThreshold": 94, "since": "…", "until": "…" }`, or `null`. `until: null` means no reset has been reported yet.                                                                                                                                                                            |
| `thresholds`                          | Configured `drainThreshold`, `pauseThreshold`, `afterDrain`, and `effectiveDrainThreshold` for new claims after a reserve raise. Disabled thresholds are `null`.                                                                                                                                  |
| `running`, `paused`                   | Counts across all repositories, including unreadable repositories. Only runs whose agent has not exited occupy slots; pending publication and unresolved endings after exit take no slot. A run stopping at the pause threshold counts as running until exit and as paused from the stop request. |
| `counting`, `cap`, `free`, `retained` | New host observations include `counting: "non-ended-runs"`, the configured cap, nonnegative free slots, and retained exited work, including unresolved endings. Older observations lack this boundary marker, so the status command cannot use their counts.                                      |
| `claimsHeld`                          | Whether usage or the owner holds new claims, independently of repository readiness and capacity.                                                                                                                                                                                                  |
| `pauseAtThreshold`                    | Whether usage in force reaches the pause threshold, including when there is no sandbox to stop.                                                                                                                                                                                                   |
| `drained`                             | New claims are held and no running work remains. This is an observation, never a latch on recovery.                                                                                                                                                                                               |
| `reason`                              | `owner-hold`, `pause-threshold`, `drain-threshold`, or `available`, in that precedence order.                                                                                                                                                                                                     |
| `nextAction`                          | `owner-resume`, `wait-for-usage`, or `claims-allowed`. A resume can still meet a usage threshold; a reserve raise never overrides the pause threshold. Paused runs retain their separate automatic recovery.                                                                                      |

```json
{
  "updatedAt": "2026-10-09T12:00:00.000Z",
  "repositories": [
    {
      "repository": "acme/widgets",
      "state": "running",
      "configuration": {
        "state": "valid",
        "version": 3,
        "runKinds": ["triage", "implement", "review"]
      },
      "held": [
        { "issue": 5, "reason": "blocked by #4" },
        {
          "issue": 7,
          "reason": "relaunch waits: claude-code hit its usage limit (resets 12:50pm (UTC)); usage 100% is at or above the 95% pause threshold"
        }
      ],
      "pass": {
        "failingSince": null,
        "lastPublication": {
          "at": "2026-10-09T11:55:00.000Z",
          "issue": 6,
          "runKind": "triage"
        },
        "lastSettlement": {
          "at": "2026-10-09T11:55:00.000Z",
          "issue": 6,
          "runKind": "triage"
        }
      },
      "ownerWaits": {
        "label": "state:owner",
        "issues": [
          {
            "number": 6,
            "title": "Choose the export format",
            "url": "https://github.com/acme/widgets/issues/6"
          }
        ]
      },
      "readyQueue": [],
      "lastClaim": {
        "at": "2026-10-09T11:00:00.000Z",
        "issue": 4,
        "runKind": "implement"
      }
    },
    {
      "repository": "acme/gadgets",
      "state": "paused",
      "cause": "repository-input",
      "reason": "it has no .scriptorium/Dockerfile",
      "configuration": {
        "state": "valid",
        "version": 2,
        "runKinds": ["implement"]
      },
      "held": [
        {
          "issue": 2,
          "reason": "acme/gadgets is paused: it has no .scriptorium/Dockerfile"
        }
      ],
      "pass": {
        "failingSince": "2026-10-09T11:00:00.000Z",
        "failure": "it has no .scriptorium/Dockerfile",
        "lastPublication": null,
        "lastSettlement": null
      },
      "ownerWaits": null,
      "readyQueue": [],
      "lastClaim": null
    }
  ],
  "unresolvedRuns": [
    {
      "repository": "acme/widgets",
      "issue": 4,
      "runKind": "implement",
      "startedAt": "2026-10-09T11:00:00.000Z",
      "limitAt": "2026-10-09T15:00:00.000Z",
      "phase": "running",
      "resultPosted": false
    }
  ],
  "runModels": [
    {
      "repository": "acme/widgets",
      "issue": 4,
      "startedAt": "2026-10-09T11:00:00.000Z",
      "provider": "claude-code",
      "model": "claude-sonnet-5-5",
      "effort": "high"
    }
  ],
  "providers": [
    {
      "provider": "claude-code",
      "observedAt": "2026-10-09T12:00:00.000Z",
      "usage": { "state": "unknown" },
      "usageHold": null,
      "ownerHold": null,
      "reserve": null,
      "thresholds": {
        "drainThreshold": 90,
        "pauseThreshold": 95,
        "afterDrain": "auto-resume",
        "effectiveDrainThreshold": 90
      },
      "running": 1,
      "paused": 0,
      "claimsHeld": false,
      "pauseAtThreshold": false,
      "drained": false,
      "reason": "available",
      "nextAction": "claims-allowed"
    }
  ]
}
```

Each pass also records its [credential health](#credential-health) under
`credentials`.

The process also logs each pass's decisions, skip reasons and pauses to
standard output, [redacted](#redaction).

## Credential health

Each pass judges the credentials the factory runs on and writes the result
into `status.json` under `credentials`. `status` and `status --json` show the
same object. It reports, per provider, the expiry of the login copy the
factory holds and, per run kind, the GitHub App permissions the installation
lacks, with one aggregate result. Only facts reach the status file and the
`status` output: times, outcomes, permission names and health, never a token,
key or credential, so reading them needs no access to the credential copies. It
is separate from the command's [pass health](#health).

The factory reads each login's expiry from the copy it already holds:

- Claude Code: the `usageCredential` login copy's `claudeAiOauth.expiresAt`.
  The setup token has no readable expiry, so a host without `usageCredential`
  reports Claude Code's expiry as `unknown`.
- Codex: the `exp` claim of the held `auth.json` login's access token. A login
  without one reports its expiry as `unknown`.

### Credential observations

The host supplies the rest through the optional `credentialObservations`
document: a JSON file the host writes and the factory reads on each pass. It
holds no token, key or credential. Version 1:

```json
{
  "version": 1,
  "providers": {
    "claude-code": {
      "observedAt": "2026-11-16T11:00:00Z",
      "validUntil": "2026-11-16T13:00:00Z",
      "renewalDueAt": "2026-11-17T06:00:00Z",
      "lastRenewal": { "at": "2026-11-16T06:00:00Z", "outcome": "succeeded" }
    }
  },
  "githubApp": {
    "observedAt": "2026-11-16T11:55:00Z",
    "validUntil": "2026-11-16T12:55:00Z",
    "grantedPermissions": {
      "actions": "read",
      "checks": "read",
      "contents": "write",
      "issues": "read",
      "metadata": "read",
      "pull_requests": "write",
      "statuses": "read"
    }
  }
}
```

| Field                                             | Value                                                                                                    |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `version`                                         | `1`.                                                                                                     |
| `providers.<provider>.observedAt`, `.validUntil`  | ISO times: when the host observed that provider's login renewal, and until when that observation holds.  |
| `providers.<provider>.renewalDueAt`               | ISO time: the login's expiry minus the host's renewal threshold. The threshold itself stays on the host. |
| `providers.<provider>.lastRenewal.at`, `.outcome` | ISO time of the host's last renewal of that login, and its outcome: `succeeded` or `failed`.             |
| `githubApp.observedAt`, `.validUntil`             | ISO times: when the host observed the App installation, and until when that observation holds.           |
| `githubApp.grantedPermissions.<permission>`       | `read` or `write`, as the App installation grants the permission.                                        |

Each producer sets `validUntil` from its own schedule; the factory adds no
staleness limit. The facts a part of the document supplies are unknown when:

- `credentialObservations` is not configured, or the document is missing,
  unreadable, not JSON or of another `version`: every fact it supplies;
- a `providers.<provider>` or `githubApp` section is missing, does not match
  the shape above, or is at or past its own `validUntil` when the pass runs:
  that section's facts. The other sections stay usable.

Entries for providers the host configuration does not name are ignored.

### Run kind permission check

For each run kind, `triage`, `implement` and `review`, the factory compares
the [permissions it declares for that kind](#run-kind-token-permissions) with
`githubApp.grantedPermissions` and names every declared permission the
installation lacks, with the level the kind needs. A `write` grant satisfies a
`read` requirement. While a served repository is on factory configuration
version 2, implement also needs version 2's set, including `issues` write. The
factory embeds no host value and never acquires an App private key. It
compares only run kinds' declared sets, not the permissions of the
repository's own token.

### Credential health output

`credentials` holds:

| Field                                | Meaning                                                                                                                           |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `health`                             | `healthy`, `unhealthy` or `unknown`, judged below.                                                                                |
| `observedAt`                         | When the factory computed this, an ISO time.                                                                                      |
| `providers.<provider>.health`        | That provider's own judgment, by the same rules.                                                                                  |
| `providers.<provider>.loginExpiry`   | The held login copy's expiry, or `unknown`.                                                                                       |
| `providers.<provider>.renewalDueAt`  | From the observations, or `unknown`.                                                                                              |
| `providers.<provider>.lastRenewal`   | `{ "at": "…", "outcome": "succeeded" }` from the observations, or `unknown`.                                                      |
| `runKinds.<kind>.health`             | That run kind's own judgment.                                                                                                     |
| `runKinds.<kind>.missingPermissions` | Each missing permission with the level the kind needs, such as `{ "statuses": "read" }`; `{}` when none is missing; or `unknown`. |
| `problems`                           | Why each unknown fact is unknown, such as `githubApp is past its validUntil`.                                                     |

`credentials.health` is:

1. `unhealthy` when any known fact is bad: a login at or past its expiry or
   its `renewalDueAt`, a `lastRenewal.outcome` of `failed`, or a run kind
   missing a declared permission, even while other facts are unknown;
2. otherwise `unknown` when any of those facts is unknown;
3. otherwise `healthy`.

An unknown fact is never reported as healthy.

### Monitoring credential health

A check that reads one timestamp and compares one dotted field with a healthy
value can watch the status file directly. For homelab monitoring's `record`
check, read the state directory's `status.json` with timestamp
`credentials.observedAt`, field `credentials.health` and healthy value
`healthy`.

## Action-request journal

Under `stateDirectory`, `action-requests.jsonl` is the version 1 producer
interface for staffed owner and maintainer routes. The host writes the
question to the issue before appending its request. Each complete line is
one JSON object with these fields.

| Field       | Value                                                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version`   | `1`.                                                                                                                                                                                 |
| `key`       | An opaque identity for the tracker and issue, run-comment ID, action occasion and recipient. Retries reuse it. A new request gets a new identity even when the labels stay the same. |
| `recipient` | `owner` or `maintainers`.                                                                                                                                                            |
| `permalink` | The run-comment URL where the recipient reads the question and its answer path.                                                                                                      |
| `time`      | The tracker timestamp of the run-comment write.                                                                                                                                      |

The stream contains routing data only. The question stays in the issue
comment. The host stores a write-ahead checkpoint in
`action-requests-state.json` and completes interrupted appends on recovery.
Consumers read complete newline-terminated records and keep their own
checkpoint and retry state. Scriptorium sends no notifications and makes no
exactly-once delivery claim. `events.jsonl` continues to carry the separate
operational event contract.

## Operational events

`events.jsonl` under `stateDirectory` is the version 1 producer contract for
external consumers such as homelab. The factory writes data only: it sends no
notification request and starts no agent or prompt for these events. The
run comment's pause line remains separate.

Every newline-terminated UTF-8 JSON record contains `version: 1`, `id`,
`sequence`, `type`, `provider`, `observedAt`, `reason` and `state`. `state` is
the complete provider observation described above, at that transition. No
credential, provider response body, free-text reset, or raw agent output is
included. `reason` uses the fixed categories below, rather than provider text.

| `type`                | Transition and `reason`                                                                                                                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `held`                | An automatic usage hold (`usage-hold`) or owner hold (`owner-hold`) begins. They are separate records.                                                                                                                          |
| `released`            | That hold ends, with `usage-hold` or `owner-hold` identifying which. A usage release can follow a low reading, reset, fallback deadline or configuration change; it does not release an owner hold.                             |
| `drain_started`       | New claims become held; `reason` is the provider state's hold reason. Running work continues below the pause threshold.                                                                                                         |
| `drained`             | A held provider has no running work (`no-running-work`). With zero running work at the start, this follows `drain_started` immediately. It does not delay reopening claims on a low reading.                                    |
| `paused_at_threshold` | Usage in force first reaches the pause threshold (`pause-threshold`), including with zero running work. This records the threshold observation; individual sandbox stops and their run comments follow the usual run lifecycle. |
| `reserve_granted`     | An accepted owner request grants a reserve raise (`owner-request`), including a repeated request for the same threshold.                                                                                                        |
| `resumed`             | An owner request is accepted (`owner-request`), or new claims automatically reopen (`claims-reopened`). An accepted request can leave usage holding claims; inspect `state.claimsHeld` and `nextAction`.                        |

The first observation reports any existing active holds. Repeated passes and
restarts emit no new event for an unchanged transition. Each accepted resume
request is its own transition, even if the provider had no owner hold.
The journal's durable stream UUID and monotonically increasing `sequence`
form `id` as `<UUID>:<sequence>`. Sequence numbers order all providers together;
observation times need not increase if the host clock changes. Within an
observation providers follow host configuration order; hold changes precede
drain, pause and drained transitions, followed by reserve grants and resumes.
An owner hold set and released by a request in one pass remains two distinct
transitions. Events can precede the final atomic status snapshot.

If running work finishes and usage recovers between observations, `drained`
precedes release and resume. Its `state` already describes the recovered
observation, so `state.claimsHeld` and `state.drained` can both be false. The
completion event does not keep the provider held for an extra pass.

The factory syncs a write-ahead checkpoint containing the allocated IDs and
exact append bytes, then syncs the append, commits the associated usage or
owner record, and completes the checkpoint. Recovery finishes this work before
loading policy or observing another pass. A partial append resumes at the
exact missing byte without rewriting committed bytes. A persistence failure
fails the pass and is reported in the process log; the next pass or restart
retries the same pending work. An unreadable checkpoint or a missing checkpoint
beside a nonempty stream requires operator repair, rather than generating new
IDs over old events. Keep the checkpoint, policy records and stream together;
the single factory process owns all of them. Rotation and pruning are not
provided.

A reader must process complete newline-terminated records only. Retain an
incomplete final line without parsing it, and read its remaining bytes after
the producer recovers. A malformed complete line is an error, not an event to
skip. Persist the stream position only through complete records, and deduplicate
delivery by `id` across rereads and restarts. Replaying from byte zero yields
the same identities. Readers may ignore added fields, but must reject an
unsupported `version`. Delivery and its retry/checkpoint transaction belong to
the consumer; this interface makes no exactly-once delivery claim.
