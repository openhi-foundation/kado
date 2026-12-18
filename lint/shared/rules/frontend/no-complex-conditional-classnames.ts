import { getJsxAttrName, isIdentifier } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const isCnCall = (callee: Node | undefined): boolean =>
  isIdentifier(callee, "cn") || isIdentifier(callee, "clsx");

const isConditionalNode = (arg: Node): boolean =>
  arg.type === "ConditionalExpression" ||
  (arg.type === "LogicalExpression" && (arg.operator === "&&" || arg.operator === "||"));

export const noComplexConditionalClassnames = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow complex string concatenations or >= 3 conditional arguments in className / cn / clsx.",
    },
  },
  createOnce: (context: Context) => ({
    JSXAttribute: (node: Node) => {
      if (getJsxAttrName(node) !== "className") {
        return;
      }
      const val = node.value as Node | undefined;
      if (!val || val.type !== "JSXExpressionContainer" || !val.expression) {
        return;
      }
      const expr = val.expression;
      if (expr.type === "BinaryExpression" && expr.operator === "+") {
        context.report({
          node,
          message:
            "Complex concatenation in className attribute. Use cva() or clean cn(...) utility.",
        });
        return;
      }
      if (
        expr.type === "TemplateLiteral" &&
        Array.isArray(expr.expressions) &&
        expr.expressions.length >= 3
      ) {
        context.report({
          node,
          message:
            "Complex template literal in className attribute. Use cva() or clean cn(...) utility.",
        });
      }
    },
    CallExpression: (node: Node) => {
      if (!isCnCall(node.callee) || !Array.isArray(node.arguments)) {
        return;
      }
      const conditionalArgs = node.arguments.filter(isConditionalNode);
      if (conditionalArgs.length >= 3) {
        const fnName = typeof node.callee?.name === "string" ? node.callee.name : "cn";
        context.report({
          node,
          message: `Too many conditional arguments in ${fnName}(...) (${conditionalArgs.length} conditionals). Use cva() recipes for styling variants.`,
        });
      }
    },
  }),
};
