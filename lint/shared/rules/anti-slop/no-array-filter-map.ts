import type { CreateOnceRule, ESTree, SourceCode } from "@oxlint/plugins";
import { assertion, binding, memberName, unparen, unwrapType } from "./syntax.ts";

const arrayMethods = new Set([
  "concat",
  "filter",
  "flatMap",
  "map",
  "slice",
  "toReversed",
  "toSorted",
  "toSpliced",
]);

function arrayType(root: ESTree.TSType): boolean {
  let type = unwrapType(root);
  while (type.type === "TSTypeOperator" && type.operator === "readonly") {
    type = unwrapType(type.typeAnnotation);
  }
  return (
    type.type === "TSArrayType" ||
    type.type === "TSTupleType" ||
    (type.type === "TSTypeReference" &&
      type.typeName.type === "Identifier" &&
      (type.typeName.name === "Array" || type.typeName.name === "ReadonlyArray"))
  );
}

export function isArray(source: SourceCode, start: ESTree.Expression): boolean {
  let expression = start;
  const seen = new Set<ESTree.Node>();
  while (!seen.has(expression)) {
    seen.add(expression);
    const node = unparen(expression);
    if (node.type === "ArrayExpression") {
      return true;
    }
    if (
      assertion(node) ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "TSNonNullExpression"
    ) {
      expression = node.expression;
      continue;
    }
    if (node.type === "ChainExpression") {
      expression = node.expression;
      continue;
    }
    if (node.type === "CallExpression") {
      const callee = unparen(node.callee);
      if (callee.type !== "MemberExpression" || !arrayMethods.has(memberName(callee) ?? "")) {
        return false;
      }
      expression = callee.object;
      continue;
    }
    if (node.type !== "Identifier") {
      return false;
    }
    const variable = binding(source.getScope(node), node.name);
    const def = variable?.defs[0];
    if (
      variable?.references.some((reference) => reference.isWrite() && !reference.init) ||
      (def?.type !== "Parameter" && (def?.node.type !== "VariableDeclarator" || !def.node.init))
    ) {
      return false;
    }
    const annotation = variable?.identifiers[0]?.typeAnnotation?.typeAnnotation;
    if (annotation) {
      return arrayType(annotation);
    }
    if (
      def.node.type !== "VariableDeclarator" ||
      def.node.parent.type !== "VariableDeclaration" ||
      def.node.parent.kind !== "const" ||
      def.node.id.type !== "Identifier" ||
      !def.node.init
    ) {
      return false;
    }
    expression = def.node.init;
  }
  return false;
}

export const noArrayFilterMapRule: CreateOnceRule = {
  meta: {
    type: "suggestion",
    fixable: null,
    docs: {
      description:
        "Disallow adjacent array filter/map passes in favor of lazy iterator helpers or a single transformation.",
    },
    messages: {
      arrayFilterMap:
        "Avoid consecutive array `{{first}}` and `{{second}}` passes. Prefer `.values().{{first}}(...).{{second}}(...).toArray()` where iterator helpers are supported, or a single `flatMap`/mutating reducer. Preserve callback ordering, indexes, and filtering semantics.",
    },
  },
  createOnce: (context) => ({
    CallExpression(node) {
      const callee = unparen(node.callee);
      if (callee.type !== "MemberExpression") {
        return;
      }
      const second = memberName(callee);
      if (second !== "map" && second !== "filter") {
        return;
      }
      const receiver = unparen(callee.object);
      const call = receiver.type === "ChainExpression" ? receiver.expression : receiver;
      if (call.type !== "CallExpression") {
        return;
      }
      const inner = unparen(call.callee);
      const first = second === "map" ? "filter" : "map";
      if (
        inner.type === "MemberExpression" &&
        memberName(inner) === first &&
        isArray(context.sourceCode, inner.object)
      ) {
        context.report({ node, messageId: "arrayFilterMap", data: { first, second } });
      }
    },
  }),
};
