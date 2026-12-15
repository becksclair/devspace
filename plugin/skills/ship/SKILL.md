---
name: ship
description: Use for DevSpace requests to assess release readiness, ship a change, review a pull request before merge, or verify a rollout.
---

# Ship under the target repository's rules

1. Establish the requested endpoint. For a readiness check, inspect and report only. Check both origin and the actual PR base owner before applying any standing grant. Respect holds, drafts and prototype limits.
2. Read the applicable repository instructions and release skills. Identify who owns review, merge, rollout and verification. Use the [gate examples](references/gates.md) when evidence or authority differs by stage.
3. Preserve unrelated work. Review the scoped diff against the current base, run the relevant checks and record concrete results. Resolve substantive findings and recheck fixes on the final head.
4. Use the authorized forge and release path. Report the PR link, tested revision, merge revision, observed live result and any stage still pending. Never infer a deployment from a merge alone.
