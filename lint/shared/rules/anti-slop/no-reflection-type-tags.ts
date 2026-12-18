import type { AstNode, RuleContext } from "./ast-types.ts";
import { getPropName, unwrapParens } from "./mimicry-helpers.ts";

function isObjectPrototype(node: AstNode | undefined): boolean {
  const expr = unwrapParens(node);
  if (!expr) {
    return false;
  }

  if (expr.type === "ObjectExpression" && (expr.properties?.length ?? 0) === 0) {
    return true;
  }

  if (
    expr.type !== "MemberExpression" ||
    expr.computed ||
    getPropName(expr.property) !== "prototype"
  ) {
    return false;
  }

  const obj = unwrapParens(expr.object);
  return obj?.type === "Identifier" && obj.name === "Object";
}

function isObjectToStringCall(node: AstNode): boolean {
  const callee = unwrapParens(node.callee);
  if (!callee || callee.type !== "MemberExpression" || callee.computed) {
    return false;
  }

  if (getPropName(callee.property) !== "call") {
    return false;
  }

  const target = unwrapParens(callee.object);
  if (!target || target.type !== "MemberExpression" || target.computed) {
    return false;
  }

  return getPropName(target.property) === "toString" && isObjectPrototype(target.object);
}

function isObjectCoercionCall(node: AstNode | undefined, identName: string): boolean {
  const expr = unwrapParens(node);
  if (!expr || expr.type !== "CallExpression") {
    return false;
  }

  const callee = unwrapParens(expr.callee);
  if (!callee || callee.type !== "Identifier" || callee.name !== "Object") {
    return false;
  }

  const arg = unwrapParens(expr.arguments?.[0]);
  return Boolean(arg && arg.type === "Identifier" && arg.name === identName);
}

function isObjectIdentityComparison(node: AstNode): boolean {
  if (
    node.operator !== "===" &&
    node.operator !== "!==" &&
    node.operator !== "==" &&
    node.operator !== "!="
  ) {
    return false;
  }

  const left = unwrapParens(node.left);
  const right = unwrapParens(node.right);

  if (
    left?.type === "Identifier" &&
    typeof left.name === "string" &&
    isObjectCoercionCall(right, left.name)
  ) {
    return true;
  }

  return (
    right?.type === "Identifier" &&
    typeof right.name === "string" &&
    isObjectCoercionCall(left, right.name)
  );
}

export const noReflectionTypeTagsRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow Object.prototype.toString.call(...) and x !== Object(x) runtime type-tag hacks used to evade no-runtime-typeof.",
    },
    messages: {
      reflectionTypeTag:
        "Do not disguise runtime type checks using `Object.prototype.toString.call(...)` or `Object(x)` comparisons. Decode untrusted data with Zod 4 (`schema.safeParse`, `z.discriminatedUnion`, `z.json()`), use `cause instanceof Error` (allowed by `@nkzw/no-instanceof` and valid in ES2023 & ESNext; or `Error.isError(cause)` on ESNext/Bun) for errors, or narrow an explicitly annotated TypeScript union (e.g. `string | Buffer`) with direct `typeof`.",
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      if (isObjectToStringCall(node)) {
        context.report({ node, messageId: "reflectionTypeTag" });
      }
    },
    BinaryExpression: (node: AstNode) => {
      if (isObjectIdentityComparison(node)) {
        context.report({ node, messageId: "reflectionTypeTag" });
      }
    },
  }),
};
