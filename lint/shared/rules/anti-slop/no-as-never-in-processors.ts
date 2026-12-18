import type { AstNode, RuleContext } from "./ast-types.ts";
import { normalizePath } from "./mimicry-constants.ts";

const PROCESSORS_SRC_RE = /(?:^|\/)server\/src\/mastra\/processors\//;
const TS_SUPPRESSION_RE = /@ts-(?:expect-error|ignore)\b/;

type CommentNode = AstNode & {
  loc?: { start: { line: number; column: number }; end: { line: number; column: number } };
};

type SourceCodeWithComments = RuleContext["sourceCode"] & {
  getAllComments?: () => CommentNode[];
};

function isProcessorsFile(filename: string | undefined): boolean {
  return PROCESSORS_SRC_RE.test(normalizePath(filename));
}

export const noAsNeverInProcessorsRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow `as never` casts and `@ts-expect-error` / `@ts-ignore` directives in server/src/mastra/processors/**.",
    },
    messages: {
      asNever:
        "Do not cast to `never` in `server/src/mastra/processors/**`; align types with the Mastra/Zod SSOT contract.",
      tsDirective:
        "Do not use `@ts-expect-error` or `@ts-ignore` in `server/src/mastra/processors/**`; fix the underlying type configuration instead.",
    },
  },
  createOnce: (context: RuleContext) => {
    const checkNever = (node: AstNode) => {
      if (!isProcessorsFile(context.filename)) {
        return;
      }
      if (node.typeAnnotation?.type === "TSNeverKeyword") {
        context.report({ node, messageId: "asNever" });
      }
    };
    return {
      Program: (programNode: AstNode) => {
        if (!isProcessorsFile(context.filename)) {
          return;
        }
        const sc = context.sourceCode as SourceCodeWithComments;
        const comments = sc.getAllComments?.() ?? [];
        for (const comment of comments) {
          const commentText = typeof comment.value === "string" ? comment.value : "";
          if (TS_SUPPRESSION_RE.test(commentText)) {
            context.report({ node: comment.loc ? comment : programNode, messageId: "tsDirective" });
          }
        }
      },
      TSAsExpression: checkNever,
      TSTypeAssertion: checkNever,
    };
  },
};
