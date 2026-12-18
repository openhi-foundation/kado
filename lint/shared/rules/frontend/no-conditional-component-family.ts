import { getNodeIdentifierName, unwrapParens } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const isConditionalComponentExpr = (child: Node): boolean => {
  if (child.type !== "JSXExpressionContainer") {
    return false;
  }

  const expr = unwrapParens(child.expression);
  if (!expr || expr.type !== "LogicalExpression" || expr.operator !== "&&") {
    return false;
  }

  const right = unwrapParens(expr.right);
  if (!right || right.type !== "JSXElement") {
    return false;
  }

  const tagName = getNodeIdentifierName(right.openingElement);
  return Boolean(tagName && /^[A-Z]/.test(tagName));
};

const checkJsxChildren = (context: Context, node: Node): void => {
  const children = Array.isArray(node.children) ? node.children : [];
  const matches = children.filter(isConditionalComponentExpr);

  if (matches.length >= 3) {
    const target = matches[2] ?? matches[0];
    if (target) {
      context.report({
        node: target,
        message: `Scattered {condition && <Component />} family detected (${matches.length} conditional sibling components). Replace with a typed component registry and ordered key list.`,
      });
    }
  }
};

export const noConditionalComponentFamily = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow >=3 sibling {condition && <PascalComponent />} expressions; use a typed component registry.",
    },
  },
  createOnce: (context: Context) => ({
    JSXElement: (node: Node) => checkJsxChildren(context, node),
    JSXFragment: (node: Node) => checkJsxChildren(context, node),
  }),
};
