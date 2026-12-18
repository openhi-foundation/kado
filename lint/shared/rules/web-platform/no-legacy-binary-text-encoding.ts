import type { AstNode, RuleContext } from "../anti-slop/ast-types.ts";
import { getMemberPropName, isGlobalBuiltinRef, unwrapNode } from "./ast-helpers.ts";

export const noLegacyBinaryTextEncodingRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow deprecated escape()/unescape() and String.fromCharCode(...bytes) / .apply() on buffers.",
    },
    messages: {
      deprecatedEscape:
        "Disallow deprecated `escape()` / `unescape()`; use `TextEncoder` / `TextDecoder` for UTF-8 and `Uint8Array.prototype.toBase64()` / `Uint8Array.fromBase64()` for Base64 (MDN TextEncoder / Uint8Array.toBase64).",
      spreadFromCharCode:
        "Disallow `String.fromCharCode(...bytes)` / `.apply()` on byte buffers (corrupts multi-byte UTF-8 and overflows the call stack >65 KB); use `new TextDecoder().decode(bytes)` or `bytes.toBase64()` (MDN TextDecoder).",
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      if (
        isGlobalBuiltinRef(context.sourceCode, node.callee, "escape") ||
        isGlobalBuiltinRef(context.sourceCode, node.callee, "unescape")
      ) {
        context.report({ node, messageId: "deprecatedEscape" });
        return;
      }

      const callee = unwrapNode(node.callee);
      if (!callee || callee.type !== "MemberExpression") {
        return;
      }
      const method = getMemberPropName(callee);
      if (
        method === "fromCharCode" &&
        isGlobalBuiltinRef(context.sourceCode, callee.object, "String")
      ) {
        if ((node.arguments ?? []).some((arg) => arg.type === "SpreadElement")) {
          context.report({ node, messageId: "spreadFromCharCode" });
        }
        return;
      }

      if (
        method === "apply" &&
        callee.object?.type === "MemberExpression" &&
        getMemberPropName(callee.object) === "fromCharCode" &&
        isGlobalBuiltinRef(context.sourceCode, callee.object.object, "String")
      ) {
        context.report({ node, messageId: "spreadFromCharCode" });
      }
    },
  }),
};
