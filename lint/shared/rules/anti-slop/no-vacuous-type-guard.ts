import type { AstNode, RuleContext } from "./ast-types.ts";
import { getPropName, unwrapParens } from "./mimicry-helpers.ts";

const PRIMITIVE_TARGET_TYPES = new Set([
  "TSStringKeyword",
  "TSNumberKeyword",
  "TSBooleanKeyword",
  "TSSymbolKeyword",
  "TSBigIntKeyword",
  "TSNullKeyword",
  "TSUndefinedKeyword",
  "TSVoidKeyword",
]);

function unwrapPredicateNode(node: AstNode): AstNode | undefined {
  const ret = node.returnType?.typeAnnotation;
  if (!ret || ret.type !== "TSTypePredicate" || ret.asserts === true) {
    return undefined;
  }

  return ret;
}

function getParamBinding(node: AstNode, predName: string): { isUnknownParam: boolean } | undefined {
  for (const param of node.params ?? []) {
    if (param.type === "Identifier" && param.name === predName) {
      const annType = param.typeAnnotation?.typeAnnotation?.type;
      return { isUnknownParam: annType === "TSUnknownKeyword" || annType === "TSAnyKeyword" };
    }
  }

  return undefined;
}

function getSingleReturnExpr(body: AstNode | AstNode[] | undefined): AstNode | undefined {
  if (!body || Array.isArray(body)) {
    return undefined;
  }

  if (body.type !== "BlockStatement") {
    return unwrapParens(body);
  }

  const stmts = Array.isArray(body.body) ? body.body : [];
  if (stmts.length !== 1) {
    return undefined;
  }

  const only = stmts[0];
  if (only?.type === "ReturnStatement") {
    return unwrapParens(only.argument);
  }

  if (only?.type === "TryStatement" && !only.finalizer) {
    return getSingleReturnExpr(only.block);
  }

  return undefined;
}

function isObjectToStringExpr(node: AstNode | undefined): boolean {
  const expr = unwrapParens(node);
  if (!expr) {
    return false;
  }

  if (
    expr.type === "MemberExpression" &&
    !expr.computed &&
    getPropName(expr.property) === "length"
  ) {
    return isObjectToStringExpr(expr.object);
  }

  if (expr.type !== "CallExpression") {
    return false;
  }

  const callee = unwrapParens(expr.callee);
  if (!callee || callee.type !== "MemberExpression" || callee.computed) {
    return false;
  }

  if (getPropName(callee.property) !== "call") {
    return false;
  }

  const target = unwrapParens(callee.object);
  return Boolean(
    target && target.type === "MemberExpression" && getPropName(target.property) === "toString",
  );
}

function isNumberIsNaNExpr(expr: AstNode | undefined, paramName: string): boolean {
  const inner = unwrapParens(expr);
  if (!inner) {
    return false;
  }

  if (inner.type === "UnaryExpression" && inner.operator === "!") {
    return isNumberIsNaNExpr(inner.argument, paramName);
  }

  if (inner.type !== "CallExpression") {
    return false;
  }

  const arg = unwrapParens(inner.arguments?.[0]);
  if (!arg || arg.type !== "Identifier" || arg.name !== paramName) {
    return false;
  }

  const callee = unwrapParens(inner.callee);
  if (callee?.type === "Identifier" && callee.name === "isNaN") {
    return true;
  }

  return Boolean(
    callee &&
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "Number" &&
    getPropName(callee.property) === "isNaN",
  );
}

const VALIDATOR_NAME_RE = /^(?:is|has|check|parse|validate|guard|schema|assert|predicate)/i;
const VALIDATOR_TYPE_RE = /(?:Schema|Validator|Guard|Parser|Predicate|Decoder)/i;

function hasRuntimeValidatorParam(node: AstNode, predName: string): boolean {
  for (const param of node.params ?? []) {
    if (param.type !== "Identifier" || param.name === predName) {
      continue;
    }

    if (typeof param.name === "string" && VALIDATOR_NAME_RE.test(param.name)) {
      return true;
    }

    const ann = unwrapParens(param.typeAnnotation?.typeAnnotation ?? undefined);
    if (!ann) {
      continue;
    }

    if (ann.type === "TSFunctionType") {
      return true;
    }

    if (
      ann.type === "TSTypeReference" &&
      ann.typeName?.type === "Identifier" &&
      typeof ann.typeName.name === "string"
    ) {
      if (VALIDATOR_TYPE_RE.test(ann.typeName.name)) {
        return true;
      }
    }
  }

  return false;
}

type TypeParameterLike = { readonly name?: string | { readonly name?: string } };

function readTypeParamName(tp: TypeParameterLike): string | undefined {
  return typeof tp.name === "string" ? tp.name : tp.name?.name;
}

function getErasedGenericTargetName(
  node: AstNode,
  targetType: AstNode | undefined,
): string | undefined {
  const typeParams: ReadonlyArray<TypeParameterLike> = node.typeParameters?.params ?? [];
  if (typeParams.length === 0) {
    return undefined;
  }

  const target = unwrapParens(targetType);
  if (
    !target ||
    target.type !== "TSTypeReference" ||
    target.typeName?.type !== "Identifier" ||
    typeof target.typeName.name !== "string"
  ) {
    return undefined;
  }

  for (const tp of typeParams) {
    const tpName = readTypeParamName(tp);
    if (tpName === target.typeName.name) {
      return tpName;
    }
  }

  return undefined;
}

function isVacuousUnknownExpr(expr: AstNode, paramName: string): boolean {
  if (expr.type === "Literal" && (expr.value === true || expr.value === false)) {
    return true;
  }

  if (isNumberIsNaNExpr(expr, paramName)) {
    return true;
  }

  if (
    expr.type === "CallExpression" &&
    expr.callee?.type === "Identifier" &&
    expr.callee.name === "Boolean"
  ) {
    const arg = unwrapParens(expr.arguments?.[0]);
    return Boolean(arg && arg.type === "Identifier" && arg.name === paramName);
  }

  if (expr.type === "BinaryExpression") {
    const left = unwrapParens(expr.left);
    const right = unwrapParens(expr.right);
    if (isObjectToStringExpr(left) || isObjectToStringExpr(right)) {
      return true;
    }

    if (
      left?.type === "Identifier" &&
      left.name === paramName &&
      right?.type === "Identifier" &&
      right.name === "undefined"
    ) {
      return expr.operator === "!==" || expr.operator === "!=";
    }

    if (
      left?.type === "Identifier" &&
      left.name === paramName &&
      right?.type === "Literal" &&
      right.value === null
    ) {
      return expr.operator === "!==" || expr.operator === "!=";
    }
  }

  return false;
}

function isNonUnknownArrayPredicate(targetType: AstNode | null | undefined): boolean {
  const target = unwrapParens(targetType);
  if (!target) {
    return false;
  }

  if (target.type === "TSArrayType") {
    const elemType = target.elementType?.type;
    return elemType !== "TSUnknownKeyword" && elemType !== "TSAnyKeyword";
  }

  if (target.type === "TSTypeOperator" && target.operator === "readonly") {
    return isNonUnknownArrayPredicate(target.typeAnnotation);
  }

  if (
    target.type === "TSTypeReference" &&
    target.typeName?.type === "Identifier" &&
    (target.typeName.name === "Array" || target.typeName.name === "ReadonlyArray")
  ) {
    const paramType =
      target.typeArguments?.params?.[0]?.type ?? target.typeParameters?.params?.[0]?.type;
    return paramType !== "TSUnknownKeyword" && paramType !== "TSAnyKeyword";
  }

  return false;
}

function isPlainArrayIsArrayCall(expr: AstNode, paramName: string): boolean {
  if (expr.type !== "CallExpression") {
    return false;
  }

  const callee = unwrapParens(expr.callee);
  if (
    !callee ||
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.object?.type !== "Identifier" ||
    callee.object.name !== "Array" ||
    getPropName(callee.property) !== "isArray"
  ) {
    return false;
  }

  const arg = unwrapParens(expr.arguments?.[0]);
  return Boolean(arg && arg.type === "Identifier" && arg.name === paramName);
}

function isShallowObjectTagComparison(expr: AstNode, paramName: string): boolean {
  if (expr.type !== "BinaryExpression" || (expr.operator !== "===" && expr.operator !== "==")) {
    return false;
  }

  const left = unwrapParens(expr.left);
  const right = unwrapParens(expr.right);
  let literalSide: AstNode | undefined;
  if (left?.type === "Literal") {
    literalSide = left;
  } else if (right?.type === "Literal") {
    literalSide = right;
  }
  const checkSide = literalSide === left ? right : left;

  if (!literalSide || (literalSide.value !== "object" && literalSide.value !== "[object Object]")) {
    return false;
  }

  if (!checkSide) {
    return false;
  }

  if (checkSide.type === "UnaryExpression" && checkSide.operator === "typeof") {
    const arg = unwrapParens(checkSide.argument);
    return Boolean(arg && arg.type === "Identifier" && arg.name === paramName);
  }

  if (checkSide.type === "CallExpression") {
    const arg = unwrapParens(checkSide.arguments?.[0]);
    return Boolean(arg && arg.type === "Identifier" && arg.name === paramName);
  }

  return false;
}

function claimsStructuredObjectType(targetType: AstNode | undefined): boolean {
  const target = unwrapParens(targetType);
  if (!target || PRIMITIVE_TARGET_TYPES.has(target.type)) {
    return false;
  }

  if (
    target.type === "TSFunctionType" ||
    target.type === "TSArrayType" ||
    target.type === "TSTypeOperator"
  ) {
    return false;
  }

  return target.type === "TSTypeLiteral" || target.type === "TSTypeReference";
}

function getGuardName(node: AstNode): string {
  if (node.id?.type === "Identifier" && typeof node.id.name === "string") {
    return node.id.name;
  }

  if (
    node.parent?.type === "VariableDeclarator" &&
    node.parent.id?.type === "Identifier" &&
    typeof node.parent.id.name === "string"
  ) {
    return node.parent.id.name;
  }

  return "typeGuard";
}

function checkTypePredicateFunction(context: RuleContext, node: AstNode): void {
  const pred = unwrapPredicateNode(node);
  if (
    !pred ||
    pred.parameterName?.type !== "Identifier" ||
    typeof pred.parameterName.name !== "string"
  ) {
    return;
  }

  const paramName = pred.parameterName.name;
  const paramInfo = getParamBinding(node, paramName);
  if (!paramInfo) {
    return;
  }

  const guardName = getGuardName(node);
  const targetType = pred.typeAnnotation?.typeAnnotation ?? undefined;
  const erasedGeneric = paramInfo.isUnknownParam
    ? getErasedGenericTargetName(node, targetType)
    : undefined;
  if (erasedGeneric && !hasRuntimeValidatorParam(node, paramName)) {
    context.report({
      node,
      messageId: "vacuousGenericGuard",
      data: { name: guardName, target: erasedGeneric },
    });
    return;
  }

  const retExpr = getSingleReturnExpr(node.body);
  if (!retExpr) {
    return;
  }

  if (paramInfo.isUnknownParam && isVacuousUnknownExpr(retExpr, paramName)) {
    context.report({ node, messageId: "vacuousTypeGuard", data: { name: guardName } });
    return;
  }

  if (
    paramInfo.isUnknownParam &&
    isNonUnknownArrayPredicate(targetType) &&
    isPlainArrayIsArrayCall(retExpr, paramName)
  ) {
    context.report({ node, messageId: "shallowArrayGuard", data: { name: guardName } });
    return;
  }

  if (claimsStructuredObjectType(targetType) && isShallowObjectTagComparison(retExpr, paramName)) {
    context.report({ node, messageId: "shallowObjectGuard", data: { name: guardName } });
  }
}

export const noVacuousTypeGuardRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow type predicates (`x is T`) whose body performs a vacuous, reflection-only, or shallow container/object tag check without validating `T`.",
    },
    messages: {
      vacuousTypeGuard:
        "Type predicate `{{name}}` accepts `unknown` without validating any contract (TypeScript does not check predicate bodies). Replace with Zod 4 `schema.safeParse(...)` or an explicit multi-field structural decoder.",
      vacuousGenericGuard:
        "Type predicate `{{name}}` claims erased generic type parameter `{{target}}` from `unknown` without a runtime schema or validator callback (equivalent to an unchecked `as {{target}}` cast). Decode with Zod 4 (`schema.safeParse(...)`) or accept an explicit validator.",
      shallowArrayGuard:
        "Type predicate `{{name}}` checks `Array.isArray(...)` on `unknown` while claiming a typed element array without validating elements. Parse elements via Zod `z.array(...)` or validate each item.",
      shallowObjectGuard:
        'Type predicate `{{name}}` claims a structured object/record type using only a shallow `"object"` tag check (accepting `Date`, `Map`, `RegExp`, etc.). Validate via Zod `z.strictObject(...)`/`z.record(...)` or check plain prototype + properties explicitly.',
    },
  },
  createOnce: (context: RuleContext) => ({
    FunctionDeclaration: (node: AstNode) => checkTypePredicateFunction(context, node),
    FunctionExpression: (node: AstNode) => checkTypePredicateFunction(context, node),
    ArrowFunctionExpression: (node: AstNode) => checkTypePredicateFunction(context, node),
  }),
};
