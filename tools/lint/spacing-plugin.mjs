// Semantic-spacing rules for oxlint. See docs/coding-guidelines.md#semantic-spacing.
//
// Each rule requires one blank line where a statement list moves to a different
// responsibility, and its fix inserts that line. Other blank lines stay under the
// author's control: the rules never remove one.

const EXIT_TYPES = new Set(["ThrowStatement", "ReturnStatement", "ContinueStatement", "BreakStatement"]);
const ASSERT_MODULES = new Set(["node:assert", "node:assert/strict", "assert", "assert/strict"]);

function exits(node) {
  if (EXIT_TYPES.has(node.type)) return true;

  return node.type === "BlockStatement" && EXIT_TYPES.has(node.body.at(-1)?.type);
}

/** An `if` without `else` whose branch leaves the enclosing block. */
function isGuard(node) {
  return node.type === "IfStatement" && !node.alternate && exits(node.consequent);
}

/**
 * Report `next` unless a blank line separates it from `current`. A comment on
 * `current`'s last line belongs to `current`; a comment on a later line belongs
 * to `next`, so the blank line goes above it.
 */
function requireBlankLineBetween(context, current, next, messageId) {
  const source = context.sourceCode;
  let following = source.getTokenAfter(current, { includeComments: true });
  while (isComment(following) && following.loc.start.line === current.loc.end.line) {
    following = source.getTokenAfter(following, { includeComments: true });
  }

  const gap = following.loc.start.line - current.loc.end.line;
  if (gap > 1) return;

  const insertAt = gap === 0 ? following.range[0] : source.text.lastIndexOf("\n", following.range[0]) + 1;
  context.report({
    node: next,
    messageId,
    fix: (fixer) => fixer.insertTextBeforeRange([insertAt, insertAt], gap === 0 ? "\n\n" : "\n"),
  });
}

/**
 * Require a blank line after each run of statements that `inRun` accepts, before the
 * next statement. A following return is left to @stylistic/padding-line-between-statements;
 * reporting it here too would insert a second blank line at the same offset.
 */
function requireBlankLineAfterRuns(context, statements, inRun, messageId) {
  for (let index = 0; index < statements.length - 1; index++) {
    const current = statements[index];
    const next = statements[index + 1];
    if (!inRun(current) || inRun(next) || next.type === "ReturnStatement") continue;

    requireBlankLineBetween(context, current, next, messageId);
  }
}

function isComment(token) {
  return token.type === "Line" || token.type === "Block";
}

function statementListVisitors(check) {
  return {
    Program: (node) => check(node.body),
    BlockStatement: (node) => check(node.body),
    StaticBlock: (node) => check(node.body),
    SwitchCase: (node) => check(node.consequent),
  };
}

const guard = {
  meta: {
    type: "layout",
    fixable: "whitespace",
    docs: { description: "Require a blank line between a guard clause and the work it protects." },
    messages: { missing: "Add a blank line after the guard clause before the work it protects." },
  },
  create(context) {
    return statementListVisitors((statements) => requireBlankLineAfterRuns(context, statements, isGuard, "missing"));
  },
};

const assertions = {
  meta: {
    type: "layout",
    fixable: "whitespace",
    docs: { description: "Require a blank line after a run of node:assert assertions." },
    messages: { missing: "Add a blank line between these assertions and the next step." },
  },
  create(context) {
    const assertNames = new Set();
    const pending = [];

    function isAssertion(node) {
      if (node.type !== "ExpressionStatement") return false;

      let expression = node.expression;
      if (expression.type === "AwaitExpression") expression = expression.argument;
      if (expression.type !== "CallExpression") return false;

      let callee = expression.callee;
      if (callee.type === "MemberExpression") callee = callee.object;

      return callee.type === "Identifier" && assertNames.has(callee.name);
    }

    // Statement lists are checked once the whole file is read, so the assert
    // bindings are known no matter where the import sits.
    return {
      ImportDeclaration(node) {
        if (!ASSERT_MODULES.has(node.source.value)) return;

        for (const specifier of node.specifiers) assertNames.add(specifier.local.name);
      },
      ...statementListVisitors((statements) => pending.push(statements)),
      "Program:exit"() {
        if (assertNames.size === 0) return;

        for (const statements of pending) requireBlankLineAfterRuns(context, statements, isAssertion, "missing");
      },
    };
  },
};

export default {
  meta: { name: "spacing" },
  rules: { guard, assertions },
};
