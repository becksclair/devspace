// Child-process environment rules for oxlint.
//
// Enforces the security invariant in AGENTS.md: child processes spawned from src/ must receive
// an explicit filtered environment from src/shell-environment.ts rather than inheriting or
// hand-copying process.env.

const CHILD_PROCESS_MODULES = new Set(["node:child_process", "child_process"]);
const SPAWN_EXPORTS = new Set(["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"]);
const EXEC_ONLY = new Set(["exec", "execSync"]);
const OBJECT_COPY_METHODS = new Set(["entries", "keys", "values", "assign"]);

function unwrap(node) {
  let current = node;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "ParenthesizedExpression")
  ) {
    current = current.expression;
  }

  return current;
}

function isProcessEnv(node) {
  const expr = unwrap(node);

  return (
    expr?.type === "MemberExpression" &&
    !expr.computed &&
    expr.object?.type === "Identifier" &&
    expr.object.name === "process" &&
    expr.property?.type === "Identifier" &&
    expr.property.name === "env"
  );
}

function containsRawProcessEnv(node, isRawBinding = () => false) {
  const expr = unwrap(node);
  if (!expr) return false;
  if (isProcessEnv(expr)) return true;
  if (expr.type === "Identifier" && isRawBinding(expr.name)) return true;

  if (expr.type === "ObjectExpression") {
    return expr.properties.some(
      (prop) => prop.type === "SpreadElement" && containsRawProcessEnv(prop.argument, isRawBinding),
    );
  }
  if (expr.type === "ConditionalExpression") {
    return containsRawProcessEnv(expr.consequent, isRawBinding) || containsRawProcessEnv(expr.alternate, isRawBinding);
  }
  if (expr.type === "LogicalExpression") {
    return containsRawProcessEnv(expr.left, isRawBinding) || containsRawProcessEnv(expr.right, isRawBinding);
  }

  if (expr.type === "CallExpression") {
    const callee = unwrap(expr.callee);
    if (
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      callee.object?.type === "Identifier" &&
      callee.object.name === "Object" &&
      callee.property?.type === "Identifier" &&
      callee.property.name === "assign"
    ) {
      return expr.arguments.some((arg) => containsRawProcessEnv(arg, isRawBinding));
    }
  }

  return false;
}

function isFunctionBodyBlock(node) {
  const parent = node.parent;

  return (
    parent &&
    (parent.type === "FunctionDeclaration" ||
      parent.type === "FunctionExpression" ||
      parent.type === "ArrowFunctionExpression" ||
      parent.type === "CatchClause") &&
    parent.body === node
  );
}

function isStdioTransportModule(source) {
  return typeof source === "string" && (source.endsWith("/client/stdio") || source.endsWith("/client/stdio.js"));
}

function isFunctionNode(node) {
  return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";
}

function findEnvProperty(objectNode) {
  for (const prop of objectNode.properties) {
    if (prop.type !== "Property" || prop.computed) continue;
    if (prop.key?.type === "Identifier" && prop.key.name === "env") return prop;
    if (prop.key?.type === "Literal" && prop.key.value === "env") return prop;
  }

  return undefined;
}

function requireChildProcessCall(init) {
  const expr = unwrap(init);
  if (expr?.type !== "CallExpression") return undefined;
  if (expr.callee?.type !== "Identifier" || expr.callee.name !== "require") return undefined;

  const first = expr.arguments[0];
  if (first?.type === "Literal" && CHILD_PROCESS_MODULES.has(first.value)) return expr;

  return undefined;
}

/** `require("node:child_process").execFileSync` → `"execFileSync"`, else undefined. */
function requireChildProcessMemberKind(node) {
  const expr = unwrap(node);
  if (expr?.type !== "MemberExpression" || expr.computed) return undefined;
  if (expr.property?.type !== "Identifier" || !SPAWN_EXPORTS.has(expr.property.name)) return undefined;
  if (!requireChildProcessCall(expr.object)) return undefined;

  return expr.property.name;
}

const requireFiltered = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require child processes to pass a filtered environment from src/shell-environment.ts instead of inheriting or copying process.env.",
    },
    messages: {
      missingEnv:
        "Pass an explicit filtered `env` from src/shell-environment.ts (currentShellEnvironment, bridgeChildEnvironment, or gitChildEnvironment) instead of inheriting process.env.",
      rawEnv:
        "Do not pass or copy raw process.env into child processes; build `env` with currentShellEnvironment, bridgeChildEnvironment, or gitChildEnvironment from src/shell-environment.ts.",
      copyProcessEnv:
        "Do not copy or enumerate process.env directly; use createShellRuntime, bridgeChildEnvironment, or gitChildEnvironment from src/shell-environment.ts.",
    },
  },
  create(context) {
    // Local binding name -> original child_process export name (e.g. "execFile").
    const spawnBindings = new Map();
    const childProcessNamespaces = new Set();
    const promisifyNames = new Set();
    const stdioTransportNames = new Set();
    // Scope stack: each frame is { kind: "function" | "block", bindings: Map<name, isRaw> }.
    // `var` lands on the nearest function frame so loop heads cannot drop it on exit.
    const rawEnvScopes = [{ kind: "function", bindings: new Map() }];

    function pushEnvScope(kind = "block") {
      rawEnvScopes.push({ kind, bindings: new Map() });
    }

    function popEnvScope() {
      rawEnvScopes.pop();
    }

    function declareEnvBinding(name, isRaw, declarationKind = "let") {
      if (declarationKind === "var") {
        for (let index = rawEnvScopes.length - 1; index >= 0; index -= 1) {
          if (rawEnvScopes[index].kind === "function") {
            // Once a var name is raw, keep it raw. A later conditional
            // `var env = filtered()` must not clear an earlier process.env taint.
            const existing = rawEnvScopes[index].bindings.get(name);
            rawEnvScopes[index].bindings.set(name, existing === true ? true : isRaw);

            return;
          }
        }
      }

      rawEnvScopes[rawEnvScopes.length - 1].bindings.set(name, isRaw);
    }

    function isRawEnvBinding(name) {
      for (let index = rawEnvScopes.length - 1; index >= 0; index -= 1) {
        if (rawEnvScopes[index].bindings.has(name)) return rawEnvScopes[index].bindings.get(name);
      }

      return false;
    }

    function declareParams(params) {
      for (const param of params ?? []) {
        if (param.type === "Identifier") declareEnvBinding(param.name, false);
      }
    }

    function enterFunctionScope(node) {
      pushEnvScope("function");
      declareParams(node.params);
    }

    function isRawEnvValue(node) {
      return containsRawProcessEnv(node, isRawEnvBinding);
    }

    function isNullishEnv(node) {
      const expr = unwrap(node);
      if (!expr) return false;
      if (expr.type === "Literal" && expr.value === null) return true;
      if (expr.type === "Identifier" && expr.name === "undefined") return true;

      return false;
    }

    function checkOptions(reportNode, optionsNode) {
      const opts = unwrap(optionsNode);
      if (!opts || opts.type !== "ObjectExpression") {
        context.report({ node: reportNode, messageId: "missingEnv" });

        return;
      }

      const envProp = findEnvProperty(opts);
      if (!envProp) {
        context.report({ node: reportNode, messageId: "missingEnv" });

        return;
      }

      if (isNullishEnv(envProp.value)) {
        context.report({ node: envProp.value, messageId: "missingEnv" });

        return;
      }

      if (isRawEnvValue(envProp.value)) {
        context.report({ node: envProp.value, messageId: "rawEnv" });
      }
    }

    function optionsArgForSpawn(kind, args) {
      if (EXEC_ONLY.has(kind)) {
        return args.length >= 2 && !isFunctionNode(args[1]) ? args[1] : undefined;
      }
      if (args.length >= 2 && unwrap(args[1])?.type === "ObjectExpression") {
        return args[1];
      }
      if (args.length >= 3 && !isFunctionNode(args[2])) {
        return args[2];
      }

      return undefined;
    }

    function checkSpawnCall(node, kind) {
      checkOptions(node, optionsArgForSpawn(kind, node.arguments));
    }

    return {
      FunctionDeclaration: enterFunctionScope,
      "FunctionDeclaration:exit": popEnvScope,
      FunctionExpression: enterFunctionScope,
      "FunctionExpression:exit": popEnvScope,
      ArrowFunctionExpression: enterFunctionScope,
      "ArrowFunctionExpression:exit": popEnvScope,
      // Loop/class heads bind outside the body block; give them their own scope so a
      // non-raw loop binding cannot overwrite an outer raw process.env alias.
      ForStatement: pushEnvScope,
      "ForStatement:exit": popEnvScope,
      ForInStatement: pushEnvScope,
      "ForInStatement:exit": popEnvScope,
      ForOfStatement: pushEnvScope,
      "ForOfStatement:exit": popEnvScope,
      // Static-block `var` is scoped to the block, so treat it as a var boundary.
      StaticBlock() {
        pushEnvScope("function");
      },
      "StaticBlock:exit": popEnvScope,
      CatchClause(node) {
        pushEnvScope();
        if (node.param?.type === "Identifier") declareEnvBinding(node.param.name, false);
      },
      "CatchClause:exit": popEnvScope,
      BlockStatement(node) {
        if (isFunctionBodyBlock(node)) return;

        pushEnvScope();
      },
      "BlockStatement:exit"(node) {
        if (isFunctionBodyBlock(node)) return;

        popEnvScope();
      },

      ImportDeclaration(node) {
        const source = node.source?.value;
        if (CHILD_PROCESS_MODULES.has(source)) {
          for (const spec of node.specifiers) {
            if (spec.type === "ImportSpecifier" && SPAWN_EXPORTS.has(spec.imported.name)) {
              spawnBindings.set(spec.local.name, spec.imported.name);
            } else if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
              childProcessNamespaces.add(spec.local.name);
            }
          }

          return;
        }
        if (source === "node:util" || source === "util") {
          for (const spec of node.specifiers) {
            if (spec.type === "ImportSpecifier" && spec.imported.name === "promisify") {
              promisifyNames.add(spec.local.name);
            }
          }

          return;
        }

        if (isStdioTransportModule(source)) {
          for (const spec of node.specifiers) {
            if (spec.type === "ImportSpecifier" && spec.imported.name === "StdioClientTransport") {
              stdioTransportNames.add(spec.local.name);
            }
          }
        }
      },

      VariableDeclarator(node) {
        if (!node.init) return;

        if (node.id.type === "Identifier") {
          const declarationKind = node.parent?.kind === "var" ? "var" : "let";
          declareEnvBinding(node.id.name, containsRawProcessEnv(node.init, isRawEnvBinding), declarationKind);
        }

        // Track `const { execFileSync } = require("node:child_process")`.
        if (requireChildProcessCall(node.init)) {
          if (node.id.type === "ObjectPattern") {
            for (const prop of node.id.properties) {
              if (
                prop.type === "Property" &&
                prop.key?.type === "Identifier" &&
                SPAWN_EXPORTS.has(prop.key.name) &&
                prop.value?.type === "Identifier"
              ) {
                spawnBindings.set(prop.value.name, prop.key.name);
              }
            }
          } else if (node.id.type === "Identifier") {
            childProcessNamespaces.add(node.id.name);
          }

          return;
        }

        // Track `const execFileSync = require("node:child_process").execFileSync`.
        const memberKind = requireChildProcessMemberKind(node.init);
        if (node.id.type === "Identifier" && memberKind) {
          spawnBindings.set(node.id.name, memberKind);

          return;
        }

        // Track `const execFileAsync = promisify(execFile)`.
        const init = unwrap(node.init);
        if (
          node.id.type === "Identifier" &&
          init?.type === "CallExpression" &&
          init.callee?.type === "Identifier" &&
          promisifyNames.has(init.callee.name) &&
          init.arguments.length >= 1
        ) {
          const target = unwrap(init.arguments[0]);
          if (target?.type === "Identifier" && spawnBindings.has(target.name)) {
            spawnBindings.set(node.id.name, spawnBindings.get(target.name));
          } else if (
            target?.type === "MemberExpression" &&
            !target.computed &&
            target.object?.type === "Identifier" &&
            childProcessNamespaces.has(target.object.name) &&
            target.property?.type === "Identifier" &&
            SPAWN_EXPORTS.has(target.property.name)
          ) {
            spawnBindings.set(node.id.name, target.property.name);
          }
        }
      },

      CallExpression(node) {
        const callee = unwrap(node.callee);

        // Reject Object.entries/keys/values/assign(process.env) outside src/shell-environment.ts.
        if (
          callee?.type === "MemberExpression" &&
          !callee.computed &&
          callee.object?.type === "Identifier" &&
          callee.object.name === "Object" &&
          callee.property?.type === "Identifier" &&
          OBJECT_COPY_METHODS.has(callee.property.name) &&
          node.arguments.some((arg) => isRawEnvValue(arg))
        ) {
          context.report({ node, messageId: "copyProcessEnv" });

          return;
        }

        if (callee?.type === "Identifier" && spawnBindings.has(callee.name)) {
          checkSpawnCall(node, spawnBindings.get(callee.name));

          return;
        }

        const requireMemberKind = requireChildProcessMemberKind(callee);
        if (requireMemberKind) {
          checkSpawnCall(node, requireMemberKind);

          return;
        }

        if (
          callee?.type === "MemberExpression" &&
          !callee.computed &&
          callee.object?.type === "Identifier" &&
          childProcessNamespaces.has(callee.object.name) &&
          callee.property?.type === "Identifier" &&
          SPAWN_EXPORTS.has(callee.property.name)
        ) {
          checkSpawnCall(node, callee.property.name);
        }
      },

      NewExpression(node) {
        const callee = unwrap(node.callee);
        if (callee?.type === "Identifier" && stdioTransportNames.has(callee.name)) {
          checkOptions(node, node.arguments[0]);
        }
      },
    };
  },
};

export default {
  meta: { name: "child-env" },
  rules: { "require-filtered": requireFiltered },
};
