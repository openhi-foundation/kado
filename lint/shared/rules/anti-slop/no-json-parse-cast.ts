import type { AstNode, RuleContext } from "./ast-types.ts";
import { getPropName, unwrapParens } from "./mimicry-helpers.ts";

function isJsonObject(node: AstNode | undefined): boolean {
  const obj = unwrapParens(node);
  if (!obj) {
    return false;
  }

  if (obj.type === "Identifier") {
    return obj.name === "JSON";
  }

  if (obj.type !== "MemberExpression" || obj.computed || getPropName(obj.property) !== "JSON") {
    return false;
  }

  return (
    obj.object?.type === "Identifier" &&
    (obj.object.name === "globalThis" || obj.object.name === "window")
  );
}

function isJsonParseCall(node: AstNode | undefined): boolean {
  const expr = unwrapParens(node);
  if (!expr || expr.type !== "CallExpression") {
    return false;
  }

  const callee = unwrapParens(expr.callee);
  if (!callee || callee.type !== "MemberExpression" || callee.computed) {
    return false;
  }

  return getPropName(callee.property) === "parse" && isJsonObject(callee.object);
}

export const noJsonParseCastRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow casting JSON.parse(...) results with `as` or `<T>` instead of validating with Zod.",
    },
    messages: {
      jsonParseCast:
        "Do not cast `JSON.parse(...)` with `as T` (or launder it via `unknown` + a shallow `x is T` guard). Parse directly through a Zod 4 schema (`schema.safeParse(JSON.parse(...))`) or an explicit multi-field structural decoder.",
    },
  },
  createOnce: (context: RuleContext) => {
    const check = (node: AstNode) => {
      if (node.typeAnnotation?.type === "TSUnknownKeyword") {
        return;
      }

      if (isJsonParseCall(node.expression)) {
        context.report({ node, messageId: "jsonParseCast" });
      }
    };

    return { TSAsExpression: check, TSTypeAssertion: check };
  },
};
