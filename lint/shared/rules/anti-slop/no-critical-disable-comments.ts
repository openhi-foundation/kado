import type { AstNode, RuleContext } from "./ast-types.ts";

type CommentNode = AstNode & {
  value?: unknown;
  loc?: { start: { line: number }; end: { line: number } };
};

type SourceCodeWithComments = {
  getAllComments?: () => CommentNode[];
};

const DISABLE_DIRECTIVE_RE = /^\s*(?:oxlint|eslint)-disable(?:-next-line|-line)?\s+([^\n]+)/;

const PROTECTED_RULES = new Set([
  "anti-slop/no-vacuous-type-guard",
  "anti-slop/no-reflection-type-tags",
  "anti-slop/no-hand-rolled-json-parsing",
  "anti-slop/no-json-parse-cast",
  "anti-slop/no-z-custom-data-dto",
  "anti-slop/prefer-zod4-idioms",
  "anti-slop/no-write-only-sink",
  "unicorn/prefer-structured-clone",
  "landmines/no-test-doubles",
  "landmines/no-fixed-sleep",
  "landmines/no-conditional-expect",
  "landmines/no-silent-catch",
  "web-platform/no-unsafe-html-sink",
  "web-platform/no-insecure-origin-check",
]);

function extractDisabledRules(commentText: string): string[] {
  const match = DISABLE_DIRECTIVE_RE.exec(commentText);
  if (!match || !match[1]) {
    return [];
  }

  const ruleSegment = match[1].split(/\s+--\s+/)[0] ?? "";
  return ruleSegment
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && PROTECTED_RULES.has(part));
}

export const noCriticalDisableCommentsRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow inline `oxlint-disable` / `eslint-disable` suppressions for critical trust-boundary, Zod 4, web-security, and anti-flake rules.",
    },
    messages: {
      forbiddenDisable:
        "Do not suppress critical rule `{{rule}}` with an inline disable comment. Fix the underlying construct directly instead of adding prose justifications.",
    },
  },
  createOnce: (context: RuleContext) => ({
    Program: (programNode: AstNode) => {
      const sc = context.sourceCode as SourceCodeWithComments;
      const comments = sc.getAllComments?.() ?? [];

      for (const comment of comments) {
        const text = typeof comment.value === "string" ? comment.value : "";
        const blocked = extractDisabledRules(text);

        if (blocked.length > 0) {
          context.report({
            node: comment.loc ? comment : programNode,
            messageId: "forbiddenDisable",
            data: { rule: blocked[0] ?? "protected-rule" },
          });
        }
      }
    },
  }),
};
