import type { AstNode, RuleContext } from "../anti-slop/ast-types.ts";
import { getMemberPropName, isDocumentObjectRef, unwrapNode } from "./ast-helpers.ts";

const LEGACY_INIT_EVENT_METHODS = new Set([
  "initEvent",
  "initCustomEvent",
  "initMouseEvent",
  "initKeyboardEvent",
  "initUIEvent",
]);

export const noDeprecatedDomApisRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow deprecated document.execCommand, document.createEvent, and event.init*Event APIs.",
    },
    messages: {
      noExecCommand:
        "Disallow deprecated `document.execCommand()`; use the Async Clipboard API (`navigator.clipboard.writeText()` / `navigator.clipboard.write()`) instead (MDN Clipboard API).",
      noCreateEvent:
        "Disallow deprecated `document.createEvent()` and `event.init*Event()`; use `new Event(type, options)` or `new CustomEvent(type, { detail })` instead (MDN CustomEvent).",
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      const callee = unwrapNode(node.callee);
      if (!callee || callee.type !== "MemberExpression") {
        return;
      }
      const method = getMemberPropName(callee);
      if (!method) {
        return;
      }

      if (method === "execCommand" && isDocumentObjectRef(callee.object)) {
        context.report({ node, messageId: "noExecCommand" });
        return;
      }
      if (method === "createEvent" && isDocumentObjectRef(callee.object)) {
        context.report({ node, messageId: "noCreateEvent" });
        return;
      }
      if (LEGACY_INIT_EVENT_METHODS.has(method)) {
        context.report({ node, messageId: "noCreateEvent" });
      }
    },
  }),
};
