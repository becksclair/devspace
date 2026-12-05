/**
 * Oxlint JS plugin enforcing DevSpace's lint-suppression rules (`docs/coding-guidelines.md`):
 * - Use `oxlint-disable-next-line` or `oxlint-disable-line` (never `eslint-disable*` or
 *   whole-file/block `oxlint-disable`).
 * - Name at least one specific rule and explain why after `--`.
 */

const DIRECTIVE_RE = /^\s*(eslint|oxlint)-disable(-next-line|-line)?(?:\s+([\s\S]*))?$/;

function splitRuleAndReason(rest) {
  const trimmed = (rest ?? "").trim();
  const sepIndex = trimmed.indexOf("--");
  if (sepIndex === -1) return { rules: trimmed, reason: "" };

  return {
    rules: trimmed.slice(0, sepIndex).trim(),
    reason: trimmed.slice(sepIndex + 2).trim(),
  };
}

export default {
  meta: {
    name: "suppression",
  },
  rules: {
    "require-scoped-reason": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Require lint suppressions to be single-line oxlint directives with an explicit rule name and '-- <reason>'",
        },
        schema: [],
      },
      create(context) {
        return {
          Program(program) {
            for (const comment of context.sourceCode.getAllComments()) {
              const match = DIRECTIVE_RE.exec(comment.value);
              if (!match) continue;

              const [, tool, scope, rest] = match;
              // Report at Program start when a block/file `disable` directive would otherwise
              // silence diagnostics located on the comment itself.
              const reportNode = scope ? comment : program;

              if (tool === "eslint") {
                context.report({
                  node: reportNode,
                  loc: scope ? comment.loc : { line: 1, column: 0 },
                  message:
                    "Use `oxlint-disable-next-line <rule> -- <reason>` instead of `eslint-disable*` (docs/coding-guidelines.md).",
                });
                continue;
              }

              if (!scope) {
                context.report({
                  node: reportNode,
                  loc: { line: 1, column: 0 },
                  message:
                    "Do not use whole-file or block `oxlint-disable`; suppress a single line with `oxlint-disable-next-line <rule> -- <reason>` (docs/coding-guidelines.md).",
                });
                continue;
              }

              const { rules, reason } = splitRuleAndReason(rest);
              if (!rules) {
                context.report({
                  node: comment,
                  message:
                    "Specify the lint rule name in `oxlint-disable" +
                    scope +
                    " <rule> -- <reason>` (docs/coding-guidelines.md).",
                });
                continue;
              }

              if (!reason) {
                context.report({
                  node: comment,
                  message:
                    "Explain why this line is suppressed after `--`, e.g. `// oxlint-disable" +
                    scope +
                    " " +
                    rules +
                    " -- <reason>` (docs/coding-guidelines.md).",
                });
              }
            }
          },
        };
      },
    },
  },
};
