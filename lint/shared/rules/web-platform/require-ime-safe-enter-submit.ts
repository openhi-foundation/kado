import type { AstNode, RuleContext } from "../anti-slop/ast-types.ts";
import {
  getMemberPropName,
  getStaticStringValue,
  isFunctionNode,
  unwrapNode,
} from "./ast-helpers.ts";

type JsxAttrNode = Omit<AstNode, "name" | "value"> & {
  name?: string | { type?: string; name?: string };
  value?: AstNode | null;
};

const NESTED_FN_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

function visitAst(node: AstNode | undefined | null, visitor: (n: AstNode) => void): void {
  if (!node || typeof node !== "object") {
    return;
  }
  visitor(node);
  for (const [key, val] of Object.entries(node)) {
    if (key === "parent" || !val || typeof val !== "object") {
      continue;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && "type" in item) {
          const child = item as AstNode;
          if (!NESTED_FN_TYPES.has(child.type)) {
            visitAst(child, visitor);
          }
        }
      }
    } else if ("type" in val) {
      const child = val as AstNode;
      if (!NESTED_FN_TYPES.has(child.type)) {
        visitAst(child, visitor);
      }
    }
  }
}

function isEventKeyEnterComparison(node: AstNode, eventName: string): boolean {
  if (node.type !== "BinaryExpression" || (node.operator !== "===" && node.operator !== "==")) {
    return false;
  }
  const left = unwrapNode(node.left);
  const right = unwrapNode(node.right);
  const checkSide = (member: AstNode | undefined, literal: AstNode | undefined): boolean => {
    if (!member || member.type !== "MemberExpression" || getMemberPropName(member) !== "key") {
      return false;
    }
    const obj = unwrapNode(member.object);
    return (
      obj?.type === "Identifier" &&
      obj.name === eventName &&
      getStaticStringValue(literal) === "Enter"
    );
  };
  return checkSide(left, right) || checkSide(right, left);
}

function testHasModifierBypass(testNode: AstNode, eventName: string): boolean {
  let found = false;
  visitAst(testNode, (n) => {
    if (found || n.type !== "MemberExpression") {
      return;
    }
    const prop = getMemberPropName(n);
    if (prop !== "metaKey" && prop !== "ctrlKey") {
      return;
    }
    const obj = unwrapNode(n.object);
    if (obj?.type === "Identifier" && obj.name === eventName) {
      found = true;
    }
  });
  return found;
}

function testChecksEnterKey(testNode: AstNode, eventName: string): boolean {
  let found = false;
  visitAst(testNode, (n) => {
    if (!found && isEventKeyEnterComparison(n, eventName)) {
      found = true;
    }
  });
  return found;
}

function hasAnyCallExpression(node: AstNode | undefined | null): boolean {
  let found = false;
  visitAst(node, (n) => {
    if (!found && n.type === "CallExpression") {
      found = true;
    }
  });
  return found;
}

function inspectKeydownHandler(context: RuleContext, fnNode: AstNode | undefined): void {
  if (!isFunctionNode(fnNode)) {
    return;
  }
  const firstParam = fnNode.params?.[0];
  if (!firstParam || firstParam.type !== "Identifier" || !firstParam.name) {
    return;
  }
  const eventName = firstParam.name;
  const body = fnNode.body;
  if (!body || Array.isArray(body)) {
    return;
  }

  let hasIsComposing = false;
  const enterIfNodes: AstNode[] = [];

  visitAst(body, (n) => {
    if (n.type === "MemberExpression" && getMemberPropName(n) === "isComposing") {
      hasIsComposing = true;
      return;
    }
    if (n.type === "ObjectPattern") {
      const props = n.properties ?? [];
      for (const prop of props) {
        if (prop.key?.type === "Identifier" && prop.key.name === "isComposing") {
          hasIsComposing = true;
        }
      }
      return;
    }
    if (
      n.type === "IfStatement" &&
      n.test &&
      testChecksEnterKey(n.test, eventName) &&
      !testHasModifierBypass(n.test, eventName) &&
      hasAnyCallExpression(n.consequent)
    ) {
      enterIfNodes.push(n);
    }
  });

  if (enterIfNodes.length > 0 && !hasIsComposing && enterIfNodes[0]) {
    context.report({ node: enterIfNodes[0], messageId: "missingIsComposing" });
  }
}

export const requireImeSafeEnterSubmitRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Require KeyboardEvent.isComposing guard in custom Enter keydown handlers.",
    },
    messages: {
      missingIsComposing:
        "Custom `Enter` keydown handlers must guard `event.isComposing` (e.g. `if (event.isComposing || event.keyCode === 229) return;` or `event.nativeEvent.isComposing` in React) so CJK IME composition confirmation does not trigger premature submission (MDN KeyboardEvent.isComposing).",
    },
  },
  createOnce: (context: RuleContext) => ({
    JSXAttribute: (node: JsxAttrNode) => {
      const attrName =
        typeof node.name === "object" && node.name !== null ? node.name.name : node.name;
      if (attrName !== "onKeyDown") {
        return;
      }
      const exprContainer = node.value;
      if (!exprContainer || exprContainer.type !== "JSXExpressionContainer") {
        return;
      }
      inspectKeydownHandler(context, unwrapNode(exprContainer.expression));
    },
    CallExpression: (node: AstNode) => {
      const callee = unwrapNode(node.callee);
      if (
        callee?.type === "MemberExpression" &&
        getMemberPropName(callee) === "addEventListener" &&
        getStaticStringValue(node.arguments?.[0]) === "keydown"
      ) {
        inspectKeydownHandler(context, unwrapNode(node.arguments?.[1]));
      }
    },
  }),
};
