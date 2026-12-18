import type { AstNode } from "./ast-types.ts";

const NOOP_NAME_RE = /^no_?op(?:handler)?$/i;
const TEST_OR_CLIENT_RE = /(?:\.(?:test|spec)\.[jt]sx?$)|(?:\/__tests__\/)|(?:mastra-client)/;

export const FORBIDDEN_FETCH_URL_RE =
  /(?:^|\/\/[^/]+)\/api\/(?:workflows|stored\/workflows|schedules)(?:$|\/|\?)/;

const WRAPPER_TYPES = new Set([
  "ParenthesizedExpression",
  "TSNonNullExpression",
  "ChainExpression",
]);

export function unwrapParens(node: AstNode | undefined | null): AstNode | undefined {
  let curr = node ?? undefined;
  while (curr && WRAPPER_TYPES.has(curr.type)) {
    curr = curr.expression;
  }
  return curr;
}

export function getPropName(node: AstNode | undefined | null): string | null {
  if (!node) {
    return null;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return null;
}

export function getStaticString(node: AstNode | undefined | null): string | null {
  const unwrapped = unwrapParens(node);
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

export function isToolsObject(node: AstNode | undefined): boolean {
  const obj = unwrapParens(node);
  if (!obj) {
    return false;
  }
  if (obj.type === "Identifier") {
    return obj.name === "tools";
  }
  return obj.type === "MemberExpression" && !obj.computed && getPropName(obj.property) === "tools";
}

export function isCreateToolCallee(callee: AstNode | undefined): boolean {
  const unwrapped = unwrapParens(callee);
  if (!unwrapped) {
    return false;
  }
  if (unwrapped.type === "Identifier") {
    return unwrapped.name === "createTool";
  }
  return (
    unwrapped.type === "MemberExpression" &&
    !unwrapped.computed &&
    getPropName(unwrapped.property) === "createTool"
  );
}

export function findIdValue(arg: AstNode | undefined): AstNode | undefined {
  const obj = unwrapParens(arg);
  if (!obj || obj.type !== "ObjectExpression") {
    return undefined;
  }
  const prop = (obj.properties ?? []).find(
    (p) => p.type === "Property" && !p.computed && getPropName(p.key) === "id",
  );
  return prop ? (prop.value as AstNode | undefined) : undefined;
}

export function isWorkflowTemplateId(node: AstNode | undefined): boolean {
  const val = unwrapParens(node);
  if (!val || val.type !== "TemplateLiteral") {
    return false;
  }
  const firstRaw = val.quasis?.[0]?.value?.raw ?? "";
  return (val.expressions?.length ?? 0) > 0 && firstRaw.startsWith("workflow-");
}

function isEmptyFn(node: AstNode | undefined): boolean {
  if (!node || (node.type !== "ArrowFunctionExpression" && node.type !== "FunctionExpression")) {
    return false;
  }
  const body = node.body as AstNode | undefined;
  return Boolean(
    body && body.type === "BlockStatement" && Array.isArray(body.body) && body.body.length === 0,
  );
}

export function isNoopCallee(callee: AstNode | undefined): boolean {
  const unwrapped = unwrapParens(callee);
  if (!unwrapped) {
    return false;
  }
  if (unwrapped.type === "Identifier") {
    return NOOP_NAME_RE.test(unwrapped.name ?? "");
  }
  return isEmptyFn(unwrapped);
}

function isNoopStatement(stmt: AstNode): boolean {
  if (stmt.type === "EmptyStatement") {
    return true;
  }
  if (stmt.type !== "ExpressionStatement") {
    return false;
  }
  const expr = unwrapParens(stmt.expression);
  if (!expr) {
    return false;
  }
  if (expr.type === "UnaryExpression" && expr.operator === "void") {
    return true;
  }
  return expr.type === "CallExpression" && isNoopCallee(expr.callee);
}

export function isEmptyForAwaitBody(body: AstNode | AstNode[] | undefined): boolean {
  if (!body || Array.isArray(body)) {
    return false;
  }
  if (body.type === "EmptyStatement") {
    return true;
  }
  if (body.type !== "BlockStatement" || !Array.isArray(body.body)) {
    return false;
  }
  return body.body.length === 0 || body.body.every(isNoopStatement);
}

export function isUiNonSdkFile(filename: string | undefined): boolean {
  if (!filename) {
    return false;
  }
  const normalized = filename.replaceAll("\\", "/");
  const inUiSrc = normalized.includes("/ui/src/") || normalized.startsWith("ui/src/");
  return inUiSrc && !TEST_OR_CLIENT_RE.test(normalized);
}

export function isFetchCallee(callee: AstNode | undefined): boolean {
  const fn = unwrapParens(callee);
  if (!fn) {
    return false;
  }
  if (fn.type === "Identifier") {
    return fn.name === "fetch";
  }
  if (fn.type !== "MemberExpression" || fn.computed || getPropName(fn.property) !== "fetch") {
    return false;
  }
  const host = fn.object?.type === "Identifier" ? fn.object.name : "";
  return host === "globalThis" || host === "window";
}

export function extractUrlPrefix(arg: AstNode | undefined): string {
  const node = unwrapParens(arg);
  if (!node) {
    return "";
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral") {
    return node.quasis?.[0]?.value?.raw ?? "";
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return extractUrlPrefix(node.left);
  }
  return "";
}
