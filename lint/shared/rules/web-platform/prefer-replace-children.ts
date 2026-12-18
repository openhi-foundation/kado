import type { AstNode, RuleContext } from "../anti-slop/ast-types.ts";
import { getMemberPropName, getStaticStringValue, unwrapNode } from "./ast-helpers.ts";

const CHILD_ACCESS_PROPS = new Set(["firstChild", "lastChild"]);
const CHILD_REMOVE_METHODS = new Set(["removeChild", "remove"]);

function isChildExistenceTest(testNode: AstNode | undefined): boolean {
  let curr = unwrapNode(testNode);
  while (curr?.type === "UnaryExpression" && curr.operator === "!") {
    curr = unwrapNode(curr.argument);
  }
  if (
    curr?.type === "CallExpression" &&
    curr.callee?.type === "Identifier" &&
    curr.callee.name === "Boolean"
  ) {
    curr = unwrapNode(curr.arguments?.[0]);
  }
  if (curr?.type === "BinaryExpression" && (curr.operator === "!==" || curr.operator === "!=")) {
    const left = unwrapNode(curr.left);
    const right = unwrapNode(curr.right);
    if (right?.type === "Literal" && right.value === null) {
      curr = left;
    } else if (left?.type === "Literal" && left.value === null) {
      curr = right;
    }
  }
  if (!curr || curr.type !== "MemberExpression") {
    return false;
  }
  const prop = getMemberPropName(curr);
  return Boolean(prop && CHILD_ACCESS_PROPS.has(prop));
}

function isSingleChildRemoveBody(body: AstNode | AstNode[] | undefined): boolean {
  if (!body || Array.isArray(body)) {
    return false;
  }
  let stmt: AstNode | undefined = body;
  if (body.type === "BlockStatement") {
    stmt = Array.isArray(body.body) && body.body.length === 1 ? body.body[0] : undefined;
  }
  if (!stmt || stmt.type !== "ExpressionStatement") {
    return false;
  }
  const expr = unwrapNode(stmt.expression);
  if (!expr || expr.type !== "CallExpression") {
    return false;
  }
  const prop = getMemberPropName(unwrapNode(expr.callee));
  return Boolean(prop && CHILD_REMOVE_METHODS.has(prop));
}

export const preferReplaceChildrenRule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Prefer element.replaceChildren() over innerHTML = '' or child-removal while loops.",
    },
    messages: {
      preferReplaceChildren:
        "Use `element.replaceChildren()` instead of assigning `innerHTML = ''` or looping over `firstChild`/`removeChild` (MDN Element.replaceChildren).",
    },
  },
  createOnce: (_context: RuleContext) => ({
    AssignmentExpression: (node: AstNode) => {
      if (node.operator !== "=" || node.parent?.type === "AssignmentExpression") {
        return;
      }
      if (getMemberPropName(unwrapNode(node.left)) !== "innerHTML") {
        return;
      }
      if (getStaticStringValue(node.right) === "") {
        _context.report({ node, messageId: "preferReplaceChildren" });
      }
    },
    WhileStatement: (node: AstNode) => {
      if (isChildExistenceTest(node.test) && isSingleChildRemoveBody(node.body)) {
        _context.report({ node, messageId: "preferReplaceChildren" });
      }
    },
  }),
};
