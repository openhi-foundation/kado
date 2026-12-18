import type { AstNode, RuleContext } from "../anti-slop/ast-types.ts";
import {
  getFunctionSingleCall,
  getMemberPropName,
  getStaticStringValue,
  isFunctionNode,
  isGlobalBuiltinRef,
  unwrapNode,
} from "./ast-helpers.ts";

function isZeroArgAbortCall(fnNode: AstNode | undefined): boolean {
  if (!isFunctionNode(fnNode) || (fnNode.params?.length ?? 0) > 0) {
    return false;
  }
  const call = getFunctionSingleCall(fnNode);
  if (!call || (call.arguments?.length ?? 0) > 0) {
    return false;
  }
  const callee = unwrapNode(call.callee);
  return callee?.type === "MemberExpression" && getMemberPropName(callee) === "abort";
}

export const preferAbortSignalTimeoutRule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Prefer AbortSignal.timeout(ms) and AbortSignal.any(signals) over manual abort timers and listeners.",
    },
    messages: {
      preferAbortSignalTimeout:
        "Use `AbortSignal.timeout(ms)` (or `AbortSignal.any([signal, AbortSignal.timeout(ms)])`) instead of a manual `setTimeout(() => controller.abort(), ms)` timer (MDN AbortSignal.timeout; note timeout rejections have `name === 'TimeoutError'`).",
      preferAbortSignalAny:
        "Use `AbortSignal.any([signalA, signalB])` instead of manually forwarding `abort` events to another `AbortController` (MDN AbortSignal.any).",
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      if (
        isGlobalBuiltinRef(context.sourceCode, node.callee, "setTimeout") &&
        node.parent?.type !== "AssignmentExpression"
      ) {
        const cb = unwrapNode(node.arguments?.[0]);
        if (isZeroArgAbortCall(cb)) {
          context.report({ node, messageId: "preferAbortSignalTimeout" });
        }
        return;
      }

      const callee = unwrapNode(node.callee);
      if (
        callee?.type === "MemberExpression" &&
        getMemberPropName(callee) === "addEventListener" &&
        getStaticStringValue(node.arguments?.[0]) === "abort"
      ) {
        const cb = unwrapNode(node.arguments?.[1]);
        if (isZeroArgAbortCall(cb)) {
          context.report({ node, messageId: "preferAbortSignalAny" });
        }
      }
    },
  }),
};
