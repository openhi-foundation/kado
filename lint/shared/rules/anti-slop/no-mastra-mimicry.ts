import type { AstNode, RuleContext } from "./ast-types.ts";
import {
  checkCallExpression,
  checkDuplicateSchemaType,
  checkNamedDecl,
  checkRouteString,
} from "./mimicry-checks.ts";
import type { MimicryPolicy } from "./mimicry-checks.ts";
import {
  isNonTestProdFile,
  isUiMastraCommandsFile,
  isUiSrcNonTestFile,
  UI_WRAPPER_NAMES,
} from "./mimicry-constants.ts";
import {
  getPropName,
  getStaticString,
  isEmptyForAwaitBody,
  isToolsObject,
} from "./mimicry-helpers.ts";

export const noMastraMimicryRule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          forbiddenTelemetrySymbols: { type: "array", items: { type: "string", minLength: 1 } },
          forbiddenRoutePrefixes: { type: "array", items: { type: "string", minLength: 1 } },
          forbiddenSchemaNames: { type: "array", items: { type: "string", minLength: 1 } },
        },
        additionalProperties: false,
      },
    ],
    docs: {
      description:
        "Disallow custom Mastra mimicry tools, wrappers, bespoke telemetry/approvals, and duplicate Mastra schemas.",
    },
    messages: {
      runDynamicWorkflow:
        "Do not reference or define `run-dynamic-workflow` tool wrappers; execute workflows via MastraClient.",
      dynamicWorkflowToolId:
        "Do not synthesize `workflow-${...}` tool IDs inside `createTool({ id })`.",
      emptyForAwait: "Do not drain streams with an empty/no-op `for await (...)` loop.",
      noopHandler: "Do not invoke no-op stream/callback handlers.",
      rawWorkflowFetch:
        "Do not call `fetch(...)` on `/api/workflows`, `/api/stored/workflows`, or `/api/schedules` in `ui/src/`; use `@mastra/client-js` `MastraClient`.",
      mastraCommandsFile:
        "Remove the `mastra-commands.ts` wrapper module; call `@mastra/client-js` `MastraClient` directly.",
      uiMastraWrapper:
        "Do not define, export, or call `{{name}}` in UI source; call `@mastra/client-js` `MastraClient` directly.",
      bespokeTelemetryOrApproval:
        "Do not use bespoke telemetry/approval symbol `{{name}}`; use native Mastra `scorers` `/api/scores` and native `workflow.runs()` / `run.resumeAsync()`.",
      bespokeTelemetryOrApprovalRoute:
        "Do not reference bespoke route `{{route}}`; use native Mastra `scorers` `/api/scores` and native `workflow.runs()` / `run.resumeAsync()`.",
      duplicateMastraSchemaDecl:
        "Do not declare duplicate Mastra schema/type `{{name}}`; import official schemas/types from `@mastra/core/workflows/builder` or `@mastra/client-js`.",
    },
  },
  createOnce: (context: RuleContext) => {
    let policy: MimicryPolicy = {};
    return {
      before: () => {
        policy = context.options?.[0] ?? {};
      },
      Program: (node: AstNode) => {
        if (isUiMastraCommandsFile(context.filename)) {
          context.report({ node, messageId: "mastraCommandsFile" });
        }
      },
      CallExpression: (node: AstNode) => checkCallExpression(context, node, policy),
      FunctionDeclaration: (node: AstNode) => checkNamedDecl(context, node, node.id?.name, policy),
      VariableDeclarator: (node: AstNode) =>
        checkNamedDecl(
          context,
          node,
          node.id?.type === "Identifier" ? node.id.name : undefined,
          policy,
        ),
      TSInterfaceDeclaration: (node: AstNode) => checkDuplicateSchemaType(context, node, policy),
      TSTypeAliasDeclaration: (node: AstNode) => checkDuplicateSchemaType(context, node, policy),
      ExportSpecifier: (node: AstNode) => {
        const name = getPropName(node.exported) ?? getPropName(node.local);
        if (name && isUiSrcNonTestFile(context.filename) && UI_WRAPPER_NAMES.has(name)) {
          context.report({ node, messageId: "uiMastraWrapper", data: { name } });
        }
      },
      ImportSpecifier: (node: AstNode) => {
        const name = getPropName(node.imported) ?? getPropName(node.local);
        if (
          name &&
          isNonTestProdFile(context.filename) &&
          policy.forbiddenTelemetrySymbols?.includes(name)
        ) {
          context.report({ node, messageId: "bespokeTelemetryOrApproval", data: { name } });
        }
      },
      Literal: (node: AstNode) => checkRouteString(context, node, node.value, policy),
      TemplateLiteral: (node: AstNode) =>
        checkRouteString(
          context,
          node,
          node.quasis?.[0]?.value?.cooked ?? node.quasis?.[0]?.value?.raw,
          policy,
        ),
      MemberExpression: (node: AstNode) => {
        if (
          node.computed &&
          isToolsObject(node.object) &&
          getStaticString(node.property) === "run-dynamic-workflow"
        ) {
          context.report({ node, messageId: "runDynamicWorkflow" });
        }
      },
      ForOfStatement: (node: AstNode) => {
        if (node.await && isEmptyForAwaitBody(node.body)) {
          context.report({ node, messageId: "emptyForAwait" });
        }
      },
    };
  },
};
