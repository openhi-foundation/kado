import type { Context, CreateOnceRule, ESTree, SourceCode } from "@oxlint/plugins";
import { binding, isIntrinsicMember, memberName, unparen } from "./syntax.ts";

function isProxyHandler(source: SourceCode, handler: ESTree.ObjectExpression): boolean {
  const constructor = handler.parent;
  if (constructor.type !== "NewExpression" || constructor.arguments[1] !== handler) {
    return false;
  }
  const callee = unparen(constructor.callee);
  return (
    callee.type === "Identifier" &&
    callee.name === "Proxy" &&
    !binding(source.getScope(callee), "Proxy")
  );
}

function isReceiverForwarding(context: Context, call: ESTree.CallExpression): boolean {
  if (call.arguments.length !== 3) {
    return false;
  }
  let fn: ESTree.Node = call.parent;
  while (
    fn.parent &&
    fn.type !== "FunctionExpression" &&
    fn.type !== "FunctionDeclaration" &&
    fn.type !== "ArrowFunctionExpression"
  ) {
    fn = fn.parent;
  }
  if (fn.type !== "FunctionExpression" || fn.params.length !== 3) {
    return false;
  }
  const trap = fn.parent;
  if (
    trap.type !== "Property" ||
    !trap.method ||
    trap.computed ||
    trap.key.type !== "Identifier" ||
    trap.key.name !== "get" ||
    trap.parent.type !== "ObjectExpression" ||
    !isProxyHandler(context.sourceCode, trap.parent)
  ) {
    return false;
  }
  return fn.params.every((param, index) => {
    const arg = call.arguments[index];
    return (
      param.type === "Identifier" &&
      arg.type === "Identifier" &&
      arg.name === param.name &&
      binding(context.sourceCode.getScope(arg), arg.name)?.defs[0]?.node === fn
    );
  });
}

export function reportReflectCall(
  context: Context,
  node: ESTree.CallExpression,
  method: "apply" | "get",
  messageId: "reflectApply" | "reflectGet",
): void {
  const callee = unparen(node.callee);
  if (
    callee.type === "MemberExpression" &&
    memberName(callee) === method &&
    isIntrinsicMember(context.sourceCode, callee, "Reflect") &&
    !(method === "get" && isReceiverForwarding(context, node))
  ) {
    context.report({ node, messageId });
  }
}

export const noReflectGetRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        "Disallow Reflect.get; use typed property access or parse dynamic input into a domain type.",
    },
    messages: {
      reflectGet:
        "Replace `Reflect.get` with typed property access. Parse dynamic input into a named domain type before reading it.",
    },
  },
  createOnce: (context: Context) => ({
    CallExpression: (node: ESTree.CallExpression) =>
      reportReflectCall(context, node, "get", "reflectGet"),
  }),
};
