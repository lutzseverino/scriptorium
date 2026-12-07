# Stand in a broader model at launch by provider pace

A subscription's weekly allowance that is unused at its reset is lost, yet a
ticket labelled with a narrow model kept running on it while another
provider's allowance went unspent. The owner settled the remedy on
2026-11-13: the host configuration declares which models are narrower than
others (such as `gpt-6.1-sol` narrower than `claude-opus-5-5`), and the
factory decides at launch, in code, whether to run the broader model as a
stand-in, from the providers' usage at that moment.

The [shipped #191 decision](https://github.com/lutzseverino/scriptorium/issues/191)
allowed pace and provider-unavailability stand-ins, including for label-selected
models. That delivery and its completed source tickets
[#192](https://github.com/lutzseverino/scriptorium/issues/192),
[#193](https://github.com/lutzseverino/scriptorium/issues/193), and
[#194](https://github.com/lutzseverino/scriptorium/issues/194) remain part of the
project's history.

## Amendment under #333

The [decisions approved December 1–2, 2026](https://github.com/lutzseverino/scriptorium/issues/333)
preserve directly declared fit pairs and pace for an available fresh host
stage default. The first qualifying broader model must be able to launch
with fresh spare usage while respecting requested review diversity. Spare
usage compares the longest reported window with a length and reset against
the share already elapsed. Each shorter window must remain below the drain
threshold.

A stage that selects the issue label binds it, including initial implementation
and implementation hand-backs that carry a label. A provider denial opens only
the stage alternatives authorized by repository policy and host configuration.
Requested review diversity also uses authorized candidates. A fit pair alone
expresses suitability for the work. The ordered stage policy supplies authority
for an outage. A recorded relaunch keeps its selected model and provenance,
including historical provider-unavailability stand-in reasons.

## Amendment under #391

The [owner's December 6, 2026 decision](https://github.com/lutzseverino/scriptorium/issues/391)
makes requested review diversity a launch requirement. Every review selection,
including a pace stand-in or a recorded relaunch, must use a provider different
from the implement attempt that produced the PR. Admission waits when that
provider is unknown or when the authorized choices cannot satisfy the
requirement. A recorded relaunch waits on its selected model and keeps its
provenance.

## Considered options

- **Model guidance that names usage** (the interim of 2026-11-13): labellers
  would weigh usage when choosing a label, often days before launch, so the
  choice used stale usage and could not be checked by code.
- **A ranking of the host's models**: the owner declined it ("I'd avoid making
  a ranking"). A narrower-than pair says only that one model's suitable work
  is a subset of another's, which keeps every stand-in a model that fits and
  never moves a launch to a narrower model.
- **A fixed usage threshold**: it cannot tell a provider that is ahead of its
  week from one that is behind. On 2026-11-13 Codex was at 66 % a third into
  its week, over pace, while a 70 % threshold would still have called it
  available.
- **Comparing providers' headroom**: it ignores when each window resets.

## Consequences

- The host owns fit declarations, capabilities, stage defaults and alternative
  lists. The repository owns stage preferences and fallback permission. The
  issue owns its chosen label. Scriptorium owns resolution and its formats.
- Status shows the actual decision from admission when the last pass evaluated
  the work. Model and provider observations alone give partial pace advice.
  Hand launchers establish their model authority and applicable gates independently.
- Pace uses the lengths of the reported usage windows. The fullest window
  still determines drain and pause thresholds.
