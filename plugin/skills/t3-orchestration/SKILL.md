---
name: t3-orchestration
description: Use for DevSpace control of T3 Code projects, threads, models, agent questions and explicit delegation.
---

# Coordinate T3 Code

- Known thread or link → `t3_thread_read` directly. Otherwise use `t3_thread_search` by topic or `t3_thread_list` for recent work. Disambiguate by project and branch. Report status with the returned link. Stop there for inspection.
- For a project, use `t3_project_read` by ID or match the folder in `t3_project_list`. The bridge runs locally. `t3_environment_links` only checks reachability.
- Delegate only on request. Launches run with full access and may cost credits. Use [thread operations](references/threads.md) for launching, steering, model choice, paging or recovery.
- Answer authorized questions through `t3_pending_request`. Only the T3 app can grant approvals.
