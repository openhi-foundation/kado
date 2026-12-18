import type { AstNode, RuleContext } from "./ast-types.ts";
import {
  compileOptionalPattern,
  isNonTestProdFile,
  isUiVendorComponentPath,
  normalizePath,
} from "./mimicry-constants.ts";
import { getPropName, unwrapParens } from "./mimicry-helpers.ts";

const DEFAULT_SRC_RE =
  /(?:^|\/)(?:apps|packages|registry|src|core|store-pg|mastra|server|ui)\/.+\.(?:ts|tsx)$/;

const HAND_ROLLED_GUARD_NAMES = new Set([
  "isRecord",
  "asRecord",
  "isPlainObj",
  "isPlainRecordValue",
  "isObjectLike",
  "readBoolOpt",
  "readNumOpt",
  "readPatternsOpt",
  "isCodedError",
  "parseUnknownJson",
]);

function isRuleTarget(context: RuleContext): boolean {
  const path = normalizePath(context.filename);
  if (
    path.includes("/scripts/") ||
    path.includes("/tools/") ||
    path.endsWith("vite-audit/json-value.ts") ||
    path.endsWith("json-codecs.ts") ||
    isUiVendorComponentPath(path)
  ) {
    return false;
  }

  const opt = context.options?.[0];
  if (opt?.excludePattern && compileOptionalPattern(opt.excludePattern, /^$/).test(path)) {
    return false;
  }

  const srcRe = compileOptionalPattern(opt?.srcPattern, DEFAULT_SRC_RE);
  return srcRe.test(path) && isNonTestProdFile(path);
}

function isCallMember(
  node: AstNode | undefined | null,
  objName: string,
  propName: string,
): boolean {
  const expr = unwrapParens(node);
  if (!expr || expr.type !== "CallExpression") {
    return false;
  }

  const callee = unwrapParens(expr.callee);
  if (!callee || callee.type !== "MemberExpression" || callee.computed) {
    return false;
  }

  return (
    callee.object?.type === "Identifier" &&
    callee.object.name === objName &&
    getPropName(callee.property) === propName
  );
}

function isWrappedInSchemaParse(node: AstNode): boolean {
  const parent = node.parent;
  if (!parent) {
    return false;
  }

  if (parent.type === "CallExpression" && parent.arguments?.[0] === node) {
    const callee = unwrapParens(parent.callee);
    if (callee?.type === "MemberExpression" && !callee.computed) {
      const m = getPropName(callee.property);
      return (
        m === "safeParse" ||
        m === "parse" ||
        m === "safeParseAsync" ||
        m === "parseAsync" ||
        m === "validate"
      );
    }
  }

  return false;
}

function hasArrayIsArrayNot(node: AstNode | undefined): boolean {
  const expr = unwrapParens(node);
  if (!expr || expr.type !== "UnaryExpression" || expr.operator !== "!") {
    return false;
  }

  return isCallMember(expr.argument, "Array", "isArray");
}

function containsTypeofObject(node: AstNode | undefined | null): boolean {
  const expr = unwrapParens(node);
  if (!expr) {
    return false;
  }

  if (expr.type === "BinaryExpression") {
    const left = unwrapParens(expr.left);
    const right = unwrapParens(expr.right);
    const isObjCheck =
      (left?.type === "UnaryExpression" &&
        left.operator === "typeof" &&
        right?.type === "Literal" &&
        right.value === "object") ||
      (right?.type === "UnaryExpression" &&
        right.operator === "typeof" &&
        left?.type === "Literal" &&
        left.value === "object");
    if (isObjCheck) {
      return true;
    }

    return containsTypeofObject(expr.left) || containsTypeofObject(expr.right);
  }

  if (expr.type === "LogicalExpression") {
    return containsTypeofObject(expr.left) || containsTypeofObject(expr.right);
  }

  return false;
}

export const noHandRolledJsonParsingRule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          srcPattern: { type: "string" },
          excludePattern: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
    docs: {
      description:
        "Disallow bespoke object-guard helpers (`isRecord`/`asRecord`/`isPlainObj`) and unwrapped `JSON.parse` outside schema validation or dedicated codecs.",
    },
    messages: {
      handRolledGuard:
        "Bespoke JSON/object helper '{{name}}' is banned; replace with a Zod 4 schema (`z.strictObject`, `z.record`, `z.json()`) or canonical shared codec rather than ad-hoc runtime guards.",
      inlineObjectGuard:
        'Avoid hand-rolled `typeof x === "object" && !Array.isArray(x)` guards; use Zod 4 (`z.strictObject` / `z.json()`) or a canonical shared boundary decoder.',
      unwrappedJsonParse:
        "Validate `JSON.parse(...)` directly at a Zod 4 boundary (`schema.safeParse(JSON.parse(...))` / `z.codec`) instead of assigning `: unknown` or hand-rolling checks, and forbid `JSON.parse(JSON.stringify(...))` (use `structuredClone`).",
    },
  },
  createOnce: (context: RuleContext) => ({
    FunctionDeclaration: (node: AstNode) => {
      if (!isRuleTarget(context)) {
        return;
      }

      const name = node.id?.name;
      if (name && HAND_ROLLED_GUARD_NAMES.has(name)) {
        context.report({ node, messageId: "handRolledGuard", data: { name } });
      }
    },
    VariableDeclarator: (node: AstNode) => {
      if (!isRuleTarget(context)) {
        return;
      }

      const name = node.id?.type === "Identifier" ? node.id.name : undefined;
      if (name && HAND_ROLLED_GUARD_NAMES.has(name)) {
        context.report({ node, messageId: "handRolledGuard", data: { name } });
      }
    },
    LogicalExpression: (node: AstNode) => {
      if (!isRuleTarget(context) || node.operator !== "&&") {
        return;
      }

      if (hasArrayIsArrayNot(node.right) && containsTypeofObject(node.left)) {
        context.report({ node, messageId: "inlineObjectGuard" });
      }
    },
    CallExpression: (node: AstNode) => {
      if (!isRuleTarget(context) || !isCallMember(node, "JSON", "parse")) {
        return;
      }

      if (isCallMember(node.arguments?.[0], "JSON", "stringify")) {
        context.report({ node, messageId: "unwrappedJsonParse" });
        return;
      }

      if (!isWrappedInSchemaParse(node)) {
        context.report({ node, messageId: "unwrappedJsonParse" });
      }
    },
  }),
};
