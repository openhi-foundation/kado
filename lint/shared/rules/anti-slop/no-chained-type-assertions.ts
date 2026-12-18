import type { CreateOnceRule } from "@oxlint/plugins";
import { assertion, unparen } from "./syntax.ts";

export const noChainedTypeAssertionsRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        "Disallow chained TypeScript as and angle-bracket assertions, including parenthesized chains.",
    },
    messages: {
      chained:
        "This assertion chain discards type evidence. Keep the original precise type, or parse untrusted input at its boundary before narrowing it.",
    },
  },
  createOnce(context) {
    return {
      "TSAsExpression, TSTypeAssertion"(node) {
        if (!assertion(node) || !assertion(unparen(node.expression))) {
          return;
        }
        let parent = node.parent;
        while (parent.type === "ParenthesizedExpression") {
          parent = parent.parent;
        }
        if (!assertion(parent)) {
          context.report({ node, messageId: "chained" });
        }
      },
    };
  },
};
