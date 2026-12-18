import type { AstNode, RuleContext } from "../anti-slop/ast-types.ts";
import { getMemberPropName, unwrapNode } from "./ast-helpers.ts";

const TRANSFER_IDENT_RE = /^transfer(?:s|ables|List)?$/i;
const ARRAY_PRODUCING_METHODS = new Set(["map", "filter", "slice", "flatMap", "toArray"]);

function isPostMessageCallee(callee: AstNode | undefined): boolean {
  const unwrapped = unwrapNode(callee);
  if (!unwrapped) {
    return false;
  }
  if (unwrapped.type === "Identifier") {
    return unwrapped.name === "postMessage";
  }
  return unwrapped.type === "MemberExpression" && getMemberPropName(unwrapped) === "postMessage";
}

function isLegacyTransferArg(arg: AstNode | undefined): boolean {
  const second = unwrapNode(arg);
  if (!second) {
    return false;
  }
  if (second.type === "ArrayExpression") {
    return true;
  }
  if (second.type === "Identifier" && second.name && TRANSFER_IDENT_RE.test(second.name)) {
    return true;
  }
  if (second.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapNode(second.callee);
  if (!callee || callee.type !== "MemberExpression") {
    return false;
  }
  const prop = getMemberPropName(callee);
  if (prop === "from" && callee.object?.type === "Identifier" && callee.object.name === "Array") {
    return true;
  }
  return Boolean(prop && ARRAY_PRODUCING_METHODS.has(prop));
}

export const noLegacyPostMessageTransferRule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Require StructuredSerializeOptions `{ transfer }` instead of positional transfer arrays in postMessage().",
    },
    messages: {
      legacyTransfer:
        "Pass `{ transfer }` via `StructuredSerializeOptions` (`postMessage(message, { transfer })`, or `{ targetOrigin, transfer }` on `Window`) instead of a positional transfer array (MDN postMessage).",
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      if (!isPostMessageCallee(node.callee)) {
        return;
      }
      const args = node.arguments ?? [];
      if (args.length >= 3) {
        context.report({ node, messageId: "legacyTransfer" });
        return;
      }
      if (args.length === 2 && isLegacyTransferArg(args[1])) {
        context.report({ node, messageId: "legacyTransfer" });
      }
    },
  }),
};
