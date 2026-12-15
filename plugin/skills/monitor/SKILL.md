---
name: monitor
description: Use for DevSpace requests about T3 inbox activity, waiting on a run, watching PR checks, scheduling follow-up or responding to MCP Events.
---

# Follow work over time

For a single update, read the specific thread with `t3_thread_read` or check `t3_inbox` for attention and recent outcomes. Report incomplete coverage and omitted results. A short `t3_thread_wait` lasts at most 25 seconds. A timeout leaves the run's outcome open.

For ongoing work, choose the [follow-up mechanism](references/follow-up.md). Confirm the target, wake recipient, cost authorization and stopping condition. Report what actually armed, how to stop it and what remains unknown. Never promise a future chat notification based on a single read or wait.
