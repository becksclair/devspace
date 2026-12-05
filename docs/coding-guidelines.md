# Coding guidelines

These apply to every TypeScript, JavaScript, CSS, and test file in the repository. `bun run format` applies the mechanical parts; `bun run verify` (what CI runs) rejects drift.

## Formatting

[oxfmt](https://oxc.rs/docs/guide/usage/formatter) formats code with a 120-column width; [`.oxfmtrc.json`](../.oxfmtrc.json) holds the settings. It deliberately skips:

- Markdown, because docs and plans are authored prose and `CHANGELOG.md` is generated.
- HTML, where whitespace can reach the rendered page.
- `package.json`, which `bun add` and `scripts/versioned-build.mjs` write.
- The captured T3 fixtures in `src/testing/*.json`, which must stay byte-for-byte as captured.

Don't hand-format around the formatter. If its output reads badly, restructure the code (extract a variable, split a condition) rather than fighting the line breaks.

## Semantic spacing

Group adjacent lines that serve one purpose. Leave one blank line where the reader moves to a different responsibility: from checking input to acting on it, from doing work to returning its result, from test setup to the action, from asserting to the next step. Keep related lines together: a run of guards, a label with its control, a declaration with the line that immediately consumes it.

### What `bun run format` inserts

Three transitions are enforced by lint rules whose fixes `bun run format` applies. The two `spacing/*` rules live in [`tools/lint/spacing-plugin.mjs`](../tools/lint/spacing-plugin.mjs), with tests beside it; the return rule is `@stylistic/padding-line-between-statements`.

| Rule | Boundary | Stays together |
|---|---|---|
| `spacing/guard` | After a guard clause, before the work it protects. A guard is an `if` without `else` whose branch ends in `return`, `throw`, `break`, or `continue`. | Consecutive guards. |
| `@stylistic/padding-line-between-statements` | Before a `return` that follows other statements in the same block. | A `return` that is the block's only statement. |
| `spacing/assertions` | After a run of `node:assert` calls, before the next step. The rule finds assertions by the binding imported from `node:assert` or `node:assert/strict`, not by the name `assert`. | Consecutive assertions, and an action with the assertions that follow it. |

The worked example is root authorization:

- [`authorizeWorkspacePath` in `src/roots.ts`](../src/roots.ts), which authorizes the folder that `open_workspace` opens: the two guards sit together, a blank line separates them from the canonicalization they protect, and another separates the policy check from the `return`. `authorizeWorkspaceTarget` beside it, which authorizes each workspace-relative read and write, follows the same shape.
- [`src/executor-root-policy.test.ts`](../src/executor-root-policy.test.ts): each action is followed by its assertions, and a blank line opens the next step.

```ts
const logicalPolicy = longestLogicalPolicy(logicalPath, policies);
if (!logicalPolicy) {
  throw new AccessDeniedError(`Path is outside configured logical roots: ${inputPath}`);
}
if (!options.allowMissing && !existsSync(logicalPath)) {
  throw new AccessDeniedError(`Path does not exist: ${inputPath}`);
}

const canonicalPath = canonicalTarget(logicalPath);
```

### What needs judgment

The rules never remove a blank line, and they don't decide every boundary. Use judgment for:

- **Other changes of responsibility** inside a function, such as building a request and then sending it, or computing a value and then logging it.
- **Test setup before the action.** The assertion rule spaces the end of each step; where the setup of a test ends is yours to mark.
- **Markup regions.** In JSX, separate a heading, a form, feedback, and results with a blank line; keep a label with its control. The review card in [`src/ui/workspace-view.tsx`](../src/ui/workspace-view.tsx) separates its header, its file summary, and its "show more" action. JSX ignores whitespace between elements on separate lines, so these gaps never change the rendered output.

A blank line you add for one of these reasons survives `bun run format`.

## Lint

`bun run lint` runs [oxlint](https://oxc.rs/docs/guide/usage/linter) with the correctness category, React hooks rules, and the spacing rules ([`.oxlintrc.json`](../.oxlintrc.json)). `bun run format` applies only the spacing fixes ([`tools/lint/format.oxlintrc.json`](../tools/lint/format.oxlintrc.json)) and never other lint fixes, so formatting can't change behavior.

When a finding is a deliberate exception, suppress that one line and say why:

```ts
// oxlint-disable-next-line react/exhaustive-deps -- compare the inset values; the host sends a new object each time
```

`bun run lint` enforces this with `suppression/require-scoped-reason` ([`tools/lint/suppression-plugin.mjs`](../tools/lint/suppression-plugin.mjs)) and fails on stale suppressions via `--report-unused-disable-directives`. Don't disable a rule for a whole file or the whole project to quiet one site.
