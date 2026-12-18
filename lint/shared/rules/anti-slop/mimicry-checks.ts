import type { AstNode, RuleContext } from "./ast-types.ts";
import {
  isMastraOrUiNonTestFile,
  isNonTestProdFile,
  isUiSrcNonTestFile,
  UI_WRAPPER_NAMES,
} from "./mimicry-constants.ts";
import {
  extractUrlPrefix,
  findIdValue,
  FORBIDDEN_FETCH_URL_RE,
  getPropName,
  getStaticString,
  isCreateToolCallee,
  isFetchCallee,
  isNoopCallee,
  isUiNonSdkFile,
  isWorkflowTemplateId,
  unwrapParens,
} from "./mimicry-helpers.ts";

export type MimicryPolicy = {
  readonly forbiddenTelemetrySymbols?: readonly string[];
  readonly forbiddenRoutePrefixes?: readonly string[];
  readonly forbiddenSchemaNames?: readonly string[];
};

function getCalleeName(callee: AstNode | undefined): string | null {
  const fn = unwrapParens(callee);
  if (!fn) {
    return null;
  }
  if (fn.type === "Identifier" && typeof fn.name === "string") {
    return fn.name;
  }
  return fn.type === "MemberExpression" && !fn.computed ? getPropName(fn.property) : null;
}

export function checkNamedDecl(
  context: RuleContext,
  node: AstNode,
  name: string | undefined,
  policy: MimicryPolicy,
): void {
  if (!name) {
    return;
  }
  if (isUiSrcNonTestFile(context.filename) && UI_WRAPPER_NAMES.has(name)) {
    context.report({ node, messageId: "uiMastraWrapper", data: { name } });
  }
  if (isNonTestProdFile(context.filename) && policy.forbiddenTelemetrySymbols?.includes(name)) {
    context.report({ node, messageId: "bespokeTelemetryOrApproval", data: { name } });
  }
  if (isMastraOrUiNonTestFile(context.filename) && policy.forbiddenSchemaNames?.includes(name)) {
    context.report({ node, messageId: "duplicateMastraSchemaDecl", data: { name } });
  }
}

export function checkDuplicateSchemaType(
  context: RuleContext,
  node: AstNode,
  policy: MimicryPolicy,
): void {
  const name = node.id?.type === "Identifier" ? node.id.name : undefined;
  if (
    name &&
    isMastraOrUiNonTestFile(context.filename) &&
    policy.forbiddenSchemaNames?.includes(name)
  ) {
    context.report({ node, messageId: "duplicateMastraSchemaDecl", data: { name } });
  }
}

function checkCreateToolCall(context: RuleContext, node: AstNode): boolean {
  if (!isCreateToolCallee(node.callee)) {
    return false;
  }
  const idVal = findIdValue(node.arguments?.[0]);
  if (getStaticString(idVal) === "run-dynamic-workflow") {
    context.report({ node, messageId: "runDynamicWorkflow" });
    return true;
  }
  if (isWorkflowTemplateId(idVal)) {
    context.report({ node, messageId: "dynamicWorkflowToolId" });
    return true;
  }
  return false;
}

export function checkCallExpression(
  context: RuleContext,
  node: AstNode,
  policy: MimicryPolicy,
): void {
  if (checkCreateToolCall(context, node)) {
    return;
  }
  if (isNoopCallee(node.callee)) {
    context.report({ node, messageId: "noopHandler" });
    return;
  }
  if (
    isUiNonSdkFile(context.filename) &&
    isFetchCallee(node.callee) &&
    FORBIDDEN_FETCH_URL_RE.test(extractUrlPrefix(node.arguments?.[0]))
  ) {
    context.report({ node, messageId: "rawWorkflowFetch" });
    return;
  }
  const callee = unwrapParens(node.callee);
  if (
    isUiSrcNonTestFile(context.filename) &&
    callee?.type === "Identifier" &&
    callee.name &&
    UI_WRAPPER_NAMES.has(callee.name)
  ) {
    context.report({ node, messageId: "uiMastraWrapper", data: { name: callee.name } });
    return;
  }
  const calleeName = getCalleeName(node.callee);
  if (
    isNonTestProdFile(context.filename) &&
    calleeName &&
    policy.forbiddenTelemetrySymbols?.includes(calleeName)
  ) {
    context.report({ node, messageId: "bespokeTelemetryOrApproval", data: { name: calleeName } });
  }
}

export function checkRouteString(
  context: RuleContext,
  node: AstNode,
  raw: unknown,
  policy: MimicryPolicy,
): void {
  if (
    isNonTestProdFile(context.filename) &&
    typeof raw === "string" &&
    policy.forbiddenRoutePrefixes?.some(
      (prefix) => raw === prefix || raw.startsWith(`${prefix}/`) || raw.startsWith(`${prefix}?`),
    )
  ) {
    context.report({ node, messageId: "bespokeTelemetryOrApprovalRoute", data: { route: raw } });
  }
}
