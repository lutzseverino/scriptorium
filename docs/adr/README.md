# Factory architecture decisions

This directory records consequential decisions local to the factory.

- [Keep the package outside Repo Canon release inputs](0001-keep-the-package-outside-repo-canon-release-inputs.md):
  superseded by ADR 0002, which keeps the independent release stream in
  Scriptorium's own repository.
- [Release Scriptorium from its own repository](0002-release-scriptorium-from-its-own-repository.md):
  the package moved with its history to this repository's root, and its
  release stream continues here from `scriptorium-v1.0.6`.
- [Hold each provider, and never override the pause threshold](0003-hold-each-provider-and-never-override-the-pause-threshold.md):
  the drain and pause thresholds hold only the provider that reached them, and
  no owner action lifts the pause threshold. Its provider-only paused runs
  are amended by ADR 0013.
- [Retain sandbox images the factory can prove it owns](0004-retain-sandbox-images-the-factory-can-prove-it-owns.md):
  automatic bounded retention of sandbox image pairs, and, for hosts that opt
  in, build cache isolated in the factory's own builder so only that cache is
  pruned.
- [Default the factory's own comment wording](0005-default-the-factorys-own-comment-wording.md):
  optional deterministic comment templates default the factory's own reports
  while other products' conventions remain explicit configuration. Its
  per-comment pause, failure and awaiting-merge templates are superseded by
  ADR 0008.
- [Reach the hosting platform through Postern](0006-reach-the-hosting-platform-through-postern.md):
  the factory reads and writes issues, roles and pull requests through
  Postern's facts while keeping readiness and authorization, and the host
  configuration names each platform's accepted roles and accounts that never
  authorize.
- [Read the contract decision from the validator's posted result](0007-read-the-contract-decision-from-the-validators-posted-result.md):
  the factory checks the issue-contract validator's versioned result against
  platform facts and no longer interprets Agent Briefs itself. Its rejection
  of importing a shared Repo Canon module is superseded by ADR 0011.
  ADR 0018 supersedes host-role narrowing for v5 readiness.
- [Split work into run kinds handed off by the host](0008-split-work-into-run-kinds-handed-off-by-the-host.md):
  triage, implement and review run kinds, each optional, hand off through
  labels and artifacts, and the host posts every run's result.
- [Stand in a broader model at launch by provider pace](0009-stand-in-a-broader-model-at-launch-by-provider-pace.md):
  the factory can use a declared broader model with spare provider usage for
  an available host default. Provider denial uses authorized stage alternatives.
- [Link run results and mention whoever must act](0010-link-run-results-and-mention-whoever-must-act.md):
  the default run comment shows each run result's lead line and link instead of a copy,
  the result's disclosure moves to a footer, and the action comment mentions
  the person who must act. Its ordinary results and staffed action delivery
  are superseded on the compatible staffed route by ADR 0017.
- [Own the formats the factory reads, and import Repo Canon's contract module](0011-own-the-formats-the-factory-reads.md):
  the configuration, model policy and run-result footer are Scriptorium's; the
  model policy moves to `.scriptorium/model-policy.json`; the contract
  protocol is imported from Repo Canon's installed module, not copied.
- [Run Release as a run kind with the repository's release skill](0012-run-release-as-a-run-kind.md):
  the factory and a person releasing by hand follow one skill; the release
  hold label goes once releases run as this kind.
- [Detect GitHub quota exhaustion in the host](0013-detect-github-quota-exhaustion-in-the-host.md):
  the host reads each repository's quota at every run exit or when its
  own read is rate-limited, holds the exhausted repositories, and relaunches
  the run as a paused run.
- [Give each run a private Git directory](0014-give-each-run-a-private-git-directory.md):
  each sandbox works in its own run clone and sees no shared Git state, and
  host Git treats a run clone as untrusted.
- [File a run's findings from its run result](0015-file-a-runs-findings-from-its-run-result.md):
  the host files the findings a run lists, keeping the per-kind sandbox
  credentials narrow.
- [Wait on pending required checks in the handoff gate](0016-wait-on-pending-required-checks-in-the-handoff-gate.md):
  an implement run hands off a pushed head, and the host's gate waits on its
  pending required checks.
- [Consolidate factory pass records](0017-consolidate-factory-pass-records.md):
  a compatible staffed route keeps ordinary records in one run comment,
  preserves authenticated evidence and journals action requests.
- [Read Repo Canon’s v5 grant verdict](0018-read-repo-canons-v5-grant-verdict.md):
  the validator judges grant authority and the host checks live facts and execution gates.
- [Run local assignments in detached runners over one durable record](0019-run-local-assignments-in-detached-runners.md):
  `scriptorium` keeps accepted local work in one transactional file, and each run
  finishes without the conversation that started it; nothing watches between
  commands yet.
- [Let assignments deliver themselves](0020-let-assignments-deliver-themselves.md):
  checked and reviewed work merges through a pull request that nobody waits on,
  and a timer continues whatever a restart, an outage or a usage limit held up.
- [Run unattended work in a sealed room](0021-run-unattended-work-in-a-sealed-room.md):
  work from a labelled issue sees no host file and no credential, and only what
  the owner agreed to or wrote there reaches it.
