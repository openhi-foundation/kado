import type { AstNode, RuleContext } from "../anti-slop/ast-types.ts";
import { isFunctionNode, isGlobalBuiltinRef, unwrapNode } from "./ast-helpers.ts";

function collectExecutorParamNames(executor: AstNode): Set<string> | null {
  const params = executor.params ?? [];
  if (params.length < 1 || params.length > 2) {
    return null;
  }
  const names = new Set<string>();
  for (const param of params) {
    if (param.type !== "Identifier" || !param.name) {
      return null;
    }
    names.add(param.name);
  }
  return names;
}

function isParamCaptureAssignment(
  expr: AstNode | undefined,
  paramNames: ReadonlySet<string>,
): boolean {
  const unwrapped = unwrapNode(expr);
  if (!unwrapped || unwrapped.type !== "AssignmentExpression" || unwrapped.operator !== "=") {
    return false;
  }
  if (unwrapped.left?.type !== "Identifier" || !unwrapped.left.name) {
    return false;
  }
  const right = unwrapNode(unwrapped.right);
  if (!right || right.type !== "Identifier" || !right.name) {
    return false;
  }
  return paramNames.has(right.name) && unwrapped.left.name !== right.name;
}

function isPureCaptureExecutor(executor: AstNode): boolean {
  if (!isFunctionNode(executor) || executor.async) {
    return false;
  }
  const paramNames = collectExecutorParamNames(executor);
  if (!paramNames) {
    return false;
  }
  const body = executor.body;
  if (!body) {
    return false;
  }
  if (Array.isArray(body)) {
    return false;
  }
  if (body.type === "BlockStatement") {
    const stmts = body.body;
    if (!Array.isArray(stmts) || stmts.length === 0) {
      return false;
    }
    return stmts.every(
      (stmt) =>
        stmt.type === "ExpressionStatement" &&
        isParamCaptureAssignment(stmt.expression, paramNames),
    );
  }
  return isParamCaptureAssignment(body, paramNames);
}

export const preferPromiseWithResolversRule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Prefer Promise.withResolvers() over capturing resolve/reject callbacks in outer variables.",
    },
    messages: {
      preferPromiseWithResolvers:
        "Use `const { promise, resolve, reject } = Promise.withResolvers()` instead of capturing executor callbacks in outer variables (MDN Promise.withResolvers).",
    },
  },
  createOnce: (context: RuleContext) => ({
    NewExpression: (node: AstNode) => {
      if (!isGlobalBuiltinRef(context.sourceCode, node.callee, "Promise")) {
        return;
      }
      const executor = unwrapNode(node.arguments?.[0]);
      if (executor && isPureCaptureExecutor(executor)) {
        context.report({ node, messageId: "preferPromiseWithResolvers" });
      }
    },
  }),
};
