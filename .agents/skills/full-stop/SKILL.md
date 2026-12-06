---
name: full-stop
description: Full stop on a Nous backlog batch. Same delegated, ledger-tracked PR loop as full send, but each PR stops at merge-ready for the user to merge. Use only when the user explicitly says full stop or invokes $full-stop.
---

# Full stop

Run [orchestrate-nous-backlog](../orchestrate-nous-backlog/SKILL.md) through `merge-ready`. The user merges. Each PR
reaches `merge-ready` (every gate green on the exact head, current `main` included, genuine findings
resolved) and its ledger row stops there. When `main` moves, return each affected row to
`pr-open`, update the branch, and let it reach `merge-ready` again on the new head. Report the
merge-ready PR links together.
