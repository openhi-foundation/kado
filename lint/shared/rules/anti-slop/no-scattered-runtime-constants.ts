import type { AstNode, RuleContext } from "./ast-types.ts";
import {
  compileOptionalPattern,
  isCoreSrcNonTestFile,
  isMastraSrcNonTestFile,
  isNonTestProdFile,
  isServerSrcNonTestFile,
  isStrictRuntimeSrcNonTestFile,
  normalizePath,
} from "./mimicry-constants.ts";
import { getStaticString, unwrapParens } from "./mimicry-helpers.ts";

const CONFIG_CONSTANT_NAME_RE =
  /^(?:MAX_|MIN_|DEFAULT_)|(?:_LIMIT|_TIMEOUT|_BUDGET|_THRESHOLD|_CRON|_TTL|_QUOTA|_CONWIP|_CADENCE|_COOLDOWN|_DEBOUNCE|_BUFFER_RATIO|_TIMEZONE|_TAU_|_OFFSET_MINUTES|_RETRIES)/;
const EXEMPT_ID_OR_STRUCTURAL_RE =
  /(?:_ID$|_KEY$|_KIND$|_BY_VIEW$|_PREFIX$|_SUFFIX$|_EVENT$|_HEADER$|_PATH$|_SCHEMA$|_IDS$|_KEYS$)/;
const STRICT_MODEL_BINDING_RE = /^(?:(?:DEFAULT|FALLBACK)_)?MODEL_(?:ID|NAME)$/;
const MODEL_OR_TZ_VALUE_RE = /^(?:liquid\/lfm|LFM[23]|d1-|America\/Chicago$)/;
const CRON_FIVE_FIELD_RE = /^[\d*/,-]+(?:\s+[\d*/,-]+){4}$/;

function isLegacyAuditTarget(context: RuleContext): boolean {
  const path = normalizePath(context.filename);
  if (
    path.includes("/config/") ||
    path.endsWith(".schemas.ts") ||
    path.endsWith("server/src/configuration/config.ts") ||
    path.endsWith("runtime-config.ts")
  ) {
    return false;
  }

  const extraPattern = context.options?.[0]?.extraSrcPattern;
  if (
    extraPattern &&
    compileOptionalPattern(extraPattern, /^$/).test(path) &&
    isNonTestProdFile(path)
  ) {
    return true;
  }

  return isCoreSrcNonTestFile(path) || isMastraSrcNonTestFile(path) || isServerSrcNonTestFile(path);
}

function isTopLevelConst(node: AstNode): boolean {
  const declList = node.parent;
  if (!declList || declList.type !== "VariableDeclaration" || declList.kind !== "const") {
    return false;
  }

  const owner = declList.parent;
  return (
    owner?.type === "Program" ||
    (owner?.type === "ExportNamedDeclaration" && owner.parent?.type === "Program")
  );
}

function isPrimitiveLiteral(expr: AstNode): boolean {
  return (
    expr.type === "Literal" &&
    (typeof expr.value === "number" ||
      typeof expr.value === "string" ||
      typeof expr.value === "boolean")
  );
}

function containsConfigValue(node: AstNode | undefined | null): boolean {
  const expr = unwrapParens(node);
  if (!expr) {
    return false;
  }

  if (isPrimitiveLiteral(expr)) {
    return true;
  }

  if (expr.type === "UnaryExpression" && (expr.operator === "-" || expr.operator === "+")) {
    return containsConfigValue(expr.argument);
  }

  if (expr.type === "BinaryExpression") {
    return containsConfigValue(expr.left) || containsConfigValue(expr.right);
  }

  if (expr.type === "ObjectExpression") {
    return (expr.properties ?? []).some((p) => {
      const prop = p as AstNode & { value?: AstNode };
      return containsConfigValue(prop.value);
    });
  }

  if (expr.type === "ArrayExpression") {
    return (expr.elements ?? []).some((el) => containsConfigValue(el));
  }

  return false;
}

function isCronOrModelValue(value: string, prefixes: readonly string[]): boolean {
  return (
    CRON_FIVE_FIELD_RE.test(value.trim()) ||
    MODEL_OR_TZ_VALUE_RE.test(value) ||
    prefixes.some((prefix) => value.startsWith(prefix))
  );
}

function isLegacyCronOrModelLiteral(
  node: AstNode | undefined | null,
  prefixes: readonly string[],
): boolean {
  const init = unwrapParens(node);
  return (
    init?.type === "Literal" &&
    typeof init.value === "string" &&
    isCronOrModelValue(init.value, prefixes)
  );
}

type RuntimePolicy = { strict: boolean; prefixes: readonly string[] };

function matchesRuntimeSetting(
  name: string,
  init: AstNode | undefined | null,
  policy: RuntimePolicy,
): boolean {
  const { strict: isStrictModelScope, prefixes } = policy;
  const value = isStrictModelScope ? getStaticString(init) : null;
  if (value?.trim() && STRICT_MODEL_BINDING_RE.test(name)) {
    return true;
  }

  if (EXEMPT_ID_OR_STRUCTURAL_RE.test(name)) {
    return false;
  }

  const isConfigName =
    CONFIG_CONSTANT_NAME_RE.test(name) || (isStrictModelScope && name.endsWith("_WEIGHT"));
  if (isConfigName && containsConfigValue(init)) {
    return true;
  }

  return isStrictModelScope
    ? value !== null && isCronOrModelValue(value, prefixes)
    : isLegacyCronOrModelLiteral(init, prefixes);
}

export const noScatteredRuntimeConstantsRule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          extraSrcPattern: { type: "string" },
          strictSrcPattern: { type: "string" },
          extraModelPrefixes: { type: "array", items: { type: "string", minLength: 1 } },
        },
        additionalProperties: false,
      },
    ],
    docs: {
      description:
        "Disallow hardcoded runtime thresholds, budgets, weights, timeouts, crons, quotas, and model constants in audited source.",
    },
    messages: {
      scatteredConstant:
        "Runtime setting '{{name}}' must live in validated runtime config JSON rather than hardcoded in module scope.",
    },
  },
  createOnce: (context: RuleContext) => {
    const policy: RuntimePolicy = {
      strict: false,
      prefixes: [],
    };
    return {
      before: () => {
        const option = context.options?.[0];
        policy.strict = isStrictRuntimeSrcNonTestFile(context.filename, option?.strictSrcPattern);
        policy.prefixes = option?.extraModelPrefixes ?? [];
        return policy.strict || isLegacyAuditTarget(context);
      },
      VariableDeclarator: (node: AstNode) => {
        if (!isTopLevelConst(node)) {
          return;
        }
        const name = node.id?.type === "Identifier" ? node.id.name : undefined;
        if (name && matchesRuntimeSetting(name, node.init, policy)) {
          context.report({ node, messageId: "scatteredConstant", data: { name } });
        }
      },
    };
  },
};
