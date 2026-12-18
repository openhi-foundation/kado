import { containsJsxBranch, isInsideOrContainsJsx, unwrapParens } from "./ast-types.ts";
import type { Context, Node } from "./ast-types.ts";

const shouldRequireJsxBranch = (context: Context): boolean => {
  const opt = context.options?.[0];
  return (
    typeof opt === "object" &&
    opt !== null &&
    "requireJsxBranch" in opt &&
    (opt as { requireJsxBranch?: unknown }).requireJsxBranch === true
  );
};

export const noNestedJsxTernary = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow nested ternary expressions in dynamic JSX rendering.",
    },
    schema: [
      {
        type: "object",
        properties: {
          requireJsxBranch: { type: "boolean" },
        },
        additionalProperties: false,
      },
    ],
  },
  createOnce: (context: Context) => ({
    ConditionalExpression: (node: Node) => {
      const consequentNode = Array.isArray(node.consequent) ? undefined : node.consequent;
      const consequent = unwrapParens(consequentNode);
      const alternate = unwrapParens(node.alternate ?? undefined);
      const hasNested =
        consequent?.type === "ConditionalExpression" || alternate?.type === "ConditionalExpression";

      if (!hasNested) {
        return;
      }

      const matches = shouldRequireJsxBranch(context)
        ? containsJsxBranch(consequent) || containsJsxBranch(alternate)
        : isInsideOrContainsJsx(node);

      if (matches) {
        context.report({
          node,
          message:
            "Nested ternary in JSX rendering detected. Replace with early return, component map, or subcomponent.",
        });
      }
    },
  }),
};
