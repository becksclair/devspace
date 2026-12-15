---
name: monitor
description: Use for T3 inbox triage, short waits, PR watches, scheduled follow-up and MCP Events through DevSpace.
---

# Follow work over time

- One thread → `t3_thread_read`. A run about to finish → `t3_thread_wait` once, capped at 25 seconds. Timeout leaves the outcome open.
- Across threads → `t3_inbox`, scoped by `projectIds` when known. Surface decisions first, then failures and completions. Flag incomplete coverage.
- For [cursor recovery, events, PR watches or schedules](references/follow-up.md), match the wake recipient and stopping condition to the request. Verify activation before promising follow-up. Obtain required spending authority first.
