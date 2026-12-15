# Choose the checkout

Use an absolute or home-relative path. On a gateway, pass the requested machine ID or alias. Omission selects the canonical machine. An unknown name returns valid choices. Never substitute another machine on failure. T3 environment links are a different inventory.

| Goal | Choice for `open_workspace` |
| --- | --- |
| See uncommitted changes | Default checkout. Matching logical path, canonical target and mode reuse the session and baseline. |
| Separate review baseline on the same files | Checkout with `fresh: true`. Edits remain shared. |
| Independent edits at a particular commit | `mode: "worktree"` with `baseRef`. Requires writable Git metadata. Check the returned base SHA. |
| Edit from a read-only source | `mode: "isolated"` selects a worktree or independent clone. Check the returned strategy. |

Managed opens always create another directory and omit uncommitted source edits. Use `create: true` only for intentional directory creation.

Refresh stale capabilities with `workspace_status`. For a closed ID, locate any retained work before reopening. Active retained terminals block closure. Closing stops non-retained terminals and can remove a clean managed checkout. Preserve needed commits first.
