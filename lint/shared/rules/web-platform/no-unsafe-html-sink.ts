import type { AstNode, RuleContext } from "../anti-slop/ast-types.ts";
import {
  getMemberPropName,
  getStaticStringValue,
  isDocumentObjectRef,
  unwrapNode,
} from "./ast-helpers.ts";

const SANITIZER_METHODS = new Set(["sanitize", "createHTML"]);
const DOCUMENT_WRITE_METHODS = new Set(["write", "writeln"]);

function isSanitizedHtmlCall(node: AstNode | undefined): boolean {
  const unwrapped = unwrapNode(node);
  if (!unwrapped || unwrapped.type !== "CallExpression") {
    return false;
  }
  const prop = getMemberPropName(unwrapNode(unwrapped.callee));
  return Boolean(prop && SANITIZER_METHODS.has(prop));
}

export const noUnsafeHtmlSinkRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow raw innerHTML/outerHTML/insertAdjacentHTML/document.write DOM sinks.",
    },
    messages: {
      unsafeHtmlSink:
        "Avoid raw `innerHTML`/`outerHTML`/`insertAdjacentHTML` DOM sinks; use `textContent` or `replaceChildren()` for text/nodes, or `element.setHTML()` / `DOMPurify.sanitize()` for untrusted HTML (MDN Sanitizer API).",
      unsafeDocumentWrite:
        "Disallow `document.write()` / `document.writeln()`; construct DOM nodes or use `replaceChildren()` / `setHTML()` instead (MDN Document.write).",
    },
  },
  createOnce: (context: RuleContext) => ({
    AssignmentExpression: (node: AstNode) => {
      const prop = getMemberPropName(unwrapNode(node.left));
      if (prop !== "innerHTML" && prop !== "outerHTML") {
        return;
      }
      if (
        node.operator === "=" &&
        prop === "innerHTML" &&
        getStaticStringValue(node.right) === ""
      ) {
        return;
      }
      if (isSanitizedHtmlCall(node.right)) {
        return;
      }
      context.report({ node, messageId: "unsafeHtmlSink" });
    },
    CallExpression: (node: AstNode) => {
      const callee = unwrapNode(node.callee);
      if (!callee || callee.type !== "MemberExpression") {
        return;
      }
      const method = getMemberPropName(callee);
      if (method === "insertAdjacentHTML") {
        context.report({ node, messageId: "unsafeHtmlSink" });
        return;
      }
      if (method && DOCUMENT_WRITE_METHODS.has(method) && isDocumentObjectRef(callee.object)) {
        context.report({ node, messageId: "unsafeDocumentWrite" });
      }
    },
  }),
};
