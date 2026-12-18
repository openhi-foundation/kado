import type { CreateOnceRule, ESTree } from "@oxlint/plugins";
import { unparen } from "./syntax.ts";

function isEmptyObject(node: ESTree.Expression): boolean {
  const value = unparen(node);
  return value.type === "ObjectExpression" && value.properties.length === 0;
}

export const noConditionalEmptyObjectSpreadRule: CreateOnceRule = {
  meta: {
    type: "suggestion",
    fixable: null,
    docs: {
      description:
        "Disallow object spreads that conditionally spread an empty object to omit fields.",
    },
    messages: {
      avoid:
        "This conditional spread hides property omission behind an empty object. Build the object in separate statements and add the property only when present.",
    },
  },
  createOnce: (context) => ({
    SpreadElement(node) {
      const value = unparen(node.argument);
      if (
        node.parent.type === "ObjectExpression" &&
        value.type === "ConditionalExpression" &&
        (isEmptyObject(value.consequent) || isEmptyObject(value.alternate))
      ) {
        context.report({ node, messageId: "avoid" });
      }
    },
  }),
};
