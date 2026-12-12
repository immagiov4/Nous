---
name: full-send
description: Full send on a Nous backlog batch. Delegate each item, babysit its PR and merge it once the gates pass, tracked in a run ledger until every item is done. Use only when the user explicitly says full send or invokes $full-send; for full stop, see $full-stop.
---

# Full send

An explicit full-send request grants the high-throughput PR loop of
[orchestrate-nous-backlog](../orchestrate-nous-backlog/SKILL.md): delegated tasks commit, push,
open non-draft PRs, fix genuine review findings, and merge once that skill's merge gates pass. Under
`$full-stop` the same loop ends each PR at `merge-ready`, and the user merges. Run the steps through
orchestrate-nous-backlog; this file adds the authority and the finish line.

1. Use named issues or the newest referenced batch. Run sections 1-2 through the [issue map](../orchestrate-nous-backlog/SKILL.md#2-build-the-issue-map-before-editing). Classify every issue.
2. Group by subsystem in the [run ledger](../orchestrate-nous-backlog/SKILL.md#run-ledger). Apply section 2's decision batch and same-turn desktop notice. Mark `needs-user` with questions and `blocked` with resume conditions.
3. [Dispatch](../orchestrate-nous-backlog/SKILL.md#3-delegate-bounded-work-in-parallel) one task per autonomous or verification group with the common brief and its Requirements map. Mark each `running` with an owner or `queued` at capacity. Verify on current `main`: close already-fixed issues with evidence (`closed-noop`) or use the same PR loop for fixes.
4. At each event, read the ledger, review diffs or PRs, revive stalled tasks, fill free slots from answered or queued work and update rows. Run [health checks](../orchestrate-nous-backlog/SKILL.md#orchestration-health-checks). End a turn early only if every non-terminal row awaits a task that will notify.
5. When all rows are terminal, report ledger outcomes, pending questions and named blockers.
