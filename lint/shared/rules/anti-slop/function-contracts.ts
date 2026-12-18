import type { Context, ESTree, Visitor } from "@oxlint/plugins";
import { localType, memberName, unparen, unwrapType } from "./syntax.ts";

type Signature = Extract<
  ESTree.Node,
  { params: ESTree.ParamPattern[]; returnType?: ESTree.TSTypeAnnotation | null }
>;

export function visitSignatures(check: (node: Signature) => void): Visitor {
  return {
    ArrowFunctionExpression: check,
    FunctionDeclaration: check,
    FunctionExpression: check,
    TSDeclareFunction: check,
    TSEmptyBodyFunctionExpression: check,
    TSCallSignatureDeclaration: check,
    TSConstructSignatureDeclaration: check,
    TSConstructorType: check,
    TSFunctionType: check,
    TSMethodSignature: check,
  };
}

export function includesUnknown(
  root: ESTree.TSType,
  mode: "explicit" | "resolve" | "return",
): boolean {
  const pending = [root];
  const seen = new Set<ESTree.Node>();
  for (let next = pending.pop(); next; next = pending.pop()) {
    const type = unwrapType(next);
    if (seen.has(type)) {
      continue;
    }
    seen.add(type);
    if (type.type === "TSUnknownKeyword") {
      return true;
    }
    if (type.type === "TSUnionType") {
      pending.push(...type.types);
    }
    if (type.type === "TSTypeReference" && mode !== "explicit") {
      const target = localType(type);
      if (target) {
        pending.push(target);
      }
      if (
        mode === "return" &&
        type.typeName.type === "Identifier" &&
        (type.typeName.name === "Promise" || type.typeName.name === "PromiseLike") &&
        type.typeArguments?.params[0]
      ) {
        pending.push(type.typeArguments.params[0]);
      }
    }
  }
  return false;
}

function isRejectionCallback(signature: Signature): boolean {
  let call = signature.parent;
  while (call.type === "ParenthesizedExpression") {
    call = call.parent;
  }
  if (call.type !== "CallExpression") {
    return false;
  }
  const callee = unparen(call.callee);
  if (callee.type !== "MemberExpression") {
    return false;
  }
  const method = memberName(callee);
  if (method !== "catch" && (method !== "then" || call.arguments[0]?.type === "SpreadElement")) {
    return false;
  }
  const callback = call.arguments[method === "catch" ? 0 : 1];
  return !!callback && callback.type !== "SpreadElement" && unparen(callback) === signature;
}

export function visitBroadParameters(
  context: Context,
  messageId: "objectParameter" | "unknownParameter",
): Visitor {
  return visitSignatures((signature) => {
    const result = signature.returnType?.typeAnnotation;
    const predicate =
      result?.type === "TSTypePredicate" && result.parameterName.type === "Identifier"
        ? result.parameterName.name
        : "";
    for (const param of signature.params) {
      const unwrapped = param.type === "TSParameterProperty" ? param.parameter : param;
      const annotated = unwrapped.type === "AssignmentPattern" ? unwrapped.left : unwrapped;
      const nameNode = annotated.type === "RestElement" ? annotated.argument : annotated;
      const annotation = annotated.typeAnnotation?.typeAnnotation;
      if (!annotation) {
        continue;
      }
      const parameter =
        nameNode.type === "Identifier"
          ? nameNode.name
          : context.sourceCode.text.slice(nameNode.start, annotated.typeAnnotation?.start);
      const matches =
        messageId === "objectParameter"
          ? unwrapType(annotation).type === "TSObjectKeyword"
          : parameter !== "cause" &&
            parameter !== predicate &&
            !(
              param === signature.params[0] &&
              unwrapType(annotation).type === "TSUnknownKeyword" &&
              isRejectionCallback(signature)
            ) &&
            includesUnknown(annotation, "explicit");
      if (matches) {
        context.report({ node: annotated, messageId, data: { parameter } });
      }
    }
  });
}
