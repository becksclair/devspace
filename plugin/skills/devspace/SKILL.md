---
name: devspace
description: Use for direct DevSpace repository work, machine selection, checkout isolation, file operations, binary transfers and terminals.
---

# Work in DevSpace

1. Keep control in chat unless asked to delegate. Skip workspace setup for T3 or UI alone. Reuse the public `workspaceId` or call `open_workspace` once. For machine choice or parallel edits see [checkout modes](references/checkout.md).
2. Check the returned root, machine, access and warnings. Follow supplied guidance. Read applicable nested `availableAgentsFiles` and matching skills only when missing from context.
3. Keep inspection read-only. Batch text ranges with `multi_read`, check each result and edit only unique matches. For original binary bytes use `download_file` or `upload_file` on that workspace. See [binary transfers](references/transfers.md) for attachments, resume and abort. For [large reads, command choice or interrupted jobs](references/operations.md), use the session's advertised tools.
4. Validate edits, then `show_changes` once per batch when available. End owned sessions with `close_workspace` after checking shared work and terminals. Report retained paths.
