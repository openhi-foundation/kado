import { isInsideOrContainsJsx, unwrapParens } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const isNestedConditional = (node: Node): boolean => {
  const consequentNode = Array.isArray(node.consequent) ? undefined : node.consequent;
  const consequent = unwrapParens(consequentNode);
  const alternate = unwrapParens(node.alternate ?? undefined);

  return (
    consequent?.type === "ConditionalExpression" || alternate?.type === "ConditionalExpression"
  );
};

export const noTernaryDerivedState = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow chained or nested ternary expressions in TS/TSX.",
    },
  },
  createOnce: (context: Context) => ({
    ConditionalExpression: (node: Node) => {
      if (!isNestedConditional(node) || isInsideOrContainsJsx(node)) {
        return;
      }

      context.report({
        node,
        message:
          "Chained/nested ternary derived state detected. Replace with a lookup table or helper function.",
      });
    },
  }),
};
