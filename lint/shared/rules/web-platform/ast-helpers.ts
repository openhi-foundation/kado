import type { AstNode, Scope, SourceCode } from "../anti-slop/ast-types.ts";

export type WebAstNode = AstNode & {
  async?: boolean;
};

export function isAstNode(value: unknown): value is WebAstNode {
  return Boolean(value && typeof value === "object" && "type" in value);
}

function isLocallyShadowed(scope: Scope | null | undefined, name: string): boolean {
  let curr: Scope | null | undefined = scope;
  while (curr) {
    const variable = curr.set.get(name);
    if (variable && variable.defs.length > 0) {
      return true;
    }
    curr = curr.upper;
  }
  return false;
}

const WRAPPER_TYPES = new Set([
  "ParenthesizedExpression",
  "TSNonNullExpression",
  "ChainExpression",
]);
const GLOBAL_HOST_NAMES = new Set(["globalThis", "window", "self"]);

export function unwrapNode(node: AstNode | undefined | null): WebAstNode | undefined {
  let curr: WebAstNode | undefined = node ?? undefined;
  while (curr && WRAPPER_TYPES.has(curr.type)) {
    curr = curr.expression;
  }
  return curr;
}

export function getMemberPropName(node: AstNode | undefined | null): string | null {
  if (!node || node.type !== "MemberExpression") {
    return null;
  }
  if (!node.computed && node.property?.type === "Identifier") {
    return node.property.name ?? null;
  }
  if (
    node.computed &&
    node.property?.type === "Literal" &&
    typeof node.property.value === "string"
  ) {
    return node.property.value;
  }
  return null;
}

export function getStaticStringValue(node: AstNode | undefined | null): string | null {
  const unwrapped = unwrapNode(node);
  if (!unwrapped) {
    return null;
  }
  if (unwrapped.type === "Literal" && typeof unwrapped.value === "string") {
    return unwrapped.value;
  }
  if (unwrapped.type === "TemplateLiteral" && (unwrapped.expressions?.length ?? 0) === 0) {
    return unwrapped.quasis?.[0]?.value?.cooked ?? unwrapped.quasis?.[0]?.value?.raw ?? null;
  }
  return null;
}

function isGlobalHostIdentifier(node: AstNode | undefined | null): boolean {
  const unwrapped = unwrapNode(node);
  return Boolean(
    unwrapped?.type === "Identifier" && unwrapped.name && GLOBAL_HOST_NAMES.has(unwrapped.name),
  );
}

export function isGlobalBuiltinRef(
  sourceCode: SourceCode,
  node: AstNode | undefined | null,
  globalName: string,
): boolean {
  const unwrapped = unwrapNode(node);
  if (!unwrapped) {
    return false;
  }
  if (unwrapped.type === "Identifier" && unwrapped.name === globalName) {
    return !isLocallyShadowed(sourceCode.getScope(unwrapped), globalName);
  }
  if (unwrapped.type === "MemberExpression" && getMemberPropName(unwrapped) === globalName) {
    return isGlobalHostIdentifier(unwrapped.object);
  }
  return false;
}

export function isDocumentObjectRef(node: AstNode | undefined | null): boolean {
  const unwrapped = unwrapNode(node);
  if (!unwrapped) {
    return false;
  }
  if (unwrapped.type === "Identifier" && unwrapped.name === "document") {
    return true;
  }
  if (unwrapped.type === "MemberExpression" && getMemberPropName(unwrapped) === "document") {
    return isGlobalHostIdentifier(unwrapped.object);
  }
  return false;
}

export function isFunctionNode(node: AstNode | undefined | null): node is WebAstNode {
  return Boolean(
    node && (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression"),
  );
}

export function getFunctionSingleCall(fnNode: AstNode | undefined | null): WebAstNode | null {
  if (!isFunctionNode(fnNode)) {
    return null;
  }
  const body = fnNode.body;
  if (!body || Array.isArray(body)) {
    return null;
  }
  if (body.type !== "BlockStatement") {
    const unwrapped = unwrapNode(body);
    return unwrapped?.type === "CallExpression" ? unwrapped : null;
  }
  const stmts = body.body;
  if (!Array.isArray(stmts) || stmts.length !== 1) {
    return null;
  }
  const first = stmts[0];
  if (!first) {
    return null;
  }
  let expr: AstNode | undefined;
  if (first.type === "ExpressionStatement") {
    expr = unwrapNode(first.expression);
  } else if (first.type === "ReturnStatement") {
    expr = unwrapNode(first.argument);
  }
  return expr?.type === "CallExpression" ? expr : null;
}
