# Thread examples

**“Which model is it using?”** Call `t3_thread_configure` with just `threadId`. To choose a model, check `orchestrator_capabilities`. Refresh stale results, skip constrained providers and honor the requested model. Use the provider's `providerInstanceId` as `modelSelection.instanceId` and the model ID as `modelSelection.model`. Use only advertised options at standard speed unless asked otherwise. Report the label and verify the saved selection.

**“Start a separate fix.”** Use `t3_thread_launch` with the verified `projectId` and task message. Set `workspaceStrategy` to a worktree for independent edits. Omit its base for the project default, or use the requested remote ref with `startFromOrigin: true`. Verify the returned branch and path. A separate DevSpace checkout does not bind this thread. After a timeout, search for the launch before repeating it.

**“Branch this conversation.”** Use `t3_thread_transfer` with the fork action. The returned `targetThreadId` inherits context and waits for a message. Check the checkout before authorizing edits.

**“What happened earlier?”** Pass `earlierPosition` as `beforePosition` on the next read. For a long item, use its ID and continue from `nextTextOffset`.
