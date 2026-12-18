import type { AstNode, RuleContext } from "./ast-types.ts";
import {
  isCoreSrcNonTestFile,
  isMastraSrcNonTestFile,
  isServerSrcNonTestFile,
  normalizePath,
} from "./mimicry-constants.ts";
import { getPropName, unwrapParens } from "./mimicry-helpers.ts";

const HEURISTIC_VAR_RE =
  /(?:KEYWORD|TERM|BANTER|DROP_PATTERN|STOP_?WORD|INTRO_WORD)S?(?:_GROUPS)?$/i;
const HEURISTIC_FN_RE =
  /^(?:inferHeuristic|build.*Fallback(?:Helpers|Areas|Draft|Heuristic)|jaccard|filter.*Banter|parse.*Deterministically|deterministic.*Parse|extractPasteEntitiesDeterministically)/i;
const ENTITY_PROSE_REGEX_VAR_RE =
  /(?:EMAIL|PHONE|COMPANY|PERSON|LABELED_NAME|LABELED_COMPANY|LABELED_ROLE|LABELED_NOTES|INLINE_COMPANY|BANTER|DROP_PATTERN).*(?:RE|REGEX|PATTERNS?)$/i;
const EXTRACTOR_FN_RE = /^(?:extract|parse|infer|classify|filter|match)/i;
const SAFE_STRUCTURAL_VAR_RE =
  /(?:SHA256|SAFE_|SCOPE|ENV_|SENSITIVE|HEX_|SECRET|BLOCKED|URL_CREDENTIAL|DATE|ISO|IDENTIFIER|STEP_NAME|PATH_REF|TEMPLATE|NAVIGATE|PANEL_ID|FIELD_NAME|TRIPLE_SLASH|IMPORT_STMT|EXPORT_|TRAILING|TRIM|SLUG)/i;

function asAstNode(value: unknown): AstNode | null {
  return typeof value === "object" && value !== null && "type" in value ? (value as AstNode) : null;
}

function isHeuristicEnforcedFile(filename: string | undefined): boolean {
  return (
    isCoreSrcNonTestFile(filename) ||
    isMastraSrcNonTestFile(filename) ||
    isServerSrcNonTestFile(filename)
  );
}

function isSeedOrFixturePath(filename: string | undefined): boolean {
  const p = normalizePath(filename);
  return p.includes("policy-check-fixtures") || p.includes("seed-") || p.includes("/demo-");
}

function isStringArrayOrSet(node: AstNode | undefined | null): boolean {
  const expr = unwrapParens(node);
  if (!expr) {
    return false;
  }
  if (expr.type === "ArrayExpression") {
    const strCount = (expr.elements ?? []).filter(
      (e) => e?.type === "Literal" && typeof e.value === "string",
    ).length;
    return strCount >= 3;
  }
  if (
    expr.type === "NewExpression" &&
    expr.callee?.type === "Identifier" &&
    expr.callee.name === "Set"
  ) {
    const arg0 = unwrapParens(expr.arguments?.[0]);
    return arg0?.type === "ArrayExpression" && (arg0.elements ?? []).length >= 3;
  }
  return false;
}

function isRegexNode(node: AstNode | undefined | null): boolean {
  const expr = unwrapParens(node);
  if (!expr) {
    return false;
  }
  if (expr.type === "Literal" && "regex" in expr) {
    return true;
  }
  return (
    expr.type === "NewExpression" &&
    expr.callee?.type === "Identifier" &&
    expr.callee.name === "RegExp"
  );
}

function enclosingFunctionName(node: AstNode): string | null {
  let curr = node.parent ?? null;
  while (curr && curr.type !== "Program") {
    if (
      (curr.type === "FunctionDeclaration" || curr.type === "FunctionExpression") &&
      curr.id?.name
    ) {
      return curr.id.name;
    }
    if (curr.type === "VariableDeclarator" && curr.id?.type === "Identifier" && curr.id.name) {
      return curr.id.name;
    }
    curr = curr.parent ?? null;
  }
  return null;
}

function containsMathOrArithmetic(node: AstNode | undefined | null): boolean {
  const expr = unwrapParens(node);
  if (!expr) {
    return false;
  }
  if (expr.type === "BinaryExpression") {
    return ["+", "-", "*", "/"].includes(expr.operator ?? "");
  }
  if (expr.type === "CallExpression") {
    const callee = unwrapParens(expr.callee);
    let calleeName: string | null | undefined;
    if (callee?.type === "Identifier") {
      calleeName = callee.name;
    } else if (callee?.type === "MemberExpression" && !callee.computed) {
      calleeName = getPropName(callee.property);
    }
    if (
      calleeName === "Number" ||
      calleeName === "min" ||
      calleeName === "max" ||
      calleeName === "toFixed"
    ) {
      return (
        (expr.arguments ?? []).some(containsMathOrArithmetic) ||
        containsMathOrArithmetic(callee?.object)
      );
    }
  }
  return false;
}

function checkConfidenceProperty(context: RuleContext, node: AstNode): void {
  if (node.computed || getPropName(node.key) !== "confidence") {
    return;
  }
  const val = unwrapParens(asAstNode(node.value));
  if (!val) {
    return;
  }
  if (val.type === "LogicalExpression" && (val.operator === "??" || val.operator === "||")) {
    const right = unwrapParens(val.right);
    if (right?.type === "Literal" && typeof right.value === "number") {
      context.report({ node, messageId: "fabricatedConfidence" });
      return;
    }
  }
  if (containsMathOrArithmetic(val)) {
    context.report({ node, messageId: "fabricatedConfidence" });
    return;
  }
  if (
    val.type === "Literal" &&
    typeof val.value === "number" &&
    !isSeedOrFixturePath(context.filename)
  ) {
    context.report({ node, messageId: "fabricatedConfidence" });
  }
}

function checkVarDecl(context: RuleContext, node: AstNode): void {
  const name = node.id?.type === "Identifier" ? node.id.name : undefined;
  if (!name) {
    return;
  }
  if (HEURISTIC_FN_RE.test(name)) {
    context.report({ node, messageId: "offlineHeuristic", data: { name } });
    return;
  }
  if (HEURISTIC_VAR_RE.test(name) && isStringArrayOrSet(node.init)) {
    context.report({ node, messageId: "offlineHeuristic", data: { name } });
    return;
  }
  if (
    isRegexNode(node.init) &&
    ENTITY_PROSE_REGEX_VAR_RE.test(name) &&
    !SAFE_STRUCTURAL_VAR_RE.test(name)
  ) {
    context.report({ node, messageId: "regexOverProse", data: { name } });
  }
}

function checkLiteral(context: RuleContext, node: AstNode): void {
  if (node.value === "deterministic_fallback") {
    context.report({ node, messageId: "deterministicFallback" });
    return;
  }
  if (!isRegexNode(node)) {
    return;
  }
  const path = normalizePath(context.filename);
  if (
    path.includes("/domain/") &&
    (path.includes("intake") ||
      path.includes("banter") ||
      path.includes("chapter") ||
      path.includes("delta") ||
      path.includes("parser"))
  ) {
    const fnName = enclosingFunctionName(node) ?? "module";
    const isProsePath =
      path.includes("intake") ||
      path.includes("banter") ||
      path.includes("chapter") ||
      path.includes("delta");
    if (
      !SAFE_STRUCTURAL_VAR_RE.test(fnName) &&
      EXTRACTOR_FN_RE.test(fnName) &&
      (isProsePath || path.includes("parser"))
    ) {
      context.report({ node, messageId: "regexOverProse", data: { name: fnName } });
    }
  }
}

export const noOfflineHeuristicsRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow offline keyword/banter/stopword heuristics, Jaccard matchers, regex-over-prose extractors, deterministic fallbacks, and fabricated confidence scores in production code.",
    },
    messages: {
      offlineHeuristic:
        "Offline heuristic '{{name}}' is banned; use a configured classifier or extraction agent and fail closed.",
      regexOverProse:
        "Regex-over-prose extractor '{{name}}' is banned; use LFM3-1.7B structured output instead of regex entity extraction.",
      fabricatedConfidence:
        "Do not fabricate arithmetic or fallback `confidence` values; propagate real model/classifier output or null.",
      deterministicFallback:
        "Silent `'deterministic_fallback'` degradation is banned; fail closed when model extraction is unavailable.",
    },
  },
  createOnce: (context: RuleContext) => ({
    VariableDeclarator: (node: AstNode) => {
      if (isHeuristicEnforcedFile(context.filename)) {
        checkVarDecl(context, node);
      }
    },
    FunctionDeclaration: (node: AstNode) => {
      if (!isHeuristicEnforcedFile(context.filename)) {
        return;
      }
      const name = node.id?.name;
      if (name && HEURISTIC_FN_RE.test(name)) {
        context.report({ node, messageId: "offlineHeuristic", data: { name } });
      }
    },
    Property: (node: AstNode) => {
      if (isHeuristicEnforcedFile(context.filename)) {
        checkConfidenceProperty(context, node);
      }
    },
    Literal: (node: AstNode) => {
      if (isHeuristicEnforcedFile(context.filename)) {
        checkLiteral(context, node);
      }
    },
  }),
};
