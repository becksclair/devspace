---
name: t3-orchestration
description: Use for DevSpace control of T3 Code projects, threads, models, agent questions and explicit delegation.
---

# Coordinate T3 Code

- Known thread or link → `t3_thread_read` directly. Otherwise use `t3_thread_search` by topic or `t3_thread_list` for recent work. Disambiguate by project and branch. Report status with the returned link. Stop there for inspection.
- For a project, use `t3_project_read` by ID or match the folder in `t3_project_list`.
- The tools may cover several machines. `t3_environment_links` lists them. Results then name their machine. Keep the `environmentId` with every ID you reuse. When a result has `partial: true`, name the machines that did not answer instead of calling their work absent.
- Delegate only on request. Launches run with full access and may cost credits. Use [thread operations](references/threads.md) for launching, steering, moving to another machine, model choice, paging or recovery.
- Answer authorized questions through `t3_pending_request`. Only the T3 app can grant approvals.
