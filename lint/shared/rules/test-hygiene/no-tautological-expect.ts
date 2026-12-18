import { getPropName, isExpectCall, unwrapExpectChain, unwrapParens } from "./ast-types.ts";
import type { AstNode, RuleContext } from "./ast-types.ts";

const ALL_CAPS_CONST_RE = /^[A-Z][A-Z0-9_]{3,}$/;
const EQUAL_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual"]);
const CONST_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual", "toHaveLength", "toContain"]);
const UNARY_LITERAL_OPS = new Set(["-", "+", "!"]);

function isLiteralPrimitive(node: AstNode): boolean {
  if (node.type === "Literal") {
    return true;
  }
  if (node.type === "TemplateLiteral") {
    return (node.expressions?.length ?? 0) === 0;
  }
  if (node.type === "UnaryExpression" && UNARY_LITERAL_OPS.has(node.operator ?? "")) {
    return Boolean(node.argument && isPureLiteral(node.argument));
  }
  return false;
}

function isLiteralElement(el: AstNode | null): boolean {
  return Boolean(el && el.type !== "SpreadElement" && isPureLiteral(el));
}

function isLiteralProperty(prop: AstNode): boolean {
  return Boolean(
    prop.type === "Property" &&
    !prop.computed &&
    prop.value &&
    isPureLiteral(prop.value as AstNode),
  );
}

function isLiteralContainer(node: AstNode): boolean {
  if (node.type === "ArrayExpression") {
    return (node.elements ?? []).every(isLiteralElement);
  }
  if (node.type === "ObjectExpression") {
    return (node.properties ?? []).every(isLiteralProperty);
  }
  return false;
}

function isPureLiteral(node: AstNode | undefined | null): boolean {
  const unwrapped = unwrapParens(node);
  if (!unwrapped) {
    return false;
  }
  return isLiteralPrimitive(unwrapped) || isLiteralContainer(unwrapped);
}

function isAllCapsConst(node: AstNode | undefined | null): boolean {
  const unwrapped = unwrapParens(node);
  return Boolean(
    unwrapped && unwrapped.type === "Identifier" && ALL_CAPS_CONST_RE.test(unwrapped.name ?? ""),
  );
}

function isZToJsonSchemaCall(node: AstNode | undefined | null): boolean {
  if (!node || node.type !== "CallExpression") {
    return false;
  }
  const callee = node.callee;
  if (!callee || callee.type !== "MemberExpression" || callee.computed) {
    return false;
  }
  return (
    callee.object?.type === "Identifier" &&
    callee.object.name === "z" &&
    getPropName(callee.property) === "toJSONSchema"
  );
}

function isZToJsonSchemaTarget(node: AstNode | undefined | null): boolean {
  let curr = unwrapParens(node);
  while (curr && curr.type === "MemberExpression" && curr.object) {
    curr = unwrapParens(curr.object);
  }
  return isZToJsonSchemaCall(curr);
}

function checkExpectCall(context: RuleContext, node: AstNode): void {
  const arg = unwrapParens(node.arguments?.[0]);
  if (arg && isZToJsonSchemaTarget(arg)) {
    context.report({ node, messageId: "zToJsonSchema" });
  }
}

function checkMatcherCall(context: RuleContext, node: AstNode): void {
  const callee = node.callee;
  if (!callee || callee.type !== "MemberExpression" || callee.computed) {
    return;
  }
  const matcher = getPropName(callee.property);
  const expectNode = unwrapExpectChain(callee.object);
  if (!matcher || !expectNode || !isExpectCall(expectNode)) {
    return;
  }

  const actual = unwrapParens(expectNode.arguments?.[0]);
  const expected = unwrapParens(node.arguments?.[0]);
  if (EQUAL_MATCHERS.has(matcher) && isPureLiteral(actual) && isPureLiteral(expected)) {
    context.report({ node, messageId: "literalCompare" });
    return;
  }
  if (CONST_MATCHERS.has(matcher) && isAllCapsConst(actual)) {
    context.report({ node, messageId: "staticConst" });
  }
}

export const noTautologicalExpectRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow tautological assertions on literals, static constants, and z.toJSONSchema().",
    },
    messages: {
      literalCompare:
        "Remove tautological `expect(<literal>)` assertion comparing static literals.",
      staticConst:
        "Do not assert directly on a static ALL_CAPS constant; test the function or behavior under test.",
      zToJsonSchema:
        "Do not assert on `z.toJSONSchema(...)`; do not test Zod built-in serialization.",
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      if (isExpectCall(node)) {
        checkExpectCall(context, node);
        return;
      }
      checkMatcherCall(context, node);
    },
  }),
};
