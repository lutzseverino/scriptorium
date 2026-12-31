---
name: diagnosing-bugs
description: Use when the owner asks for debugging or reports a failure, incorrect result or performance regression.
---

Get one fast command that fails on the reported symptom. Use it to
isolate the cause and prove the fix.

Keep credentials in environment variables. Replace secrets with
`<REDACTED>` before showing commands, output or captures. Traces can
include authentication headers. Quote only the lines that show the
symptom. If redaction hides evidence you need, tell the owner what's
missing and ask for help.

Check the project glossary and relevant ADRs as you explore. Explain
any phase you skip.

## 1. Build the feedback loop

Spend most of the effort here. Try these in roughly this order.

1. Write a failing test at the narrowest seam that reaches the bug.
2. Script a request against a development server with `curl`.
3. Give the CLI a fixture and compare stdout with known good output.
4. Drive a headless browser and check the DOM, console or network.
5. Replay a captured request, payload or event log in isolation.
6. Build a throwaway harness that calls just the affected path.
7. For intermittent wrong results, try a property check over many
   generated inputs. Keep the failing input and seed.
8. Between known good and bad revisions, automate setup and the check
   for `git bisect run`. The same approach works for datasets or versions.
9. Compare the same input across two versions or configurations.
10. If a person must act, adapt [the terminal loop](scripts/hitl-loop.template.sh)
    and run the copy with `bash`. Put actions such as signing in under
    `step`. Reserve `capture` for observations. It prints the answers back.

Assert the exact symptom. A command that exits successfully can still
return the wrong total. Cache setup and cut unrelated startup until each
run takes seconds. Fix the time and random seed, isolate files and
control network responses so repeated runs agree.

For a race, aim for a high, measurable failure rate. Repeat the trigger
100 times, try parallel runs or load, and vary delays around the suspected
timing window. Keep the conditions and rate for comparison after the fix.

Run the command yourself. Show the invocation and redacted output. It
should run unattended except for the terminal loop above.

If you can't get a reliable signal, stop before proposing causes. List
what you tried and ask for the missing environment, a redacted capture
such as a trace or timestamped recording, or permission to instrument
production temporarily.

## 2. Reproduce and minimise

Watch the command go red repeatedly. Match the exact error, wrong value
or timing to the report. Save the original scenario and evidence.

Remove one input, caller, setting or step at a time and rerun. Keep a cut
only if the same symptom remains. Stop shrinking when removing anything
else loses the failure. For a flaky bug, compare rates across runs.

## 3. Rank possible causes

Before testing any, show the owner three to five ranked hypotheses.
Give each a prediction someone can disprove.

> If the cache key omits the Customer ID, changing only the second
> Customer's ID will still return the first Customer's invoice. Bypassing
> the cache will return the correct invoice.

Proceed without waiting for a reply. Revise the ranking as evidence arrives.

## 4. Test predictions

Tie each probe to one prediction and change one variable at a time.
Prefer a breakpoint or REPL inspection. Where you need logs, put them
where predictions diverge and tag each line with a unique prefix such
as `[DEBUG-a4f2]` so you can find it again.

For a slowdown, establish the baseline with a timing harness, profiler
or query plan, then bisect. Measure before changing the implementation.

## 5. Fix and verify

Find a seam that exercises the way the bug occurs at the call site.
If two callers must interact to trigger it, a test of one in isolation
won't catch a recurrence.

Turn the minimal case into a regression test there. Watch it fail before
applying the fix, then watch it pass. If no seam reaches the real failure,
record that design gap and why the test is missing. Use the reproduction
command to verify the fix either way.

## 6. Clean up

Remove temporary instrumentation and search for the prefix with `grep`.
Delete throwaway harnesses or move them to a clearly marked debug location.
Rerun the original, unshortened scenario and the regression test after
cleanup. For intermittent failures or slowdowns, compare the results with
the baseline under the same conditions. State the confirmed cause in the
commit or PR message.
