import type { AstNode, RuleContext, Scope, ScopeReference } from "./ast-types.ts";
import { getPropName, unwrapParens } from "./mimicry-helpers.ts";

const EMPTY_COLLECTION_CTORS = new Set(["Set", "Map", "WeakSet", "WeakMap"]);
const INSERT_METHODS = new Set(["push", "unshift", "add", "set", "splice"]);
const MUTATING_METHODS = new Set([
  "push",
  "unshift",
  "add",
  "set",
  "splice",
  "delete",
  "clear",
  "pop",
  "shift",
]);
const FN_EXPRESSION_TYPES = new Set(["ArrowFunctionExpression", "FunctionExpression"]);

function isFreshEmptyCollection(init: AstNode | null | undefined): boolean {
  const expr = unwrapParens(init ?? undefined);
  if (!expr) {
    return false;
  }

  if (expr.type === "ArrayExpression") {
    return (expr.elements?.length ?? 0) === 0;
  }

  if (expr.type !== "NewExpression" || (expr.arguments?.length ?? 0) > 0) {
    return false;
  }

  const callee = unwrapParens(expr.callee);
  return Boolean(
    callee &&
    callee.type === "Identifier" &&
    typeof callee.name === "string" &&
    EMPTY_COLLECTION_CTORS.has(callee.name),
  );
}

function isExportedDeclarator(node: AstNode): boolean {
  const decl = node.parent;
  return Boolean(
    decl && decl.type === "VariableDeclaration" && decl.parent?.type === "ExportNamedDeclaration",
  );
}

function isDiscardedExprResult(expr: AstNode): boolean {
  let curr: AstNode | null | undefined = expr.parent;
  while (
    curr &&
    (curr.type === "ChainExpression" ||
      (curr.type === "UnaryExpression" && curr.operator === "void"))
  ) {
    curr = curr.parent;
  }

  if (!curr) {
    return false;
  }

  if (curr.type === "ExpressionStatement") {
    return true;
  }

  if (curr.type === "ArrowFunctionExpression" && curr.body === expr) {
    const outer = curr.parent;
    return Boolean(
      outer && outer.type === "CallExpression" && outer.parent?.type === "ExpressionStatement",
    );
  }

  return false;
}

function classifyMutationReference(ref: ScopeReference): "insert" | "mutate" | "read" {
  const id = ref.identifier;
  const parent = id.parent;
  if (!parent || parent.type !== "MemberExpression" || parent.object !== id) {
    return "read";
  }

  if (parent.computed) {
    const assign = parent.parent;
    if (
      assign?.type === "AssignmentExpression" &&
      assign.left === parent &&
      isDiscardedExprResult(assign)
    ) {
      return "insert";
    }

    return "read";
  }

  const method = getPropName(parent.property);
  if (!method || !MUTATING_METHODS.has(method)) {
    return "read";
  }

  const call = parent.parent;
  if (
    !call ||
    call.type !== "CallExpression" ||
    call.callee !== parent ||
    !isDiscardedExprResult(call)
  ) {
    return "read";
  }

  return INSERT_METHODS.has(method) ? "insert" : "mutate";
}

function hasOnlyDiscardedMutations(allRefs: ScopeReference[]): boolean {
  const refs = allRefs.filter((ref) => !ref.init);
  if (refs.length === 0) {
    return false;
  }

  let hasInsert = false;
  for (const ref of refs) {
    const kind = classifyMutationReference(ref);
    if (kind === "read") {
      return false;
    }

    if (kind === "insert") {
      hasInsert = true;
    }
  }

  return hasInsert;
}

function resolveLocalFunction(context: RuleContext, ident: AstNode): AstNode | undefined {
  if (typeof ident.name !== "string") {
    return undefined;
  }

  let scope: Scope | null = context.sourceCode.getScope(ident);
  while (scope !== null) {
    const variable = scope.set.get(ident.name);
    if (variable && variable.defs.length > 0) {
      for (const def of variable.defs) {
        if (def.node.type === "FunctionDeclaration") {
          return def.node;
        }

        if (def.node.type === "VariableDeclarator") {
          const init = unwrapParens(def.node.init ?? undefined);
          if (init && FN_EXPRESSION_TYPES.has(init.type)) {
            return init;
          }
        }
      }

      return undefined;
    }

    scope = scope.upper;
  }

  return undefined;
}

export const noWriteOnlySinkRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow non-exported collection bindings or inline empty collections passed to write-only helper params that are mutated (.push/.add/.set) but never read, returned, or exported.",
    },
    messages: {
      writeOnlySink:
        "Collection `{{name}}` is mutated (e.g. `.push`/`.add`/`.set`) but never read, returned, or exported — creating a dead memory sink (often to dodge `landmines/no-silent-catch`). Remove the dead sink and handle, log, or rethrow the error properly.",
      writeOnlySinkArg:
        "Passing a fresh empty collection into write-only parameter `{{param}}` of `{{fn}}` discards the reference immediately — creating a dead sink (often to dodge `landmines/no-silent-catch`). Handle, log, or rethrow the error properly.",
    },
  },
  createOnce: (context: RuleContext) => ({
    VariableDeclarator: (node: AstNode) => {
      if (node.id?.type !== "Identifier" || typeof node.id.name !== "string") {
        return;
      }

      if (isExportedDeclarator(node) || !isFreshEmptyCollection(node.init)) {
        return;
      }

      const targetName = node.id.name;
      const variable = context.sourceCode
        .getDeclaredVariables(node)
        .find((v) => v.identifiers.some((ident) => ident.name === targetName));
      if (!variable) {
        return;
      }

      if (hasOnlyDiscardedMutations(variable.references)) {
        context.report({ node, messageId: "writeOnlySink", data: { name: targetName } });
      }
    },
    CallExpression: (callNode: AstNode) => {
      const callee = unwrapParens(callNode.callee);
      if (!callee || callee.type !== "Identifier" || typeof callee.name !== "string") {
        return;
      }

      const args = callNode.arguments ?? [];
      if (!args.some((arg) => isFreshEmptyCollection(arg))) {
        return;
      }

      const fnNode = resolveLocalFunction(context, callee);
      if (!fnNode) {
        return;
      }

      const declaredVars = context.sourceCode.getDeclaredVariables(fnNode);
      const params = fnNode.params ?? [];
      for (let i = 0; i < args.length && i < params.length; i++) {
        const arg = args[i];
        const param = params[i];
        if (
          !arg ||
          !isFreshEmptyCollection(arg) ||
          !param ||
          param.type !== "Identifier" ||
          typeof param.name !== "string"
        ) {
          continue;
        }

        const paramName = param.name;
        const paramVar = declaredVars.find((v) =>
          v.identifiers.some((ident) => ident.name === paramName),
        );
        if (paramVar && hasOnlyDiscardedMutations(paramVar.references)) {
          context.report({
            node: arg,
            messageId: "writeOnlySinkArg",
            data: { param: paramName, fn: callee.name },
          });
        }
      }
    },
  }),
};
