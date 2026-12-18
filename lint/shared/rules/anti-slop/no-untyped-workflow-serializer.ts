import type { AstNode, RuleContext } from "./ast-types.ts";

const SERIALIZE_WORKFLOW_RE = /serialize.*workflow/i;
const WRAPPER_EXPR_TYPES = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
]);

function isUiSrcFile(filename: string | undefined): boolean {
  if (!filename) {
    return false;
  }
  const normalized = filename.replaceAll("\\", "/");
  return normalized.includes("/ui/src/") || normalized.startsWith("ui/src/");
}

function getPropName(node: AstNode | undefined | null): string | null {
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

function unwrapWrappers(node: AstNode | undefined | null): AstNode | undefined {
  let curr = node ?? undefined;
  while (curr && WRAPPER_EXPR_TYPES.has(curr.type)) {
    curr = curr.expression;
  }
  return curr;
}

function isRecordStringUnknown(returnType: AstNode | undefined | null): boolean {
  const ta = returnType?.typeAnnotation;
  if (!ta || ta.type !== "TSTypeReference") {
    return false;
  }
  if (ta.typeName?.type !== "Identifier" || ta.typeName.name !== "Record") {
    return false;
  }
  const params = (ta.typeArguments ?? ta.typeParameters)?.params;
  return Boolean(
    params &&
    params.length === 2 &&
    params[0]?.type === "TSStringKeyword" &&
    params[1]?.type === "TSUnknownKeyword",
  );
}

function resolveFunctionName(node: AstNode): string | null {
  if (node.id?.type === "Identifier" && typeof node.id.name === "string") {
    return node.id.name;
  }
  const parent = node.parent;
  if (!parent) {
    return null;
  }
  if (
    parent.type === "VariableDeclarator" &&
    parent.init === node &&
    parent.id?.type === "Identifier"
  ) {
    return parent.id.name ?? null;
  }
  if (parent.type === "Property" && !parent.computed && parent.value === node) {
    return getPropName(parent.key);
  }
  return null;
}

function checkWorkflowSerializerFn(context: RuleContext, node: AstNode): void {
  if (!isUiSrcFile(context.filename)) {
    return;
  }
  const name = resolveFunctionName(node);
  if (!name || !SERIALIZE_WORKFLOW_RE.test(name)) {
    return;
  }
  if (isRecordStringUnknown(node.returnType)) {
    context.report({ node, messageId: "untypedSerializer" });
  }
}

export const noUntypedWorkflowSerializerRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow untyped Record<string, unknown> workflow serializers and INNER_BUILDERS fallbacks in ui/src/.",
    },
    messages: {
      untypedSerializer:
        "Workflow serializer must use Zod 4 `z.codec` typed schemas instead of returning `Record<string, unknown>`.",
      innerBuilders:
        "Remove `INNER_BUILDERS` fallback object literal in `ui/src/`; encode workflow nodes via Zod 4 `z.codec`.",
    },
  },
  createOnce: (context: RuleContext) => ({
    FunctionDeclaration: (node: AstNode) => checkWorkflowSerializerFn(context, node),
    FunctionExpression: (node: AstNode) => checkWorkflowSerializerFn(context, node),
    ArrowFunctionExpression: (node: AstNode) => checkWorkflowSerializerFn(context, node),
    VariableDeclarator: (node: AstNode) => {
      if (!isUiSrcFile(context.filename)) {
        return;
      }
      if (node.id?.type !== "Identifier" || node.id.name !== "INNER_BUILDERS") {
        return;
      }
      if (unwrapWrappers(node.init)?.type === "ObjectExpression") {
        context.report({ node, messageId: "innerBuilders" });
      }
    },
  }),
};
