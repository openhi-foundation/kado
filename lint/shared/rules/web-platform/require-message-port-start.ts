import type { AstNode, RuleContext, SourceCode } from "../anti-slop/ast-types.ts";
import {
  getMemberPropName,
  getStaticStringValue,
  isAstNode,
  isGlobalBuiltinRef,
  unwrapNode,
} from "./ast-helpers.ts";

const PORT_PROP_NAMES = new Set(["port1", "port2"]);

function isNewMessageChannel(sourceCode: SourceCode, node: AstNode | undefined | null): boolean {
  const unwrapped = unwrapNode(node);
  return Boolean(
    unwrapped &&
    unwrapped.type === "NewExpression" &&
    isGlobalBuiltinRef(sourceCode, unwrapped.callee, "MessageChannel"),
  );
}

function isEventPortsIndexing(node: AstNode | undefined | null): boolean {
  let curr = unwrapNode(node);
  if (curr?.type === "LogicalExpression" && (curr.operator === "??" || curr.operator === "||")) {
    curr = unwrapNode(curr.left);
  }
  if (curr?.type === "CallExpression") {
    const callee = unwrapNode(curr.callee);
    if (callee?.type === "MemberExpression" && getMemberPropName(callee) === "at") {
      const target = unwrapNode(callee.object);
      return target?.type === "MemberExpression" && getMemberPropName(target) === "ports";
    }
    return false;
  }
  if (curr?.type === "MemberExpression" && curr.computed) {
    const target = unwrapNode(curr.object);
    return target?.type === "MemberExpression" && getMemberPropName(target) === "ports";
  }
  return false;
}

export const requireMessagePortStartRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require MessagePort.start() when attaching addEventListener('message', ...) on a MessagePort.",
    },
    messages: {
      missingPortStart:
        "MessagePort '{{port}}' registers `addEventListener('message', ...)` without calling `{{port}}.start()`; unlike `onmessage = ...`, `addEventListener` leaves a `MessagePort` queue paused until `.start()` is called (MDN MessagePort.start).",
    },
  },
  createOnce: (context: RuleContext) => {
    const channelVars = new Set<string>();
    const portTargets = new Set<string>();
    const listenedPorts = new Map<string, AstNode>();
    const startedPorts = new Set<string>();

    const resolvePortTargetKey = (node: AstNode | undefined | null): string | null => {
      const unwrapped = unwrapNode(node);
      if (!unwrapped) {
        return null;
      }
      if (unwrapped.type === "Identifier" && unwrapped.name && portTargets.has(unwrapped.name)) {
        return unwrapped.name;
      }
      if (unwrapped.type === "MemberExpression") {
        const prop = getMemberPropName(unwrapped);
        const obj = unwrapNode(unwrapped.object);
        if (
          prop &&
          PORT_PROP_NAMES.has(prop) &&
          obj?.type === "Identifier" &&
          obj.name &&
          channelVars.has(obj.name)
        ) {
          return `${obj.name}.${prop}`;
        }
      }
      return null;
    };

    return {
      Program: () => {
        channelVars.clear();
        portTargets.clear();
        listenedPorts.clear();
        startedPorts.clear();
      },
      VariableDeclarator: (node: AstNode) => {
        if (isNewMessageChannel(context.sourceCode, node.init)) {
          if (node.id?.type === "Identifier" && node.id.name) {
            channelVars.add(node.id.name);
            portTargets.add(`${node.id.name}.port1`);
            portTargets.add(`${node.id.name}.port2`);
            return;
          }
          if (node.id?.type === "ObjectPattern") {
            for (const prop of node.id.properties ?? []) {
              const keyName = prop.key?.type === "Identifier" ? prop.key.name : null;
              const propVal = isAstNode(prop.value) ? prop.value : undefined;
              if (
                keyName &&
                PORT_PROP_NAMES.has(keyName) &&
                propVal?.type === "Identifier" &&
                propVal.name
              ) {
                portTargets.add(propVal.name);
              }
            }
          }
          return;
        }
        if (isEventPortsIndexing(node.init) && node.id?.type === "Identifier" && node.id.name) {
          portTargets.add(node.id.name);
        }
      },
      CallExpression: (node: AstNode) => {
        const callee = unwrapNode(node.callee);
        if (!callee || callee.type !== "MemberExpression") {
          return;
        }
        const key = resolvePortTargetKey(callee.object);
        if (!key) {
          return;
        }
        const method = getMemberPropName(callee);
        if (method === "start") {
          startedPorts.add(key);
          return;
        }
        if (
          method === "addEventListener" &&
          getStaticStringValue(node.arguments?.[0]) === "message" &&
          !listenedPorts.has(key)
        ) {
          listenedPorts.set(key, node);
        }
      },
      "Program:exit": () => {
        for (const [key, callNode] of listenedPorts) {
          if (!startedPorts.has(key)) {
            context.report({ node: callNode, messageId: "missingPortStart", data: { port: key } });
          }
        }
      },
    };
  },
};
