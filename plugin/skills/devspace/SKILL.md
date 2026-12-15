---
name: devspace
description: Use for direct repository work through DevSpace, choosing a machine, reopening a folder, or isolating edits from an existing checkout.
---

# Work in DevSpace

1. Keep control in chat unless the user asks for an agent. For an existing workspace, check `workspace_status` with its public `workspaceId`. Otherwise call `open_workspace` once for the requested folder. Use the [checkout examples](references/checkout.md) for machine selection, parallel work or a read-only source.
2. Confirm the returned machine, root, Git state and access. Follow warnings, instructions and loaded guidance. Use the advertised file reader for relevant nested files in `availableAgentsFiles` and matching skills whose content is missing.
3. Reuse the ID. Keep inspection read-only. Batch related reads with `multi_read` when available. Prefer a persistent terminal for long jobs. Shell and terminal access can exceed file permissions, so stay inside the authorized scope.
4. Validate edits and call `show_changes` once for the batch when available. When finished, use `close_workspace` for sessions you can safely end. Check for active terminals and shared work first. Report any retained path.
