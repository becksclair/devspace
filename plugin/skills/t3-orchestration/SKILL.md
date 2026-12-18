---
name: t3-orchestration
description: Use for DevSpace control of T3 Code projects, coding threads ("hilos de programación"), status and progress checks, models, agent questions and explicit delegation.
---

# Coordinate T3 Code

- Requests about coding threads or "hilos de programación" (what finished, what is still running, what needs attention) refer to T3 Code threads and projects.
- For status, progress or access checks, start with `t3_inbox` or `t3_thread_list` rather than dumping settled or completed history. `t3_thread_list` defaults to unsettled threads across all projects and machines in one paged feed (`allProjects: true`); narrow with `statuses: [...]` or a small `limit: 10` instead of looping `t3_thread_list` per project across many projects. Pass `settled: true` or `settled: "all"` only when asked for settled history.
- Known thread or link → `t3_thread_read` directly. Otherwise use `t3_thread_search` by topic or `t3_thread_list` for recent work. Disambiguate by `projectId`, project title and branch. Report status with the returned link. Stop there for inspection.
- For projects, use `t3_project_read` by ID or match the folder in `t3_project_list`. Separate ephemeral QA (`sky-box-*`, `mcp:*`) projects from active repositories unless asked for all.
- The tools may cover several machines. `t3_environment_links` lists them. Results then name their machine. Keep the `environmentId` with every ID you reuse. When a result has `partial: true`, name the machines that did not answer instead of calling their work absent.
- Delegate only on request. Launches run with full access and may cost credits. Use [thread operations](references/threads.md) for launching, steering, moving to another machine, model choice, paging or recovery.
- Answer authorized questions through `t3_pending_request`. Only the T3 app can grant approvals.
