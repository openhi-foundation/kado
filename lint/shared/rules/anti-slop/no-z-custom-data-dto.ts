import type { AstNode, RuleContext } from "./ast-types.ts";
import {
  compileOptionalPattern,
  isNonTestProdFile,
  isUiVendorComponentPath,
  normalizePath,
} from "./mimicry-constants.ts";
import { getPropName, unwrapParens } from "./mimicry-helpers.ts";

const DEFAULT_PROD_SRC_RE =
  /(?:^|\/)(?:apps|packages|registry|src|core|store-pg|mastra|server|ui)\/.+\.(?:ts|tsx)$/;

const BANNED_UTILITY_WRAPPERS = new Set([
  "Array",
  "Exclude",
  "Extract",
  "NonNullable",
  "Omit",
  "Partial",
  "Pick",
  "Readonly",
  "ReadonlyArray",
  "Record",
  "Required",
]);

const CORE_ALLOWED_HANDLE_NAMES = new Set([
  "AbortSignal",
  "Agent",
  "AnyPgColumn",
  "AnyPgTable",
  "AnyWorkflow",
  "BaseSchema",
  "Blob",
  "Buffer",
  "Classifier",
  "ClassifierModel",
  "ComponentType",
  "Context",
  "DataPart",
  "Date",
  "DbOrTx",
  "DrizzleDatabase",
  "DrizzleTx",
  "DurableAgent",
  "Error",
  "ErrorProcessor",
  "ErrorProcessorOrWorkflow",
  "EventEmitter",
  "File",
  "FormData",
  "Function",
  "Headers",
  "Hono",
  "IMastraEditor",
  "InputProcessor",
  "InputProcessorOrWorkflow",
  "JsonRenderSpecStore",
  "LanguageModel",
  "Logger",
  "MCPServer",
  "Map",
  "Mastra",
  "MastraClient",
  "MastraDecisionModel",
  "MastraMemory",
  "MastraModelConfig",
  "MastraModelGateway",
  "MastraScorer",
  "MastraScorers",
  "MastraStorage",
  "MastraUnion",
  "MessagePort",
  "MiddlewareHandler",
  "MutableRefObject",
  "Next",
  "OutputProcessor",
  "PgDatabase",
  "PgTransaction",
  "PinoLogger",
  "Pool",
  "PoolClient",
  "ProcessInputArgs",
  "Processor",
  "Promise",
  "PubSub",
  "ReactElement",
  "ReactNode",
  "ReadableStream",
  "ReadonlyMap",
  "ReadonlySet",
  "RegExp",
  "Request",
  "RequestContext",
  "RequestInit",
  "Response",
  "RuntimeContext",
  "SQL",
  "Set",
  "Spec",
  "StateStore",
  "Step",
  "SubAgent",
  "Timeout",
  "Tool",
  "ToolAction",
  "ToolsInput",
  "TransformStream",
  "URL",
  "URLSearchParams",
  "Uint8Array",
  "WeakMap",
  "WeakSet",
  "WebSocket",
  "Workflow",
  "WritableStream",
  "ZodType",
  "_JSONSchema",
]);

function isProdSource(context: RuleContext): boolean {
  const path = normalizePath(context.filename);
  if (isUiVendorComponentPath(path)) {
    return false;
  }

  const srcRe = compileOptionalPattern(context.options?.[0]?.srcPattern, DEFAULT_PROD_SRC_RE);
  return (!path || srcRe.test(path)) && isNonTestProdFile(path);
}

function rootIdent(node: AstNode | undefined): string | undefined {
  if (!node) {
    return undefined;
  }

  if (node.type === "Identifier") {
    return node.name;
  }

  return node.type === "TSQualifiedName" ? rootIdent(node.left) : undefined;
}

function leafIdent(node: AstNode | undefined): string | undefined {
  if (!node) {
    return undefined;
  }

  if (node.type === "Identifier") {
    return node.name;
  }

  return node.type === "TSQualifiedName" ? leafIdent(node.right) : undefined;
}

function isAllowedHandleName(name: string, extraHandles: ReadonlySet<string>): boolean {
  return CORE_ALLOWED_HANDLE_NAMES.has(name) || extraHandles.has(name);
}

function isAllowedTypeRef(node: AstNode, extraHandles: ReadonlySet<string>): boolean {
  const root = rootIdent(node.typeName);
  const leaf = leafIdent(node.typeName);
  if (!root || !leaf || BANNED_UTILITY_WRAPPERS.has(root)) {
    return false;
  }

  if (root === "JSX" && leaf === "Element") {
    return true;
  }

  return isAllowedHandleName(leaf, extraHandles);
}

function isAllowedHandleType(
  node: AstNode | null | undefined,
  extraHandles: ReadonlySet<string>,
  extraTypeQueries: ReadonlySet<string>,
): boolean {
  if (!node) {
    return false;
  }

  if (node.type === "TSParenthesizedType") {
    return isAllowedHandleType(node.typeAnnotation, extraHandles, extraTypeQueries);
  }

  if (node.type === "TSFunctionType" || node.type === "TSConstructorType") {
    return true;
  }

  if (node.type === "TSTypeQuery") {
    const root = rootIdent(node.exprName);
    return root === "fetch" || (typeof root === "string" && extraTypeQueries.has(root));
  }

  if (node.type === "TSImportType") {
    const leaf = leafIdent(node.qualifier);
    return typeof leaf === "string" && isAllowedHandleName(leaf, extraHandles);
  }

  if (node.type === "TSUnionType" || node.type === "TSIntersectionType") {
    const members = node.types ?? [];
    return (
      members.length > 0 &&
      members.every((m) => isAllowedHandleType(m, extraHandles, extraTypeQueries))
    );
  }

  return node.type === "TSTypeReference" && isAllowedTypeRef(node, extraHandles);
}

function isZodCustomCall(node: AstNode): boolean {
  const callee = unwrapParens(node.callee);
  if (!callee || callee.type !== "MemberExpression" || callee.computed) {
    return false;
  }

  if (callee.object?.type !== "Identifier") {
    return false;
  }

  const objName = callee.object.name;
  return (objName === "z" || objName === "zod") && getPropName(callee.property) === "custom";
}

export const noZCustomDataDtoRule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          extraHandleNames: { type: "array", items: { type: "string" } },
          extraTypeQueryNames: { type: "array", items: { type: "string" } },
          srcPattern: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
    docs: {
      description:
        "Disallow z.custom<T>() for plain serializable data DTOs; allow only runtime functions and handles.",
    },
    messages: {
      noZCustomDataDto:
        "Do not use `z.custom<T>()` for plain data DTOs, generic wrappers (Record/Array/Partial/Pick/Omit), or inline object literals. Define real Zod 4 schemas (`z.strictObject`, `z.discriminatedUnion`, `z.json()`); reserve `z.custom` for functions and non-serializable runtime handles.",
    },
  },
  createOnce: (context: RuleContext) => ({
    CallExpression: (node: AstNode) => {
      if (!isProdSource(context) || !isZodCustomCall(node)) {
        return;
      }

      const opt = context.options?.[0];
      const extraHandles = new Set(opt?.extraHandleNames ?? []);
      const extraTypeQueries = new Set(opt?.extraTypeQueryNames ?? []);
      const typeArg = (node.typeArguments?.params ?? node.typeParameters?.params ?? [])[0];
      if (!isAllowedHandleType(typeArg, extraHandles, extraTypeQueries)) {
        context.report({ node, messageId: "noZCustomDataDto" });
      }
    },
  }),
};
