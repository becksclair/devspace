# Choose the checkout

Pass an absolute or home-relative path. On a gateway, supply the requested machine's exact ID or alias. Omission selects the canonical machine. If the gateway rejects the name, use the valid names it returns. Never redirect a failed request to another machine. T3 environment links describe a different set of targets.

| Request | What to pass to `open_workspace` |
| --- | --- |
| Inspect my current changes | Use the existing checkout. Matching logical path, target and mode reuse the session and review baseline. |
| Start a separate review of the same files | Add `fresh: true`. Both sessions see the same files. |
| Edit independently from a specific commit | Use `mode: "worktree"` and `baseRef`. Check the returned base SHA. |
| Make a writable copy from a read-only source | Use `mode: "isolated"`. Check whether the result is a worktree or clone. |

Managed opens create separate directories each time. Do not assume uncommitted changes follow. Create a missing directory only on request. Closing stops non-retained terminals and can remove a clean managed checkout. Preserve needed work before closing.
