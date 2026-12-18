import type { CreateOnceRule, ESTree, SourceCode } from "@oxlint/plugins";
import { isArray } from "./no-array-filter-map.ts";
import { binding, isIntrinsicMember, memberName, unparen } from "./syntax.ts";

const copyingMethods = new Set(["concat", "slice", "toReversed", "toSorted", "toSpliced", "with"]);

function reducerOf(node: ESTree.CallExpression) {
  for (let parent: ESTree.Node | null = node.parent; parent; parent = parent.parent) {
    if (parent.type !== "ArrowFunctionExpression" && parent.type !== "FunctionExpression") {
      continue;
    }
    let callback: ESTree.Expression = parent;
    while (callback.parent.type === "ParenthesizedExpression") {
      callback = callback.parent;
    }
    const call = callback.parent;
    if (call.type !== "CallExpression" || call.arguments[0] !== callback) {
      return undefined;
    }
    const callee = unparen(call.callee);
    if (callee.type === "MemberExpression") {
      const method = memberName(callee);
      if (method === "reduce" || method === "reduceRight") {
        const parameter = parent.params[0];
        const accumulator = parameter?.type === "AssignmentPattern" ? parameter.left : parameter;
        return { accumulator, seed: call.arguments[1] };
      }
    }
    return undefined;
  }
  return undefined;
}

function copiesAccumulator(
  source: SourceCode,
  node: ESTree.CallExpression,
  reducer: NonNullable<ReturnType<typeof reducerOf>>,
): boolean {
  const callee = unparen(node.callee);
  const { accumulator, seed } = reducer;
  if (accumulator?.type !== "Identifier" || callee.type !== "MemberExpression") {
    return false;
  }
  const isAcc = (expression: ESTree.Argument | undefined): boolean => {
    if (!expression || expression.type === "SpreadElement") {
      return false;
    }
    const value = unparen(expression);
    return (
      value.type === "Identifier" &&
      value.name === accumulator.name &&
      binding(source.getScope(value), value.name)?.identifiers.includes(accumulator) === true
    );
  };
  const method = memberName(callee);
  if (method === "from" && isIntrinsicMember(source, callee, "Array")) {
    return isAcc(node.arguments[0]);
  }
  if (method === "assign" && isIntrinsicMember(source, callee, "Object")) {
    const target = node.arguments[0];
    return (
      target?.type !== "SpreadElement" &&
      target !== undefined &&
      unparen(target).type === "ObjectExpression" &&
      node.arguments.slice(1).some(isAcc)
    );
  }
  return (
    copyingMethods.has(method ?? "") &&
    isAcc(callee.object) &&
    seed !== undefined &&
    seed.type !== "SpreadElement" &&
    isArray(source, seed)
  );
}

export const noReduceAccumulatorCopyRule: CreateOnceRule = {
  meta: {
    type: "problem",
    fixable: null,
    docs: {
      description:
        "Disallow copying growing reducer accumulators with Object.assign, Array.from, or array copy methods.",
    },
    messages: {
      accumulatorCopy:
        "Do not copy the reducer accumulator on every iteration; growing copies can cause quadratic work. Mutate a fresh, locally owned accumulator and return it, or use an iterator pipeline/flatMap.",
    },
  },
  createOnce: (context) => ({
    CallExpression(node) {
      const reducer = reducerOf(node);
      if (reducer && copiesAccumulator(context.sourceCode, node, reducer)) {
        context.report({ node, messageId: "accumulatorCopy" });
      }
    },
  }),
};
