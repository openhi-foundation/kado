import type { AstNode, RuleContext } from "../anti-slop/ast-types.ts";
import { isGlobalBuiltinRef } from "./ast-helpers.ts";

function isDiscardedExpression(node: AstNode): boolean {
  const parent = node.parent;
  if (!parent) {
    return false;
  }
  if (parent.type === "ExpressionStatement") {
    return true;
  }
  return parent.type === "UnaryExpression" && parent.operator === "void";
}

export const preferUrlCanParseRule = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Prefer URL.canParse(input, base?) over discarding new URL(...) for validation.",
    },
    messages: {
      preferUrlCanParse:
        "Use `URL.canParse(input, base?)` instead of discarding `new URL(...)` for validation (MDN URL.canParse).",
    },
  },
  createOnce: (context: RuleContext) => ({
    NewExpression: (node: AstNode) => {
      if (!isGlobalBuiltinRef(context.sourceCode, node.callee, "URL")) {
        return;
      }
      if (isDiscardedExpression(node)) {
        context.report({ node, messageId: "preferUrlCanParse" });
      }
    },
  }),
};
