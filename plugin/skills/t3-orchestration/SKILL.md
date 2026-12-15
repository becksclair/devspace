---
name: t3-orchestration
description: Use when the user asks about T3 Code projects, threads or models, wants to steer an agent, or explicitly requests delegation through DevSpace.
---

# Coordinate T3 Code

- Match title and folder with `t3_project_list` and `t3_project_read`. For existing work use `t3_thread_search` then `t3_thread_read` with the exact ID. Return the supplied thread link. A status request ends with a read.
- The bridge operates on its local T3 instance. `t3_environment_links` checks reachability only. Selecting a workspace machine does not move a thread.
- Delegate only on request. Check the [launch and model examples](references/threads.md) before starting or changing a run. Confirm scope and any required spending permission. Give the agent the target, constraints, proof to return and stopping point.
- Use `t3_thread_send` for authorized follow-up. For a read-only subagent, address the parent. Check delivery and queue state before retrying an ambiguous send. Route approvals to the T3 app.
