# Thread operations

**Pick the smallest read.** Follow project cursors before assuming a folder is absent. Thread lists default to unsettled threads (`settled: false`); pass `settled: true` for settled threads or `settled: "all"` for both. Subagents require `includeSubagents: true` in thread lists. For older messages pass `earlierPosition` as `beforePosition`. For a clipped item use its ID and `nextTextOffset` as `textOffset`. For a complete history start at `afterPosition: -1` and advance to `nextPosition` while more remain.

**Choose a model.** Inspect with `t3_thread_configure` and just `threadId`. For a change, consult `orchestrator_capabilities` once and refresh stale results. Skip constrained providers. Map `providerInstanceId` to `modelSelection.instanceId` and the model ID to `modelSelection.model`. Use advertised options at standard speed unless asked otherwise. Verify the saved selection. Report the label and flag unavailable choices instead of substituting.

**Continue or steer.** Use `t3_thread_send` with the exact ID. Address a read-only subagent through its parent. A steer can be unread, and a queued turn can still be waiting. Inspect delivery and `t3_queue` before resending. For a fork, `t3_thread_transfer` returns a new `targetThreadId` with history. It waits for a message.

**Start independent work.** Confirm authority, then `t3_thread_launch` with the verified `projectId` and a brief covering scope, constraints, proof and stopping point. Set `workspaceStrategy` to a worktree. Omit the base for the project default or specify a remote ref with `startFromOrigin: true`. A DevSpace checkout does not bind T3. Check branch and path with `t3_worktree_list` if unclear. After a timeout, look for the launch before retrying.

**Choose a machine.** When `t3_thread_launch` accepts `environmentId`, omit it to let DevSpace place a shared project by free capacity. Pass it when the user names a machine or the work depends on one. A pinned launch that fails stays failed: report it, and never move it without asking. Retry a lost launch with the same `clientRequestId`, `projectId` and `environmentId`. Say where the work started.

**Move a thread.** When `t3_thread_move` is available and the user asks for it, pass the thread and `toEnvironmentId`. The agent continues there at once, which can cost credits. T3 refuses a thread that runs a turn: ask before you interrupt it, or wait for it to finish. When the state is "moving", repeat the same call later. If the result has an "earlierFailure", the first attempt failed and a new one started: report the reason, and stop if it fails again. Then use the new thread ID in the result, and give the user its link.

**Register an existing folder.** Check for duplicates. On explicit request use `t3_project_create` with `workspaceRoot` and `createWorkspaceRootIfMissing: false` to prevent a typo creating a folder.
